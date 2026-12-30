import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createGatewayUser, gatewayLogin } from "../fixtures/gateway-auth.ts";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

/** 账号模式下非 owner 需要先被邀请为这台 Host 的成员才能登录本机 Host */
async function inviteMemberToHost(gwBase: string, adminCookie: string, memberCookie: string): Promise<void> {
  const hosts = await api(gwBase, "GET", "/api/hosts", { cookie: adminCookie });
  const hostId = hosts.body.hosts[0]?.id as string | undefined;
  assert.ok(hostId, "host should be bound");
  const invite = await api(gwBase, "POST", `/api/hosts/${hostId}/invites`, {
    cookie: adminCookie,
    body: { role: "member" },
  });
  assert.equal(invite.status, 201);
  const accepted = await api(gwBase, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
    cookie: memberCookie,
  });
  assert.equal(accepted.status, 200);
}

async function startHost(
  dir: string,
  options: { gatewayUrl?: string; dataDir?: string; botsDir?: string } = {},
): Promise<RunningWebServer> {
  return startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace: path.join(dir, "workspace"),
      maxSteps: 4,
      maxToolCalls: 4,
      configPath: null,
    },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: options.dataDir ?? path.join(dir, "data"),
    botsDir: options.botsDir ?? path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
  });
}

