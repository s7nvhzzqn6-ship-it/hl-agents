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
  options: {
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
    redirect?: "follow" | "manual";
  } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    redirect: options.redirect ?? "follow",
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

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("waitFor timeout");
}

function connectTunnel(base: string, hostId: string, secret: string): Promise<WebSocket> {
  const url = base.replace(/^http/, "ws") + "/api/host/tunnel";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { "x-host-id": hostId, "x-host-secret": secret } });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

test("Gateway hosts routes wired: create/heartbeat/self/notify/invites/members/desktop/rotate/home/bots/admin/entry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-hosts-wired-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  let tunnel: WebSocket | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl?.replace(/\/$/, "") ?? "";
    assert.ok(entry, "entryUrl should exist");

    const login = async (name: string, password: string): Promise<string> => {
      const res = await api(base, "POST", "/api/auth/login", { body: { username: name, password } });
      assert.equal(res.status, 200, `login failed for ${name}: ${res.text}`);
      return cookieOf(res.res);
    };
    const admin = await login("admin", "admin-pass");
    const createUser = async (name: string) => {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
      return { id: created.body.user.id as string, cookie: await login(name, `${name}-pass`) };
    };
    const alice = await createUser("alice");
    const bob = await createUser("bob");
    const carol = await createUser("carol");

    // 认证与 CSRF：未登录 401，跨源变更请求 403
    assert.equal((await api(base, "GET", "/api/hosts")).status, 401);
    const csrf = await api(base, "POST", "/api/hosts", {
      cookie: alice.cookie,
      headers: { origin: "https://evil.example" },
      body: { name: "Evil PC" },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error.code, "CSRF_REJECTED");

    // 空列表 → 注册第一台主机（secret 仅返回一次，自动成为主电脑）
    const empty = await api(base, "GET", "/api/hosts", { cookie: alice.cookie });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.hosts, []);

    const registered = await api(base, "POST", "/api/hosts", {
      cookie: alice.cookie,
      body: {
        id: "alice-pc",
        name: "Alice 的电脑",
        platform: "win32",
        version: "1.0.0",
        endpoint: "https://pc.example.com",
      },
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.body.host.id, "alice-pc");
    assert.equal(registered.body.host.isHome, true);
    assert.equal(registered.body.host.role, "owner");
    assert.equal(registered.body.host.desktopControlUserId, alice.id);
    assert.ok(typeof registered.body.hostSecret === "string" && registered.body.hostSecret.length > 0);
    const initialSecret = registered.body.hostSecret as string;

    const list = await api(base, "GET", "/api/hosts", { cookie: alice.cookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.homeHostId, "alice-pc");
    assert.equal(list.body.hosts.length, 1);
    assert.equal(list.body.hosts[0].hostSecret, undefined, "secret must not be exposed on list");
    assert.equal(list.body.hosts[0].status, "offline");

    const detail = await api(base, "GET", "/api/hosts/alice-pc", { cookie: alice.cookie });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.host.name, "Alice 的电脑");
    assert.equal(detail.body.host.hostSecret, undefined);

    // 更新主机信息
    const patched = await api(base, "PATCH", "/api/hosts/alice-pc", {
      cookie: alice.cookie,
      body: { name: "Alice Workstation", version: "1.1.0", endpoint: "https://pc2.example.com" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.host.name, "Alice Workstation");
    assert.equal(patched.body.host.version, "1.1.0");
    assert.equal(patched.body.host.endpoint, "https://pc2.example.com");

    // 心跳 / self / 非法凭证
    const bots = [{ id: "bot-1", name: "Main Bot", primary: true }];
    const badHeartbeat = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": "bad-secret" },
      body: { bots },
    });
    assert.equal(badHeartbeat.status, 401);
    const missingHeartbeatHeaders = await api(base, "POST", "/api/host/heartbeat", { body: {} });
    assert.equal(missingHeartbeatHeaders.status, 422);
    const heartbeat = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": initialSecret },
      body: { bots, endpoint: "https://pc2.example.com" },
    });
    assert.equal(heartbeat.status, 200);
    assert.equal(heartbeat.body.ok, true);
    assert.equal(heartbeat.body.host.id, "alice-pc");
    assert.equal(heartbeat.body.host.endpoint, "https://pc2.example.com");
    assert.equal(heartbeat.body.host.status, "offline");

    const hostSelf = await api(base, "GET", "/api/host/self", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": initialSecret },
    });
    assert.equal(hostSelf.status, 200);
    assert.equal(hostSelf.body.host.id, "alice-pc");
    assert.equal(hostSelf.body.host.endpoint, "https://pc2.example.com");
    assert.ok(hostSelf.body.host.memberUserIds.includes(alice.id));
    const badSelf = await api(base, "GET", "/api/host/self", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": "wrong" },
    });
    assert.equal(badSelf.status, 401);

    // Host 通知：仅成员可被通知，非成员 403
    const deniedNotify = await api(base, "POST", "/api/host/notify", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": initialSecret },
      body: { title: "Hi", body: "There", userIds: [carol.id] },
    });
    assert.equal(deniedNotify.status, 403);
    assert.equal(deniedNotify.body.error.code, "FORBIDDEN");
    const allowedNotify = await api(base, "POST", "/api/host/notify", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": initialSecret },
      body: { title: "Hi", body: "There", userIds: [alice.id], url: "/inbox", tag: "t1" },
    });
    assert.equal(allowedNotify.status, 200);
    assert.equal(allowedNotify.body.ok, true);

    // /api/me/bots 返回所属主机及其 bots
    const meBots = await api(base, "GET", "/api/me/bots", { cookie: alice.cookie });
    assert.equal(meBots.status, 200);
    assert.equal(meBots.body.hosts.length, 1);
    assert.equal(meBots.body.hosts[0].id, "alice-pc");
    assert.equal(meBots.body.hosts[0].isHome, true);
    assert.deepEqual(meBots.body.hosts[0].bots, bots);

    // 邀请创建/列表/接受/撤销
    const invite = await api(base, "POST", "/api/hosts/alice-pc/invites", {
      cookie: alice.cookie,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    assert.equal(invite.body.invite.role, "member");
    const inviteList = await api(base, "GET", "/api/hosts/alice-pc/invites", { cookie: alice.cookie });
    assert.equal(inviteList.status, 200);
    assert.ok(inviteList.body.invites.some((item: any) => item.id === invite.body.invite.id));

    const accepted = await api(base, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
      cookie: bob.cookie,
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.host.id, "alice-pc");
    assert.equal(accepted.body.host.role, "member");
    assert.equal(accepted.body.host.isHome, true);

    const carolInvite = await api(base, "POST", "/api/hosts/alice-pc/invites", {
      cookie: alice.cookie,
      body: { role: "viewer" },
    });
    assert.equal(carolInvite.status, 201);
    const revoked = await api(base, "DELETE", `/api/host-invites/${carolInvite.body.invite.id}`, {
      cookie: alice.cookie,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.invite.id, carolInvite.body.invite.id);
    assert.equal(revoked.body.invite.status, "revoked");

    // 成员角色、桌面控制用户、移除成员
    const promote = await api(base, "PATCH", `/api/hosts/alice-pc/members/${bob.id}`, {
      cookie: alice.cookie,
      body: { role: "admin" },
    });
    assert.equal(promote.status, 200);
    assert.ok(promote.body.host.members.some((m: any) => m.userId === bob.id && m.role === "admin"));

    const bobDesktop = await api(base, "POST", "/api/hosts/alice-pc/desktop-control", {
      cookie: bob.cookie,
      body: { userId: bob.id },
    });
    assert.equal(bobDesktop.status, 403);
    const badDesktop = await api(base, "POST", "/api/hosts/alice-pc/desktop-control", {
      cookie: alice.cookie,
      body: { userId: 123 },
    });
    assert.equal(badDesktop.status, 422);
    const setDesktop = await api(base, "POST", "/api/hosts/alice-pc/desktop-control", {
      cookie: alice.cookie,
      body: { userId: bob.id },
    });
    assert.equal(setDesktop.status, 200);
    assert.equal(setDesktop.body.host.desktopControlUserId, bob.id);

    // 成员：bob 成为主电脑成员后不可直接移除（409），先给 bob 注册自己的主电脑并切换 home
    const removeHome = await api(base, "DELETE", `/api/hosts/alice-pc/members/${bob.id}`, {
      cookie: alice.cookie,
    });
    assert.equal(removeHome.status, 409);

    const bobHost = await api(base, "POST", "/api/hosts", {
      cookie: bob.cookie,
      body: { id: "bob-pc", name: "Bob 的电脑", platform: "darwin" },
    });
    assert.equal(bobHost.status, 201);
    assert.equal(bobHost.body.host.isHome, false);
    const bobHome = await api(base, "POST", "/api/hosts/bob-pc/home", { cookie: bob.cookie });
    assert.equal(bobHome.status, 200);
    assert.equal(bobHome.body.homeHostId, "bob-pc");
    assert.equal(bobHome.body.host.isHome, true);
    const bobHosts = await api(base, "GET", "/api/hosts", { cookie: bob.cookie });
    assert.equal(bobHosts.body.homeHostId, "bob-pc");
    assert.equal(bobHosts.body.hosts.find((h: any) => h.id === "alice-pc")?.isHome, false);

    const removeBob = await api(base, "DELETE", `/api/hosts/alice-pc/members/${bob.id}`, {
      cookie: alice.cookie,
    });
    assert.equal(removeBob.status, 200);
    assert.equal((await api(base, "GET", "/api/hosts/alice-pc", { cookie: bob.cookie })).status, 403);

    // 轮换 secret：旧 secret 失效，新 secret 可用
    const rotated = await api(base, "POST", "/api/hosts/alice-pc/rotate-secret", {
      cookie: alice.cookie,
    });
    assert.equal(rotated.status, 200);
    const rotatedSecret = rotated.body.hostSecret as string;
    assert.ok(rotatedSecret && rotatedSecret !== initialSecret);
    const oldHeartbeat = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": initialSecret },
      body: {},
    });
    assert.equal(oldHeartbeat.status, 401);
    const newHeartbeat = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": rotatedSecret },
      body: { bots },
    });
    assert.equal(newHeartbeat.status, 200);

    // 管理端主机列表：普通用户 403，admin 可查看在线状态
    assert.equal((await api(base, "GET", "/api/admin/hosts", { cookie: alice.cookie })).status, 403);
    const adminHostsOffline = await api(base, "GET", "/api/admin/hosts", { cookie: admin });
    assert.equal(adminHostsOffline.status, 200);
    const adminHostOffline = adminHostsOffline.body.hosts.find((h: any) => h.id === "alice-pc");
    assert.ok(adminHostOffline);
    assert.equal(adminHostOffline.status, "offline");

    // 离线主机不可进入
    const offlineEnter = await api(base, "GET", "/api/admin/hosts/alice-pc/enter", {
      cookie: admin,
      redirect: "manual",
    });
    assert.equal(offlineEnter.status, 409);
    assert.equal(offlineEnter.body.error.code, "HOST_OFFLINE");

    // 建立真实出站隧道：主机在线、admin 可进入并跳转到晚绑定的 entry 地址
    tunnel = await connectTunnel(base, "alice-pc", rotatedSecret);
    await waitFor(() => gateway!.tunnel.has("alice-pc"));
    const onlineHeartbeat = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": rotatedSecret },
      body: { bots },
    });
    assert.equal(onlineHeartbeat.status, 200);
    assert.equal(onlineHeartbeat.body.host.status, "online");

    const meBotsOnline = await api(base, "GET", "/api/me/bots", { cookie: alice.cookie });
    assert.equal(meBotsOnline.status, 200);
    assert.equal(meBotsOnline.body.hosts.find((h: any) => h.id === "alice-pc")?.status, "online");

    const adminHostsOnline = await api(base, "GET", "/api/admin/hosts", { cookie: admin });
    assert.equal(
      adminHostsOnline.body.hosts.find((h: any) => h.id === "alice-pc")?.status,
      "online",
    );

    const memberEnter = await api(base, "GET", "/api/admin/hosts/alice-pc/enter", {
      cookie: alice.cookie,
      redirect: "manual",
    });
    assert.equal(memberEnter.status, 403);

    const enter = await api(base, "GET", "/api/admin/hosts/alice-pc/enter", {
      cookie: admin,
      redirect: "manual",
    });
    assert.equal(enter.status, 302);
    assert.equal(enter.res.headers.get("location"), entry + "/");
    const setCookie = enter.res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /hl_entry_host=alice-pc/);
    assert.match(setCookie, /HttpOnly/);
    const entryHost = setCookie.split(";")[0]!;

    // 入口状态接口结合共享会话 + 入口选电脑 cookie 选择在线主机
    const entryState = await api(entry, "GET", "/portal-api/state", {
      cookie: `${admin}; ${entryHost}`,
    });
    assert.equal(entryState.status, 200);
    assert.equal(entryState.body.selectedHostId, "alice-pc");
    assert.equal(entryState.body.online, true);

    // 审计记录包含 admin_enter
    const audit = await api(base, "GET", "/api/admin/audit?action=host.admin_enter", {
      cookie: admin,
    });
    assert.equal(audit.status, 200);
    assert.ok(
      audit.body.entries.some(
        (item: any) => item.targetId === "alice-pc" && item.actorUserId,
      ),
    );
  } finally {
    tunnel?.close();
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
