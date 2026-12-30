import { test } from "vitest";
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
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res, text };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("waitFor timeout" + (lastError ? ": " + String(lastError) : ""));
}

async function startHost(
  dir: string,
  gateway: { url: string; hostId?: string; hostSecret?: string },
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
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    gatewayUrl: gateway.url,
    ...(gateway.hostId && gateway.hostSecret
      ? { gateway: { url: gateway.url, hostId: gateway.hostId, hostSecret: gateway.hostSecret } }
      : {}),
  });
}

test("2026 用户入口：Gateway 登录、电脑在线校验、隧道反代与自动绑定 Host", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-entry-"));
  let gateway: RunningGateway | undefined;
  let hostA: RunningWebServer | undefined;
  let hostB: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl?.replace(/\/$/, "") ?? "";
    assert.ok(entry, "entryUrl should exist");

    // Gateway 管理员登录并注册第一台电脑（管理员电脑）
    const adminGwLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminGwLogin.status, 200);
    const adminGwCookie = cookieOf(adminGwLogin.res);
    const registered = await api(gwBase, "POST", "/api/hosts", {
      cookie: adminGwCookie,
      body: { id: "admin-pc", name: "管理员电脑", platform: "win32" },
    });
    assert.equal(registered.status, 201);
    const adminHostSecret = registered.body.hostSecret as string;

    // 管理员创建新用户 alice
    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminGwCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);

    // 启动管理员电脑 Host：显式凭据，立刻建立出站隧道
    hostA = await startHost(path.join(dir, "host-a"), {
      url: gwBase,
      hostId: "admin-pc",
      hostSecret: adminHostSecret,
    });

    // 手机/浏览器打开 2026（Gateway 入口）：未登录返回入口页
    const guestPage = await api(entry, "GET", "/");
    assert.equal(guestPage.status, 200);
    assert.match(guestPage.res.headers.get("content-type") ?? "", /text\/html/);
    assert.ok(guestPage.text.includes("portal-api/login"));
    assert.equal((await api(entry, "GET", "/api/bots")).status, 401);

    // 管理员登录入口 → 电脑在线 → 进入自己的 Host 界面
    const adminEntryLogin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminEntryLogin.status, 200);
    const adminCookie = cookieOf(adminEntryLogin.res);
    assert.equal(adminEntryLogin.body.online, true);
    assert.equal(adminEntryLogin.body.host.id, "admin-pc");

    const adminEntryPage = await api(entry, "GET", "/", { cookie: adminCookie });
    assert.equal(adminEntryPage.status, 200);
    assert.ok(adminEntryPage.text.includes('<div id="root">'), "should proxy Host Bot UI");
    const adminBot = await api(entry, "POST", "/api/bots", {
      cookie: adminCookie,
      body: { name: "AdminHostBot" },
    });
    assert.equal(adminBot.status, 201);
    const adminBotId = adminBot.body.id as string;

    // 桌面控制用户可通过 2026 使用桌面能力（非控制用户会被 Host 拒绝，见 desktop-control 测试）
    const desktopStatus = await api(entry, "GET", "/api/computer/status", { cookie: adminCookie });
    assert.equal(desktopStatus.status, 200);

    // alice 先手机登录：电脑还没登录绑定 → 提示「需要电脑登录才能连接」
    const aliceEntryLogin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceEntryLogin.status, 200);
    const aliceCookie = cookieOf(aliceEntryLogin.res);
    assert.equal(aliceEntryLogin.body.online, false);
    const aliceWaitingPage = await api(entry, "GET", "/", { cookie: aliceCookie });
    assert.equal(aliceWaitingPage.status, 200);
    assert.ok(aliceWaitingPage.text.includes("需要电脑登录才能连接"));
    const aliceOfflineApi = await api(entry, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(aliceOfflineApi.status, 503);
    assert.equal(aliceOfflineApi.body.error.code, "NEED_COMPUTER_LOGIN");

    // alice 在自己电脑启动 Host（没有手动注册/没有 hostSecret）并用 Gateway 账号登录绑定
    hostB = await startHost(path.join(dir, "host-b"), { url: gwBase });
    const aliceHostLogin = await api(hostB.url.replace(/\/$/, ""), "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceHostLogin.status, 200);

    // 等待自动注册 + 出站隧道连上 Gateway 入口
    const aliceState = await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: aliceCookie });
      return state.status === 200 && state.body.online ? state.body : undefined;
    });
    assert.equal(aliceState.user.name, "alice");
    assert.ok(aliceState.host?.id && aliceState.host.id !== "admin-pc");
    assert.equal(aliceState.host.name, os.hostname());

    // 手机入口现在能进入 alice 自己的 Bot 界面（来自她的电脑 Host B）
    const aliceHostBots = await api(entry, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(aliceHostBots.status, 200);
    assert.ok(Array.isArray(aliceHostBots.body));
    assert.equal(aliceHostBots.body.length, 1);
    assert.ok(String(aliceHostBots.body[0].id).startsWith("main-"));
    assert.ok(!aliceHostBots.body.some((bot: { id: string }) => bot.id === adminBotId));

    // 管理员仍通过 2026 进入自己的 Host A，不会串到 alice 的电脑
    const adminBots = await api(entry, "GET", "/api/bots", { cookie: adminCookie });
    assert.equal(adminBots.status, 200);
    assert.ok(adminBots.body.some((bot: { id: string }) => bot.id === adminBotId));
    const aliceHostId = aliceState.host.id as string;

    // 管理员重置 alice 密码：旧入口会话立即失效，Host 凭证被吊销并断开，需要重新登录绑定
    const aliceUserId = created.body.user.id as string;
    const reset = await api(gwBase, "POST", `/api/auth/users/${encodeURIComponent(aliceUserId)}/reset-password`, {
      cookie: adminGwCookie,
      body: { password: "alice-new-pass" },
    });
    assert.equal(reset.status, 200);
    const oldEntryBots = await api(entry, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(oldEntryBots.status, 401, "旧 2026 会话应被撤销");
    await waitFor(async () => {
      const hostsRes = await api(gwBase, "GET", "/api/admin/hosts", { cookie: adminGwCookie });
      const host = hostsRes.body.hosts.find((entry: { id: string }) => entry.id === aliceHostId);
      return host?.status === "offline";
    });

    // 新密码登录 2026：此时电脑仍离线，需要先在本机 Host 重新登录
    const aliceEntryRelogin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "alice", password: "alice-new-pass" },
    });
    assert.equal(aliceEntryRelogin.status, 200);
    const aliceNewCookie = cookieOf(aliceEntryRelogin.res);
    assert.equal(aliceEntryRelogin.body.online, false);
    const waitingAgain = await api(entry, "GET", "/api/bots", { cookie: aliceNewCookie });
    assert.equal(waitingAgain.status, 503);
    assert.equal(waitingAgain.body.error.code, "NEED_COMPUTER_LOGIN");

    // 本机 Host 用新密码重新登录：为原 hostId 轮换 hostSecret，隧道恢复且不产生重复主机
    const aliceHostRelogin = await api(hostB.url.replace(/\/$/, ""), "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-new-pass" },
    });
    assert.equal(aliceHostRelogin.status, 200);
    const aliceHostCookie = cookieOf(aliceHostRelogin.res);
    await waitFor(async () => {
      const status = await api(hostB!.url.replace(/\/$/, ""), "GET", "/api/desktop/gateway", {
        cookie: aliceHostCookie,
      });
      return status.status === 200 && status.body.bound === true && status.body.tunnel === "connected";
    });
    const rebound = await api(hostB.url.replace(/\/$/, ""), "GET", "/api/desktop/gateway", {
      cookie: aliceHostCookie,
    });
    assert.equal(rebound.body.hostId, aliceHostId);
    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: aliceNewCookie });
      return state.status === 200 && state.body.online && state.body.host?.id === aliceHostId;
    });
    const adminHostsAfter = await api(gwBase, "GET", "/api/admin/hosts", { cookie: adminGwCookie });
    assert.equal(
      adminHostsAfter.body.hosts.filter((entry: { ownerUserId: string }) => entry.ownerUserId === aliceUserId).length,
      1,
      "重新登录应复用原主机，不应注册出第二台电脑",
    );

    // 电脑下线后手机立即回到「需要电脑登录才能连接」
    await hostB.close();
    hostB = undefined;
    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: aliceNewCookie });
      return state.status === 200 && state.body.online === false;
    });
    const aliceOfflinePage = await api(entry, "GET", "/", { cookie: aliceNewCookie });
    assert.equal(aliceOfflinePage.status, 200);
    assert.ok(aliceOfflinePage.text.includes("需要电脑登录才能连接"));
    const aliceOfflineAgain = await api(entry, "GET", "/api/bots", { cookie: aliceNewCookie });
    assert.equal(aliceOfflineAgain.status, 503);
    assert.equal(aliceOfflineAgain.body.error.code, "NEED_COMPUTER_LOGIN");
  } finally {
    await hostB?.close().catch(() => undefined);
    await hostA?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
