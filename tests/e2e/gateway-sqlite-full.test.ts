import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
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

async function login(base: string, username: string, password = `${username}-pass`): Promise<string> {
  const res = await api(base, "POST", "/api/auth/login", { body: { username, password } });
  assert.equal(res.status, 200, `login failed for ${username}: ${res.text}`);
  return cookieOf(res.res);
}

const LEGACY_SUB = {
  endpoint: "https://push.example.com/legacy-sub-1",
  keys: { p256dh: "p".repeat(40), auth: "a".repeat(20) },
};
const SQLITE_SUB = {
  endpoint: "https://push.example.com/sqlite-sub-2",
  keys: { p256dh: "q".repeat(40), auth: "b".repeat(20) },
};

test("Gateway SQLite full storage: legacy import auth/hosts/dm/social/rooms/push/audit, runtime ops, restart persistence", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-full-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  try {
    // 阶段一：JSON 模式生成全部旧版 JSON 数据（rooms / push / audit 也由真实运行时写出）
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    assert.equal(gateway.database, undefined);
    const jsonBase = gateway.url.replace(/\/$/, "");

    const adminLogin = await api(jsonBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const admin = cookieOf(adminLogin.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(jsonBase, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    const alice = await login(jsonBase, "alice");
    const bob = await login(jsonBase, "bob");
    const aliceId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: alice })).body.user.id as string;
    const bobId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: bob })).body.user.id as string;

    const sentRequest = await api(jsonBase, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { handle: "bob" },
    });
    assert.equal(sentRequest.status, 201);
    const accepted = await api(
      jsonBase,
      "POST",
      `/api/friends/requests/${sentRequest.body.request.id}/accept`,
      { cookie: bob },
    );
    assert.equal(accepted.status, 200);

    const hostReg = await api(jsonBase, "POST", "/api/hosts", {
      cookie: alice,
      body: { id: "legacy-pc", name: "Legacy PC", platform: "win32" },
    });
    assert.equal(hostReg.status, 201);

    const opened = await api(jsonBase, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: bobId },
    });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id as string;
    const legacyMsg = await api(
      jsonBase,
      "POST",
      `/api/dm/conversations/${conversationId}/messages`,
      { cookie: alice, body: { content: "legacy-dm-1", clientMessageId: "l1" } },
    );
    assert.equal(legacyMsg.status, 201);

    const roomCreated = await api(jsonBase, "POST", "/api/rooms", {
      cookie: alice,
      body: { name: "Legacy Room" },
    });
    assert.equal(roomCreated.status, 201, roomCreated.text);
    const legacyRoomId = roomCreated.body.room.id as string;
    const roomPost = await api(jsonBase, "POST", `/api/rooms/${legacyRoomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "legacy-p1", text: "@alice legacy-room-message" },
    });
    assert.equal(roomPost.status, 201, roomPost.text);

    const legacyPushStatus = await gateway.push.subscribe(aliceId, LEGACY_SUB, "Legacy UA");
    const legacyPushPublicKey = legacyPushStatus.publicKey;
    assert.ok(legacyPushPublicKey.length > 0);
    assert.equal(legacyPushStatus.subscriptionCount, 1);

    await gateway.close();
    gateway = undefined;

    for (const file of [
      "users.json",
      "gateway-hosts.json",
      "gateway-dm.json",
      "gateway-social.json",
      "gateway-rooms.json",
      "gateway-push-vapid.json",
      "gateway-push-subscriptions.json",
      "gateway-audit.json",
    ]) {
      assert.equal(existsSync(path.join(dataDir, file)), true, `expected legacy fixture ${file}`);
    }
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    // 阶段二：SQLite 启动，应用迁移 1..7，导入全部旧 JSON 数据
    const logs: Array<Record<string, unknown>> = [];
    gateway = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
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
    assert.deepEqual(appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8]);

    const authImported = logs.find((event) => event.event === "gateway.storage.legacy_auth_imported");
    assert.ok(authImported, "expected legacy auth import log");
    assert.equal(authImported.users, 3);
    const hostsImported = logs.find((event) => event.event === "gateway.storage.legacy_hosts_imported");
    assert.ok(hostsImported, "expected legacy hosts import log");
    assert.ok((hostsImported.hosts as number) >= 1);
    const dmImported = logs.find((event) => event.event === "gateway.storage.legacy_dm_imported");
    assert.ok(dmImported, "expected legacy dm import log");
    assert.equal(dmImported.conversations, 1);
    assert.equal(dmImported.messages, 1);
    const socialImported = logs.find((event) => event.event === "gateway.storage.legacy_social_imported");
    assert.ok(socialImported, "expected legacy social import log");
    assert.equal(socialImported.friendships, 1);
    const roomsImported = logs.find((event) => event.event === "gateway.storage.legacy_rooms_imported");
    assert.ok(roomsImported, "expected legacy rooms import log");
    assert.equal(roomsImported.rooms, 1);
    assert.equal(roomsImported.messages, 1);
    const pushImported = logs.find((event) => event.event === "gateway.storage.legacy_push_imported");
    assert.ok(pushImported, "expected legacy push import log");
    assert.equal(pushImported.vapid, 1);
    assert.equal(pushImported.subscriptions, 1);
    const auditImported = logs.find((event) => event.event === "gateway.storage.legacy_audit_imported");
    assert.ok(auditImported, "expected legacy audit import log");
    assert.ok((auditImported.entries as number) >= 3);
    assert.equal(
      logs.some((event) => typeof event.event === "string" && event.event.endsWith("_import_failed")),
      false,
      "no legacy import should fail on valid fixtures",
    );

    const adminSq = await login(sqliteBase, "admin", "admin-pass");
    const aliceSq = await login(sqliteBase, "alice");
    const bobSq = await login(sqliteBase, "bob");
    assert.equal((await api(sqliteBase, "GET", "/api/auth/me", { cookie: aliceSq })).body.user.id, aliceId);
    assert.equal((await api(sqliteBase, "GET", "/api/auth/me", { cookie: bobSq })).body.user.id, bobId);

    // 社交操作（SQLite 持久化）
    const friends = await api(sqliteBase, "GET", "/api/friends", { cookie: aliceSq });
    assert.equal(friends.status, 200, friends.text);
    assert.ok(friends.body.friends.some((friend: any) => friend.user.id === bobId));
    const remark = await api(sqliteBase, "PATCH", `/api/friends/${bobId}`, {
      cookie: aliceSq,
      body: { remark: "SQLite Bob" },
    });
    assert.equal(remark.status, 200, remark.text);

    // Host 操作（SQLite 持久化）
    const hosts = await api(sqliteBase, "GET", "/api/hosts", { cookie: aliceSq });
    assert.equal(hosts.status, 200);
    assert.equal(hosts.body.homeHostId, "legacy-pc");
    assert.ok(hosts.body.hosts.some((entry: any) => entry.id === "legacy-pc"));
    const newHost = await api(sqliteBase, "POST", "/api/hosts", {
      cookie: aliceSq,
      body: { id: "sqlite-pc", name: "SQLite PC", platform: "linux" },
    });
    assert.equal(newHost.status, 201, newHost.text);

    // DM 操作（SQLite 持久化）
    const dmList = await api(sqliteBase, "GET", "/api/dm/conversations", { cookie: aliceSq });
    assert.equal(dmList.status, 200);
    assert.ok(dmList.body.conversations.some((item: any) => item.id === conversationId));
    const dmMessages = await api(
      sqliteBase,
      "GET",
      `/api/dm/conversations/${conversationId}/messages?limit=50`,
      { cookie: aliceSq },
    );
    assert.equal(dmMessages.status, 200);
    assert.ok(dmMessages.body.messages.some((message: any) => message.content === "legacy-dm-1"));
    const newDm = await api(
      sqliteBase,
      "POST",
      `/api/dm/conversations/${conversationId}/messages`,
      { cookie: aliceSq, body: { content: "sqlite-dm-2", clientMessageId: "s2" } },
    );
    assert.equal(newDm.status, 201, newDm.text);

    // Rooms 操作（SQLite 持久化）
    const rooms = await api(sqliteBase, "GET", "/api/rooms", { cookie: aliceSq });
    assert.equal(rooms.status, 200);
    assert.ok(rooms.body.rooms.some((room: any) => room.id === legacyRoomId && room.name === "Legacy Room"));
    const timeline = await api(sqliteBase, "GET", `/api/rooms/${legacyRoomId}/timeline`, { cookie: aliceSq });
    assert.equal(timeline.status, 200);
    assert.ok(
      timeline.body.items.some(
        (item: any) => item.kind === "post" && item.post.text === "@alice legacy-room-message",
      ),
    );
    const newPost = await api(sqliteBase, "POST", `/api/rooms/${legacyRoomId}/posts`, {
      cookie: aliceSq,
      body: { clientPostId: "sqlite-p2", text: "@alice sqlite-room-message" },
    });
    assert.equal(newPost.status, 201, newPost.text);
    const room2 = await api(sqliteBase, "POST", "/api/rooms", {
      cookie: aliceSq,
      body: { name: "SQLite Room 2" },
    });
    assert.equal(room2.status, 201, room2.text);
    const sqliteRoom2Id = room2.body.room.id as string;

    // 审计：旧审计已导入，新审计持久化并支持过滤
    const legacyAudit = await api(sqliteBase, "GET", `/api/admin/audit?action=user.create&limit=50`, {
      cookie: adminSq,
    });
    assert.equal(legacyAudit.status, 200, legacyAudit.text);
    assert.ok(legacyAudit.body.entries.some((entry: any) => entry.targetId === aliceId));
    const backup = await api(sqliteBase, "POST", "/api/admin/backup", {
      cookie: adminSq,
      headers: { origin: sqliteBase },
    });
    assert.equal(backup.status, 201, backup.text);
    const backupId = backup.body.backup.id as string;
    const backupAudit = await api(
      sqliteBase,
      "GET",
      `/api/admin/audit?action=admin.backup_create&targetId=${encodeURIComponent(backupId)}`,
      { cookie: adminSq },
    );
    assert.equal(backupAudit.status, 200);
    assert.equal(backupAudit.body.entries.length, 1);

    // Push：旧 VAPID/订阅已导入，新订阅持久化
    const pushStatus = gateway.push.status(aliceId);
    assert.equal(pushStatus.publicKey, legacyPushPublicKey);
    assert.equal(pushStatus.subscriptionCount, 1);
    const newPushStatus = await gateway.push.subscribe(aliceId, SQLITE_SUB, "SQLite UA");
    assert.equal(newPushStatus.publicKey, legacyPushPublicKey);
    assert.equal(newPushStatus.subscriptionCount, 2);

    await gateway.close();
    gateway = undefined;

    // 阶段三：SQLite 重启，不重复导入旧 JSON，全部运行时数据保留
    const restartLogs: Array<Record<string, unknown>> = [];
    gateway = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
      logger: (event) => restartLogs.push(event),
    });
    assert.equal(gateway.storageMode, "sqlite");
    assert.ok(gateway.database);
    assert.equal(gateway.database.healthCheck().ok, true);
    const restartBase = gateway.url.replace(/\/$/, "");
    const restartReady = await api(restartBase, "GET", "/api/ready");
    assert.equal(restartReady.status, 200);
    assert.equal(restartReady.body.checks.storage, "ok");
    assert.deepEqual(
      gateway.database
        .all<{ version: number | bigint }>("SELECT version FROM schema_migrations ORDER BY version ASC")
        .map((row) => Number(row.version)),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.equal(
      restartLogs.some(
        (event) =>
          typeof event.event === "string" &&
          event.event.startsWith("gateway.storage.legacy_") &&
          event.event.endsWith("_imported"),
      ),
      false,
      "existing SQLite rows must not re-import legacy JSON",
    );

    const count = (sql: string, ...params: Array<string | number>): number =>
      Number(gateway!.database!.get<{ count: number | bigint }>(sql, ...params)?.count ?? 0);
    assert.equal(count("SELECT COUNT(*) AS count FROM users"), 3);
    assert.equal(count("SELECT COUNT(*) AS count FROM rooms"), 2);
    assert.equal(count("SELECT COUNT(*) AS count FROM room_messages"), 2);
    assert.equal(count("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'user.create'"), 2);
    assert.equal(
      count("SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?", aliceId),
      2,
    );

    const adminRestart = await login(restartBase, "admin", "admin-pass");
    const aliceRestart = await login(restartBase, "alice");

    const friendsRestart = await api(restartBase, "GET", "/api/friends", { cookie: aliceRestart });
    const bobFriend = friendsRestart.body.friends.find((friend: any) => friend.user.id === bobId);
    assert.ok(bobFriend);
    assert.equal(bobFriend.remark, "SQLite Bob");

    const hostsRestart = await api(restartBase, "GET", "/api/hosts", { cookie: aliceRestart });
    assert.ok(hostsRestart.body.hosts.some((entry: any) => entry.id === "legacy-pc"));
    assert.ok(hostsRestart.body.hosts.some((entry: any) => entry.id === "sqlite-pc"));

    const messagesRestart = await api(
      restartBase,
      "GET",
      `/api/dm/conversations/${conversationId}/messages?limit=50`,
      { cookie: aliceRestart },
    );
    assert.equal(messagesRestart.status, 200);
    assert.deepEqual(
      messagesRestart.body.messages.map((message: any) => message.content),
      ["legacy-dm-1", "sqlite-dm-2"],
    );

    const roomsRestart = await api(restartBase, "GET", "/api/rooms", { cookie: aliceRestart });
    assert.equal(roomsRestart.status, 200);
    assert.ok(roomsRestart.body.rooms.some((room: any) => room.id === legacyRoomId));
    assert.ok(roomsRestart.body.rooms.some((room: any) => room.id === sqliteRoom2Id));
    const timelineRestart = await api(
      restartBase,
      "GET",
      `/api/rooms/${legacyRoomId}/timeline`,
      { cookie: aliceRestart },
    );
    assert.equal(timelineRestart.status, 200);
    assert.deepEqual(
      timelineRestart.body.items
        .filter((item: any) => item.kind === "post")
        .map((item: any) => item.post.text),
      ["@alice legacy-room-message", "@alice sqlite-room-message"],
    );

    const auditRestart = await api(
      restartBase,
      "GET",
      `/api/admin/audit?action=admin.backup_create&targetId=${encodeURIComponent(backupId)}`,
      { cookie: adminRestart },
    );
    assert.equal(auditRestart.status, 200);
    assert.equal(auditRestart.body.entries.length, 1);

    const pushRestart = gateway.push.status(aliceId);
    assert.equal(pushRestart.publicKey, legacyPushPublicKey);
    assert.equal(pushRestart.subscriptionCount, 2);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway JSON mode still creates no SQLite database while rooms/push/audit persist to JSON", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-json-full-"));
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
    const admin = await login(base, "admin", "admin-pass");
    const room = await api(base, "POST", "/api/rooms", {
      cookie: admin,
      body: { name: "JSON Room" },
    });
    assert.equal(room.status, 201, room.text);
    const adminMe = await api(base, "GET", "/api/auth/me", { cookie: admin });
    const adminId = adminMe.body.user.id as string;
    const pushStatus = await gateway.push.subscribe(adminId, LEGACY_SUB, "JSON UA");
    assert.equal(pushStatus.subscriptionCount, 1);
    await gateway.close();
    gateway = undefined;

    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);
    assert.equal(existsSync(path.join(dataDir, "gateway-rooms.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway-push-vapid.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway-push-subscriptions.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway-audit.json")), true);

    gateway = await startGateway({ dataDir, port: 0 });
    assert.equal(gateway.storageMode, "json");
    assert.equal(gateway.database, undefined);
    const restartBase = gateway.url.replace(/\/$/, "");
    const adminAgain = await login(restartBase, "admin", "admin-pass");
    const rooms = await api(restartBase, "GET", "/api/rooms", { cookie: adminAgain });
    assert.equal(rooms.status, 200);
    assert.ok(rooms.body.rooms.some((entry: any) => entry.name === "JSON Room"));
    const status = gateway.push.status(adminId);
    assert.equal(status.subscriptionCount, 1);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
