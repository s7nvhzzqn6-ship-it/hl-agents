import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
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

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("waitFor timeout");
}

function connectTunnel(base: string, hostId: string, secret: string): Promise<{ ws: WebSocket; closed: Promise<void> }> {
  const url = base.replace(/^http/, "ws") + "/api/host/tunnel";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { "x-host-id": hostId, "x-host-secret": secret } });
    const closed = new Promise<void>((resolveClosed) => ws.once("close", () => resolveClosed()));
    ws.once("open", () => resolve({ ws, closed }));
    ws.once("error", reject);
  });
}

test("Gateway 安全加固：删除用户级联清理、Host 轮换/移除立即断连、通知权限与限流", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-hardening-"));
  let gateway: RunningGateway | undefined;
  try {
    const gw = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    gateway = gw;
    const base = gw.url.replace(/\/$/, "");
    const adminLogin = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const admin = cookieOf(adminLogin.res);
    const mkUser = async (name: string) => {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: name + "-pass", role: "member" },
      });
      assert.equal(created.status, 201);
      const login = await api(base, "POST", "/api/auth/login", { body: { username: name, password: name + "-pass" } });
      return { id: created.body.user.id as string, cookie: cookieOf(login.res) };
    };
    const alice = await mkUser("alice");
    const bob = await mkUser("bob");
    const carol = await mkUser("carol");

    // 好友 + 私聊
    const req = await api(base, "POST", "/api/friends/requests", { cookie: bob.cookie, body: { handle: "alice" } });
    assert.equal(req.status, 201);
    const reqId = req.body.request.id as string;
    assert.equal((await api(base, "POST", `/api/friends/requests/${reqId}/accept`, { cookie: alice.cookie })).status, 200);
    const conv = await api(base, "POST", "/api/dm/conversations", { cookie: bob.cookie, body: { userId: alice.id } });
    assert.equal(conv.status, 200);
    const convId = conv.body.conversation.id as string;
    const sent = await api(base, "POST", `/api/dm/conversations/${convId}/messages`, {
      cookie: bob.cookie,
      body: { content: "hello", clientMessageId: "c1" },
    });
    assert.equal(sent.status, 201);

    // 共享 Host 成员关系：admin-pc 邀请 bob
    const adminHost = await api(base, "POST", "/api/hosts", {
      cookie: admin,
      body: { id: "admin-pc", name: "管理员电脑", platform: "win32" },
    });
    assert.equal(adminHost.status, 201);
    const invite = await api(base, "POST", "/api/hosts/admin-pc/invites", { cookie: admin, body: { role: "member" } });
    assert.equal(invite.status, 201);
    const accept = await api(base, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, { cookie: bob.cookie });
    assert.equal(accept.status, 200);

    // bob 注册自己的 Host 并建立隧道
    const bobHost = await api(base, "POST", "/api/hosts", {
      cookie: bob.cookie,
      body: { id: "bob-pc", name: "Bob 电脑", platform: "darwin" },
    });
    assert.equal(bobHost.status, 201);
    const bobSecret = bobHost.body.hostSecret as string;
    const tunnel1 = await connectTunnel(base, "bob-pc", bobSecret);
    await waitFor(() => gw.tunnel.has("bob-pc"));
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Host 通知：不能通知非成员，成员/owner 允许
    const denied = await api(base, "POST", "/api/host/notify", {
      headers: { "x-host-id": "bob-pc", "x-host-secret": bobSecret },
      body: { title: "hi", body: "test", userIds: [carol.id] },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, "FORBIDDEN");
    const allowed = await api(base, "POST", "/api/host/notify", {
      headers: { "x-host-id": "bob-pc", "x-host-secret": bobSecret },
      body: { title: "hi", body: "test", userIds: [bob.id] },
    });
    assert.equal(allowed.status, 200);

    // 轮换 secret 立即断开旧隧道并拒绝旧 secret
    const rotated = await api(base, "POST", "/api/hosts/bob-pc/rotate-secret", { cookie: bob.cookie });
    assert.equal(rotated.status, 200);
    assert.ok(rotated.body.hostSecret && rotated.body.hostSecret !== bobSecret);
    await tunnel1.closed;
    assert.equal(gw.tunnel.has("bob-pc"), false);
    const oldHeartbeat = await fetch(base + "/api/host/heartbeat", {
      method: "POST",
      headers: { "x-host-id": "bob-pc", "x-host-secret": bobSecret, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(oldHeartbeat.status, 401);

    // 使用新 secret 建立隧道，然后移除 Host 应立即断开
    const newSecret = rotated.body.hostSecret as string;
    const tunnel2 = await connectTunnel(base, "bob-pc", newSecret);
    await waitFor(() => gw.tunnel.has("bob-pc"));
    const removed = await api(base, "DELETE", "/api/hosts/bob-pc", { cookie: bob.cookie });
    assert.equal(removed.status, 200);
    await tunnel2.closed;
    assert.equal(gw.tunnel.has("bob-pc"), false);

    // 删除 bob：级联删除好友/私聊/自有 Host/共享成员关系，并关闭会话
    const bobHost2 = await api(base, "POST", "/api/hosts", {
      cookie: bob.cookie,
      body: { id: "bob-pc2", name: "Bob 电脑 2", platform: "darwin" },
    });
    assert.equal(bobHost2.status, 201);
    const tunnel3 = await connectTunnel(base, "bob-pc2", bobHost2.body.hostSecret as string);
    await waitFor(() => gw.tunnel.has("bob-pc2"));
    const deleted = await api(base, "DELETE", `/api/auth/users/${bob.id}`, { cookie: admin });
    assert.equal(deleted.status, 204);
    await tunnel3.closed;
    assert.equal(gw.tunnel.has("bob-pc2"), false);

    const adminHosts = await api(base, "GET", "/api/admin/hosts", { cookie: admin });
    assert.ok(!adminHosts.body.hosts.some((h: any) => h.ownerUserId === bob.id));
    const adminHostView = await api(base, "GET", "/api/hosts/admin-pc", { cookie: admin });
    assert.ok(!adminHostView.body.host.members.some((m: any) => m.userId === bob.id));
    const aliceFriends = await api(base, "GET", "/api/friends", { cookie: alice.cookie });
    assert.equal(aliceFriends.body.friends.length, 0);
    const aliceConversations = await api(base, "GET", "/api/dm/conversations", { cookie: alice.cookie });
    assert.equal(aliceConversations.status, 200);
    assert.equal(aliceConversations.body.conversations.length, 0);
    const bobLogin = await api(base, "POST", "/api/auth/login", { body: { username: "bob", password: "bob-pass" } });
    assert.equal(bobLogin.status, 401);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
