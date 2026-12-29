import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res, text };
}

async function login(base: string, name: string): Promise<string> {
  const res = await api(base, "POST", "/api/auth/login", {
    body: { username: name, password: `${name}-pass` },
  });
  assert.equal(res.status, 200, `login failed for ${name}: ${res.text}`);
  return cookieOf(res.res);
}

async function becomeFriends(base: string, alice: string, bob: string): Promise<void> {
  const sent = await api(base, "POST", "/api/friends/requests", {
    cookie: alice,
    body: { handle: "bob" },
  });
  assert.equal(sent.status, 201);
  const accepted = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, {
    cookie: bob,
  });
  assert.equal(accepted.status, 200);
}

test("Gateway SQLite DM runtime: legacy dm.json + hosts import, operations, restart persistence", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-dm-e2e-"));
  const dataDir = path.join(dir, "gateway");
  const previousStorage = process.env.HL_GATEWAY_STORAGE;
  const logs: Array<Record<string, unknown>> = [];
  let gateway: RunningGateway | undefined;
  try {
    // 阶段一：JSON 模式生成旧版 users.json / gateway-hosts.json / gateway-dm.json
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    const jsonBase = gateway.url.replace(/\/$/, "");
    const adminRes = await api(jsonBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminRes.status, 200);
    const admin = cookieOf(adminRes.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(jsonBase, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const jsonAlice = await login(jsonBase, "alice");
    const jsonBob = await login(jsonBase, "bob");
    const aliceId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: jsonAlice })).body.user.id;
    const bobId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: jsonBob })).body.user.id;
    await becomeFriends(jsonBase, jsonAlice, jsonBob);

    const hostReg = await api(jsonBase, "POST", "/api/hosts", {
      cookie: jsonAlice,
      body: { id: "legacy-pc", name: "Legacy PC", platform: "win32" },
    });
    assert.equal(hostReg.status, 201);

    const opened = await api(jsonBase, "POST", "/api/dm/conversations", {
      cookie: jsonAlice,
      body: { userId: bobId },
    });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id as string;
    const sendPath = `/api/dm/conversations/${conversationId}/messages`;

    const m1 = await api(jsonBase, "POST", sendPath, {
      cookie: jsonAlice,
      body: { content: "legacy-1", clientMessageId: "l1" },
    });
    assert.equal(m1.status, 201);
    const m2 = await api(jsonBase, "POST", sendPath, {
      cookie: jsonAlice,
      body: { content: "legacy-2", clientMessageId: "l2" },
    });
    assert.equal(m2.status, 201);

    const read = await api(jsonBase, "POST", `/api/dm/conversations/${conversationId}/read`, {
      cookie: jsonBob,
      body: { messageId: m1.body.message.id },
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.conversation.unread, 1);

    const prefs = await api(jsonBase, "PATCH", `/api/dm/conversations/${conversationId}/prefs`, {
      cookie: jsonAlice,
      body: { muted: true },
    });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.body.conversation.muted, true);

    const policy = await api(
      jsonBase,
      "PATCH",
      `/api/dm/conversations/${conversationId}/bot-policy`,
      {
        cookie: jsonAlice,
        body: {
          mode: "draft",
          allowBotReplies: false,
          botCooldownMs: 1000,
          botDailyLimit: 5,
        },
      },
    );
    assert.equal(policy.status, 200);
    assert.equal(policy.body.conversation.botPolicy.mode, "draft");

    await gateway.close();
    gateway = undefined;
    assert.equal(existsSync(path.join(dataDir, "gateway-dm.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway-hosts.json")), true);

    // 阶段二：HL_GATEWAY_STORAGE=sqlite 启动，组合迁移 1..7 + 旧 JSON 导入
    process.env.HL_GATEWAY_STORAGE = "sqlite";
    gateway = await startGateway({
      dataDir,
      port: 0,
      logger: (event) => logs.push(event),
    });
    assert.equal(gateway.storageMode, "sqlite");
    assert.ok(gateway.database);
    assert.equal(gateway.database.healthCheck().ok, true);
    const sqliteBase = gateway.url.replace(/\/$/, "");
    const ready = await api(sqliteBase, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");

    const appliedVersions = gateway.database
      .all<{ version: number | bigint }>("SELECT version FROM schema_migrations ORDER BY version ASC")
      .map((row) => Number(row.version));
    assert.deepEqual(appliedVersions, [1, 2, 3, 4, 5, 6, 7]);

    const dmImported = logs.find((event) => event.event === "gateway.storage.legacy_dm_imported");
    assert.ok(dmImported, "expected legacy dm import log");
    assert.equal(dmImported.conversations, 1);
    assert.equal(dmImported.messages, 2);
    assert.equal(dmImported.reads, 2);
    assert.equal(dmImported.skipped, 0);
    assert.ok(logs.some((event) => event.event === "gateway.storage.legacy_hosts_imported"));
    assert.ok(logs.some((event) => event.event === "gateway.storage.legacy_auth_imported"));

    const alice = await login(sqliteBase, "alice");
    const bob = await login(sqliteBase, "bob");
    assert.equal(
      (await api(sqliteBase, "GET", "/api/auth/me", { cookie: alice })).body.user.id,
      aliceId,
    );

    // 旧主机在组合迁移下仍正常导入
    const hosts = await api(sqliteBase, "GET", "/api/hosts", { cookie: alice });
    assert.equal(hosts.status, 200);
    assert.equal(hosts.body.homeHostId, "legacy-pc");
    assert.ok(hosts.body.hosts.some((host: any) => host.id === "legacy-pc" && host.name === "Legacy PC"));

    // 旧 DM 会话/消息/已读/偏好/策略完整迁移
    const aliceConversations = await api(sqliteBase, "GET", "/api/dm/conversations", { cookie: alice });
    assert.equal(aliceConversations.status, 200);
    assert.equal(aliceConversations.body.conversations.length, 1);
    const aliceView = aliceConversations.body.conversations[0];
    assert.equal(aliceView.id, conversationId);
    assert.equal(aliceView.muted, true);
    assert.equal(aliceView.archived, false);
    assert.equal(aliceView.botPolicy.mode, "draft");
    assert.equal(aliceView.botPolicy.allowBotReplies, false);
    assert.equal(aliceView.botPolicy.botCooldownMs, 1000);
    assert.equal(aliceView.botPolicy.botDailyLimit, 5);
    assert.equal(aliceView.lastMessage?.content, "legacy-2");

    const bobConversations = await api(sqliteBase, "GET", "/api/dm/conversations", { cookie: bob });
    assert.equal(bobConversations.status, 200);
    assert.equal(bobConversations.body.conversations.length, 1);
    assert.equal(bobConversations.body.conversations[0].unread, 1);
    assert.equal(bobConversations.body.conversations[0].muted, false);
    assert.equal(bobConversations.body.conversations[0].botPolicy.mode, "off");
    assert.equal(bobConversations.body.conversations[0].botPolicy.peerAllowsBotReplies, false);

    const legacyMessages = await api(sqliteBase, "GET", `${sendPath}?limit=50`, { cookie: bob });
    assert.equal(legacyMessages.status, 200);
    assert.deepEqual(
      legacyMessages.body.messages.map((message: any) => ({
        id: message.id,
        content: message.content,
        clientMessageId: message.clientMessageId,
      })),
      [
        { id: m1.body.message.id, content: "legacy-1", clientMessageId: "l1" },
        { id: m2.body.message.id, content: "legacy-2", clientMessageId: "l2" },
      ],
    );

    // SQLite 运行时写入：发送/已读/偏好/Bot 策略
    const m3 = await api(sqliteBase, "POST", sendPath, {
      cookie: alice,
      body: { content: "sqlite-3", clientMessageId: "s3" },
    });
    assert.equal(m3.status, 201);
    assert.equal(m3.body.message.content, "sqlite-3");

    const idempotent = await api(sqliteBase, "POST", sendPath, {
      cookie: alice,
      body: { content: "sqlite-3-duplicate", clientMessageId: "s3" },
    });
    assert.equal(idempotent.status, 201);
    assert.equal(idempotent.body.message.id, m3.body.message.id);

    const bobRead = await api(sqliteBase, "POST", `/api/dm/conversations/${conversationId}/read`, {
      cookie: bob,
      body: { messageId: m3.body.message.id },
    });
    assert.equal(bobRead.status, 200);
    assert.equal(bobRead.body.conversation.unread, 0);

    const bobPrefs = await api(sqliteBase, "PATCH", `/api/dm/conversations/${conversationId}/prefs`, {
      cookie: bob,
      body: { muted: true, archived: true },
    });
    assert.equal(bobPrefs.status, 200);
    assert.equal(bobPrefs.body.conversation.muted, true);
    assert.equal(bobPrefs.body.conversation.archived, true);
    const bobListDefault = await api(sqliteBase, "GET", "/api/dm/conversations", { cookie: bob });
    assert.equal(bobListDefault.body.conversations.length, 0);
    const bobListArchived = await api(
      sqliteBase,
      "GET",
      "/api/dm/conversations?includeArchived=1",
      { cookie: bob },
    );
    assert.equal(bobListArchived.body.conversations.length, 1);

    const bobPolicy = await api(
      sqliteBase,
      "PATCH",
      `/api/dm/conversations/${conversationId}/bot-policy`,
      {
        cookie: bob,
        body: { mode: "reply", allowBotReplies: true, botCooldownMs: 0, botDailyLimit: 9 },
      },
    );
    assert.equal(bobPolicy.status, 200);
    assert.equal(bobPolicy.body.conversation.botPolicy.mode, "reply");

    await gateway.close();
    gateway = undefined;

    // 阶段三：SQLite 重启后 DM 与主机数据持久化
    gateway = await startGateway({ dataDir, port: 0, storageMode: "sqlite" });
    assert.equal(gateway.storageMode, "sqlite");
    const restartBase = gateway.url.replace(/\/$/, "");
    const restartReady = await api(restartBase, "GET", "/api/ready");
    assert.equal(restartReady.status, 200);
    assert.equal(restartReady.body.checks.storage, "ok");

    const aliceRestart = await login(restartBase, "alice");
    const bobRestart = await login(restartBase, "bob");
    const messagesRestart = await api(restartBase, "GET", `${sendPath}?limit=50`, {
      cookie: aliceRestart,
    });
    assert.equal(messagesRestart.status, 200);
    assert.deepEqual(
      messagesRestart.body.messages.map((message: any) => message.content),
      ["legacy-1", "legacy-2", "sqlite-3"],
    );

    const aliceRestartConv = (
      await api(restartBase, "GET", "/api/dm/conversations", { cookie: aliceRestart })
    ).body.conversations[0];
    assert.equal(aliceRestartConv.muted, true);
    assert.equal(aliceRestartConv.botPolicy.mode, "draft");
    assert.equal(aliceRestartConv.botPolicy.botCooldownMs, 1000);
    assert.equal(aliceRestartConv.botPolicy.botDailyLimit, 5);
    assert.equal(aliceRestartConv.botPolicy.peerAllowsBotReplies, true);

    const bobRestartArchived = await api(
      restartBase,
      "GET",
      "/api/dm/conversations?includeArchived=1",
      { cookie: bobRestart },
    );
    assert.equal(bobRestartArchived.body.conversations.length, 1);
    const bobRestartConv = bobRestartArchived.body.conversations[0];
    assert.equal(bobRestartConv.muted, true);
    assert.equal(bobRestartConv.archived, true);
    assert.equal(bobRestartConv.unread, 0);
    assert.equal(bobRestartConv.botPolicy.mode, "reply");
    assert.equal(bobRestartConv.botPolicy.botCooldownMs, 0);
    assert.equal(bobRestartConv.botPolicy.botDailyLimit, 9);
    assert.equal(bobRestartConv.lastMessage?.content, "sqlite-3");

    const hostsRestart = await api(restartBase, "GET", "/api/hosts", { cookie: aliceRestart });
    assert.equal(hostsRestart.body.homeHostId, "legacy-pc");
    assert.ok(hostsRestart.body.hosts.some((host: any) => host.id === "legacy-pc"));
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway JSON 模式 DM 行为保持不变（不创建 SQLite 文件）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-json-dm-e2e-"));
  const dataDir = path.join(dir, "gateway");
  const previousStorage = process.env.HL_GATEWAY_STORAGE;
  delete process.env.HL_GATEWAY_STORAGE;
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    assert.equal(gateway.database, undefined);
    const base = gateway.url.replace(/\/$/, "");
    const ready = await api(base, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");

    const adminRes = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminRes.status, 200);
    const admin = cookieOf(adminRes.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const alice = await login(base, "alice");
    const bob = await login(base, "bob");
    const bobId = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user.id;
    await becomeFriends(base, alice, bob);

    const opened = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: bobId },
    });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id as string;
    const sent = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: { content: "json-hello", clientMessageId: "j1" },
    });
    assert.equal(sent.status, 201);
    assert.equal(existsSync(path.join(dataDir, "gateway-dm.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    await gateway.close();
    gateway = undefined;
    gateway = await startGateway({ dataDir, port: 0 });
    assert.equal(gateway.storageMode, "json");
    const restartBase = gateway.url.replace(/\/$/, "");
    const aliceAgain = await login(restartBase, "alice");
    const messages = await api(
      restartBase,
      "GET",
      `/api/dm/conversations/${conversationId}/messages?limit=50`,
      { cookie: aliceAgain },
    );
    assert.equal(messages.status, 200);
    assert.deepEqual(
      messages.body.messages.map((message: any) => message.content),
      ["json-hello"],
    );
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
