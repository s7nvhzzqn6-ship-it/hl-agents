import assert from "node:assert/strict";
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
  return { status: res.status, body, res };
}

async function setupUsers(base: string) {
  const adminLogin = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
  const admin = cookieOf(adminLogin.res);
  const users: Record<string, { id: string; cookie: string }> = {};
  for (const name of ["alice", "bob", "carol"]) {
    const created = await api(base, "POST", "/api/auth/users", {
      cookie: admin,
      body: { username: name, password: name + "-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const login = await api(base, "POST", "/api/auth/login", { body: { username: name, password: name + "-pass" } });
    users[name] = { id: created.body.user.id, cookie: cookieOf(login.res) };
  }
  return { admin, users };
}

test("好友邀请链接与主电脑迁移", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-invites-"));
  const gw = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    admin: { username: "admin", password: "admin-pass" },
  });
  try {
    const base = gw.url.replace(/\/$/, "");
    const { admin, users } = await setupUsers(base);
    const { alice, bob, carol } = users;

    // Bob 设置为仅接受链接：直接好友请求被拒
    const privacy = await api(base, "PATCH", "/api/me/privacy", {
      cookie: bob.cookie,
      body: { requestPolicy: "link-only" },
    });
    assert.equal(privacy.status, 200);
    const direct = await api(base, "POST", "/api/friends/requests", { cookie: alice.cookie, body: { handle: "bob" } });
    assert.equal(direct.status, 403);
    assert.equal(direct.body.error.code, "FRIEND_REQUESTS_CLOSED");

    const created = await api(base, "POST", "/api/friend-invites", { cookie: bob.cookie, body: { maxUses: 1 } });
    assert.equal(created.status, 201);
    assert.match(created.body.invite.token, /^[0-9a-f]{48}$/);
    assert.equal(created.body.invite.maxUses, 1);
    const token = created.body.invite.token as string;
    const list = await api(base, "GET", "/api/friend-invites", { cookie: bob.cookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.invites.length, 1);
    assert.equal(list.body.invites[0].status, "pending");
    assert.equal(list.body.invites[0].token, undefined);

    const accepted = await api(base, "POST", `/api/friend-invites/${token}/accept`, { cookie: alice.cookie });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.friend.user.name, "bob");
    const aliceFriends = await api(base, "GET", "/api/friends", { cookie: alice.cookie });
    assert.ok(aliceFriends.body.friends.some((friend: any) => friend.user.name === "bob"));

    // 一次性链接已被 Alice 使用，Carol 不能再用
    const exhausted = await api(base, "POST", `/api/friend-invites/${token}/accept`, { cookie: carol.cookie });
    assert.equal(exhausted.status, 409);
    assert.equal(exhausted.body.error.code, "INVITE_USED");

    const second = await api(base, "POST", "/api/friend-invites", { cookie: bob.cookie, body: { maxUses: 5 } });
    assert.equal(second.status, 201);
    const revoked = await api(base, "DELETE", `/api/friend-invites/${second.body.invite.id}`, { cookie: bob.cookie });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.invite.status, "revoked");
    const rejected = await api(base, "POST", `/api/friend-invites/${second.body.invite.token}/accept`, { cookie: carol.cookie });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.error.code, "INVITE_REVOKED");

    // 创建邀请限流：同一用户每小时最多 20 次
    let limited = false;
    for (let index = 0; index < 25; index += 1) {
      const res = await api(base, "POST", "/api/friend-invites", { cookie: bob.cookie, body: {} });
      if (res.status === 429) {
        limited = true;
        assert.equal(res.body.error.code, "FRIEND_INVITE_RATE_LIMITED");
        break;
      }
    }
    assert.equal(limited, true);

    // 主电脑迁移：admin 注册两台电脑，可显式把 homeHostId 切到第二台
    const hostA = await api(base, "POST", "/api/hosts", {
      cookie: admin,
      body: { id: "pc-a", name: "电脑 A", platform: "win32" },
    });
    const hostB = await api(base, "POST", "/api/hosts", {
      cookie: admin,
      body: { id: "pc-b", name: "电脑 B", platform: "darwin" },
    });
    assert.equal(hostA.status, 201);
    assert.equal(hostB.status, 201);
    let hosts = await api(base, "GET", "/api/hosts", { cookie: admin });
    assert.equal(hosts.body.homeHostId, "pc-a");
    const moved = await api(base, "POST", "/api/hosts/pc-b/home", { cookie: admin });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.homeHostId, "pc-b");
    assert.equal(moved.body.host.isHome, true);
    hosts = await api(base, "GET", "/api/hosts", { cookie: admin });
    assert.equal(hosts.body.homeHostId, "pc-b");
    assert.equal(hosts.body.hosts.find((host: any) => host.id === "pc-b").isHome, true);
    assert.equal(hosts.body.hosts.find((host: any) => host.id === "pc-a").isHome, false);
    const forbidden = await api(base, "POST", "/api/hosts/pc-b/home", { cookie: alice.cookie });
    assert.equal(forbidden.status, 403);
  } finally {
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("私聊治理：静音/归档/软删除与 Bot 回复冷却、每日上限", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-dm-prefs-"));
  const gw = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    admin: { username: "admin", password: "admin-pass" },
  });
  try {
    const base = gw.url.replace(/\/$/, "");
    const { users } = await setupUsers(base);
    const { alice, bob } = users;
    const req = await api(base, "POST", "/api/friends/requests", { cookie: alice.cookie, body: { handle: "bob" } });
    assert.equal(req.status, 201);
    const accept = await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob.cookie });
    assert.equal(accept.status, 200);
    const opened = await api(base, "POST", "/api/dm/conversations", { cookie: alice.cookie, body: { userId: bob.id } });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id as string;
    const first = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice.cookie,
      body: { content: "第一条" },
    });
    assert.equal(first.status, 201);

    const prefs = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/prefs`, {
      cookie: bob.cookie,
      body: { muted: true, archived: true },
    });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.body.conversation.muted, true);
    assert.equal(prefs.body.conversation.archived, true);
    const hiddenList = await api(base, "GET", "/api/dm/conversations", { cookie: bob.cookie });
    assert.equal(hiddenList.body.conversations.length, 0);
    const archivedList = await api(base, "GET", "/api/dm/conversations?includeArchived=1", { cookie: bob.cookie });
    assert.equal(archivedList.body.conversations.length, 1);
    assert.equal(archivedList.body.conversations[0].muted, true);

    // 软删除后从列表隐藏；新消息到达时自动恢复显示并取消归档
    const del = await api(base, "DELETE", `/api/dm/conversations/${conversationId}`, { cookie: bob.cookie });
    assert.equal(del.status, 200);
    const afterDelete = await api(base, "GET", "/api/dm/conversations?includeArchived=1", { cookie: bob.cookie });
    assert.equal(afterDelete.body.conversations.length, 0);
    const second = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice.cookie,
      body: { content: "第二条" },
    });
    assert.equal(second.status, 201);
    const restored = await api(base, "GET", "/api/dm/conversations", { cookie: bob.cookie });
    assert.equal(restored.body.conversations.length, 1);
    assert.equal(restored.body.conversations[0].archived, false);
    assert.equal(restored.body.conversations[0].muted, true);

    // 主 Bot 回复冷却与每日次数限制：Bob 注册主电脑并提供 hostSecret 直接调用 Host 接口
    const bobHost = await api(base, "POST", "/api/hosts", {
      cookie: bob.cookie,
      body: { id: "bob-pc", name: "Bob 电脑", platform: "darwin" },
    });
    assert.equal(bobHost.status, 201);
    const hostHeaders = { "x-host-id": "bob-pc", "x-host-secret": bobHost.body.hostSecret as string };
    const policy = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: bob.cookie,
      body: { mode: "reply", botCooldownMs: 60_000, botDailyLimit: 2 },
    });
    assert.equal(policy.status, 200);
    assert.equal(policy.body.conversation.botPolicy.botCooldownMs, 60_000);
    assert.equal(policy.body.conversation.botPolicy.botDailyLimit, 2);

    const firstBot = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: { ownerUserId: bob.id, botId: "main", conversationId, content: "bot reply 1" },
    });
    assert.equal(firstBot.status, 201);
    const cooled = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: { ownerUserId: bob.id, botId: "main", conversationId, content: "too soon" },
    });
    assert.equal(cooled.status, 429);
    assert.equal(cooled.body.error.code, "BOT_REPLY_COOLDOWN");

    const daily = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: bob.cookie,
      body: { botCooldownMs: 0, botDailyLimit: 1 },
    });
    assert.equal(daily.status, 200);
    const capped = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: { ownerUserId: bob.id, botId: "main", conversationId, content: "over daily limit" },
    });
    assert.equal(capped.status, 429);
    assert.equal(capped.body.error.code, "BOT_REPLY_DAILY_LIMIT");
  } finally {
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function streamReader() {
  const controller = new AbortController();
  let text = "";
  const decoder = new TextDecoder();
  return {
    controller,
    get text() {
      return text;
    },
    async open(url: string, headers: Record<string, string>) {
      const res = await fetch(url, { headers, signal: controller.signal });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream");
      const reader = res.body!.getReader();
      return {
        async readUntil(predicate: (value: string) => boolean, timeoutMs = 3000) {
          const started = Date.now();
          while (!predicate(text)) {
            if (Date.now() - started > timeoutMs) throw new Error("SSE timeout; buffer=" + text);
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
          }
          assert.ok(predicate(text), "SSE condition not met; buffer=" + text);
        },
        cancel: () => reader.cancel().catch(() => undefined),
      };
    },
  };
}

test("SSE 事件序号与 Last-Event-ID 断线补发", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sse-replay-"));
  const gw = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    admin: { username: "admin", password: "admin-pass" },
  });
  try {
    const base = gw.url.replace(/\/$/, "");
    const login = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const cookie = cookieOf(login.res);
    const me = await api(base, "GET", "/api/auth/me", { cookie });
    const userId = me.body.user.id as string;

    const firstStream = streamReader();
    const opened = await firstStream.open(base + "/api/events", { cookie });
    await opened.readUntil((text) => text.includes(": connected"));
    gw.events.publish(userId, { type: "friend.presence", userId: "peer-1", online: true });
    await opened.readUntil((text) => text.includes('"online":true'));
    const firstIdMatch = /id: (\d+)/.exec(firstStream.text);
    assert.ok(firstIdMatch, "first event should include SSE id");
    const firstId = Number(firstIdMatch[1]);
    await opened.cancel();
    firstStream.controller.abort();

    // 断开期间产生的新事件
    gw.events.publish(userId, { type: "friend.presence", userId: "peer-1", online: false });

    const secondStream = streamReader();
    const reconnected = await secondStream.open(base + "/api/events", {
      cookie,
      "last-event-id": String(firstId),
    });
    await reconnected.readUntil((text) => text.includes('"online":false'));
    const ids = [...secondStream.text.matchAll(/id: (\d+)/g)].map((match) => Number(match[1]));
    assert.ok(ids.every((id) => id > firstId));
    assert.ok(!secondStream.text.includes('"online":true'), "已收到过的事件不应重复补发");
    await reconnected.cancel();
    secondStream.controller.abort();
  } finally {
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});
