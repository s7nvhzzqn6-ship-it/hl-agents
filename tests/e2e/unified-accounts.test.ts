import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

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
    const boot = await fetch(host.bootstrapUrl, { redirect: "manual" });
    assert.equal(boot.status, 400);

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
      assert.equal(res.status, 403, `${method} ${pathname}`);
      assert.equal(res.body.error.code, "GATEWAY_MANAGED");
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

test("Gateway 统一账号：旧本地同名账号的 Bot 在首次登录时迁移到 Gateway userId", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-unified-migrate-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  let localHost: RunningWebServer | undefined;
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    // 1) 独立模式：创建旧本地 admin 及其 Bot
    process.env.HL_ADMIN_USER = "admin";
    process.env.HL_ADMIN_PASSWORD = "local-pass";
    localHost = await startHost(dir);
    const localBase = localHost.url.replace(/\/$/, "");
    const localLogin = await api(localBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "local-pass" },
    });
    assert.equal(localLogin.status, 200);
    const localUserId = localLogin.body.user.id as string;
    const localCookie = cookieOf(localLogin.res);
    assert.ok(localCookie.startsWith("hl_session="));
    const legacyBot = await api(localBase, "POST", "/api/bots", {
      cookie: localCookie,
      body: { name: "LegacyBot" },
    });
    assert.equal(legacyBot.status, 201);
    const legacyBotId = legacyBot.body.id as string;
    await localHost.close();
    localHost = undefined;

    // 2) Gateway 统一账号模式：同一数据目录，连接 Gateway
    process.env.HL_ADMIN_USER = "unused-env-admin";
    process.env.HL_ADMIN_PASSWORD = "unused-pass";
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "gateway-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    host = await startHost(dir, { gatewayUrl: gwBase });
    const base = host.url.replace(/\/$/, "");

    // 旧本地密码/旧本地 cookie 不再可用
    const oldPass = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "local-pass" },
    });
    assert.equal(oldPass.status, 401);
    assert.equal(
      (await api(base, "GET", "/api/bots", { cookie: localCookie })).status,
      401,
    );

    // 用同名 Gateway 账号登录：自动接管旧本地账号名下的 Bot
    const gwLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "gateway-pass" },
    });
    assert.equal(gwLogin.status, 200);
    const gatewayUserId = gwLogin.body.user.id as string;
    assert.notEqual(gatewayUserId, localUserId);
    const cookie = cookieOf(gwLogin.res);
    const bots = await api(base, "GET", "/api/bots", { cookie });
    assert.equal(bots.status, 200);
    assert.ok(bots.body.some((bot: { id: string }) => bot.id === legacyBotId));
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER;
    else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD;
    else process.env.HL_ADMIN_PASSWORD = prevPass;
    await host?.close();
    await localHost?.close();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