test("Gateway 统一账号：Host 只接受 Gateway 账号登录并隔离用户 Bot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-unified-auth-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");

    const gwLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gwLogin.status, 200);
    const gwAdminCookie = cookieOf(gwLogin.res);
    assert.ok(gwAdminCookie.startsWith("hl_gw_session="));
    const adminId = gwLogin.body.user.id as string;

    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: gwAdminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const aliceId = created.body.user.id as string;

    host = await startHost(dir, { gatewayUrl: gwBase });
    const base = host.url.replace(/\/$/, "");

    // 无 cookie / 旧本地 cookie / bootstrap 都不放行
    assert.equal((await api(base, "GET", "/api/bots")).status, 401);
    assert.equal(
      (await api(base, "GET", "/api/bots", { cookie: "hl_session=forged" })).status,
      401,
    );
    const boot = await fetch(base + "/auth?token=legacy", { redirect: "manual" });
    assert.equal(boot.status, 404);

    // Gateway 账号可登录 Host，Host 签发同名 Gateway 会话 cookie
    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.body.user.id, adminId);
    const adminCookie = cookieOf(adminLogin.res);
    assert.ok(adminCookie.startsWith("hl_gw_session="));

    const me = await api(base, "GET", "/api/auth/me", { cookie: adminCookie });
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.principal, { kind: "user", userId: adminId, role: "owner" });
    const hostMeta = await api(base, "GET", "/api/meta", { cookie: adminCookie });
    assert.equal(hostMeta.status, 200);
    assert.equal(hostMeta.body.gatewayMode, true);

    // Host 不再提供本地用户管理；账号统一在 Gateway
    for (const [method, pathname] of [
      ["GET", "/api/auth/users"],
      ["POST", "/api/auth/users"],
      ["PATCH", `/api/auth/users/${aliceId}`],
      ["POST", "/api/auth/change-password"],
    ] as const) {
      const res = await api(base, method, pathname, {
        cookie: adminCookie,
        ...(method === "GET" ? {} : { body: {} }),
      });
      assert.equal(res.status, 404, `${method} ${pathname}`);
    }

    // 错误密码被 Gateway 拒绝
    const bad = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "wrong" },
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, "INVALID_CREDENTIALS");

    // admin 创建 Bot；alice 登录后只看到自己的主 Bot
    const adminBot = await api(base, "POST", "/api/bots", {
      cookie: adminCookie,
      body: { name: "AdminBot" },
    });
    assert.equal(adminBot.status, 201);
    const adminBotId = adminBot.body.id as string;

    // 非成员不能登录本机 Host；被邀请为这台 Host 的成员后才可以
    const aliceGatewayCookie = await gatewayLogin(gwBase, "alice", "alice-pass");
    const aliceDenied = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceDenied.status, 403);
    assert.equal(aliceDenied.body.error.code, "NOT_HOST_MEMBER");
    await inviteMemberToHost(gwBase, gwAdminCookie, aliceGatewayCookie);

    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    assert.equal(aliceLogin.body.user.id, aliceId);
    const aliceCookie = cookieOf(aliceLogin.res);

    // 浏览器同源 cookie 也是 Gateway 会话：可直接访问 Gateway 的其他接口
    const gwMe = await api(gwBase, "GET", "/api/auth/me", { cookie: aliceCookie });
    assert.equal(gwMe.status, 200);
    assert.equal(gwMe.body.user.id, aliceId);

    const aliceBots = await api(base, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(aliceBots.status, 200);
    assert.equal(aliceBots.body.length, 1);
    assert.ok(String(aliceBots.body[0].id).startsWith("main-"));
    assert.ok(!aliceBots.body.some((bot: { id: string }) => bot.id === adminBotId));
    const denied = await api(base, "GET", `/api/bots/${adminBotId}/settings`, { cookie: aliceCookie });
    assert.equal(denied.status, 403);

    // Host 登出会同步撤销 Gateway 会话
    const logout = await api(base, "POST", "/api/auth/logout", { cookie: aliceCookie });
    assert.equal(logout.status, 204);
    assert.equal((await api(base, "GET", "/api/bots", { cookie: aliceCookie })).status, 401);
    assert.equal((await api(gwBase, "GET", "/api/auth/me", { cookie: aliceCookie })).status, 401);
  } finally {
    await host?.close();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("本地设备模式无需登录；切换 Gateway 后只接受 Gateway 账号，旧本地认证不再可用", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-unified-local-device-"));
  let localHost: RunningWebServer | undefined;
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    // 1) 本地设备模式：loopback 自动作为本机 owner，没有本地账号/登录
    localHost = await startHost(dir);
    const localBase = localHost.url.replace(/\/$/, "");
    const localMe = await api(localBase, "GET", "/api/auth/me");
    assert.equal(localMe.status, 200);
    assert.equal(localMe.body.principal.userId, "local-owner");
    assert.equal(localMe.body.principal.role, "owner");
    assert.equal(
      (await api(localBase, "POST", "/api/auth/login", { body: { username: "admin", password: "x" } })).status,
      404,
    );
    assert.equal((await api(localBase, "GET", "/api/auth/users")).status, 404);
    const legacyBot = await api(localBase, "POST", "/api/bots", { body: { name: "LocalOnlyBot" } });
    assert.equal(legacyBot.status, 201);
    const legacyBotId = legacyBot.body.id as string;
    await localHost.close();
    localHost = undefined;

    // 2) 同一数据目录改用 Gateway 统一账号：只接受 Gateway 登录
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "gateway-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    host = await startHost(dir, { gatewayUrl: gwBase });
    const base = host.url.replace(/\/$/, "");
    assert.equal((await api(base, "GET", "/api/auth/me")).status, 401);
    const gwLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "gateway-pass" },
    });
    assert.equal(gwLogin.status, 200);
    const cookie = cookieOf(gwLogin.res);
    const bots = await api(base, "GET", "/api/bots", { cookie });
    assert.equal(bots.status, 200);
    // 旧本地设备模式的无主 Bot 属于 Host owner 的历史数据；Gateway 普通成员看不到
    const gwAdminCookie = await gatewayLogin(gwBase, "admin", "gateway-pass");
    await createGatewayUser(gwBase, gwAdminCookie, "member1", "member-pass", "member");
    const memberGatewayCookie = await gatewayLogin(gwBase, "member1", "member-pass");
    await inviteMemberToHost(gwBase, gwAdminCookie, memberGatewayCookie);
    const memberLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "member1", password: "member-pass" },
    });
    assert.equal(memberLogin.status, 200);
    const memberBots = await api(base, "GET", "/api/bots", { cookie: cookieOf(memberLogin.res) });
    assert.equal(memberBots.status, 200);
    assert.ok(!memberBots.body.some((bot: { id: string }) => bot.id === legacyBotId));
  } finally {
    await host?.close();
    await localHost?.close();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
