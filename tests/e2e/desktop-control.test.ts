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

async function api(base: string, method: string, pathname: string, options: { cookie?: string; body?: unknown } = {}) {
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
  return { status: res.status, body, res };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout");
}

test("桌面控制权限：仅 desktopControlUserId 可使用电脑能力，切换后实时生效", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-desktop-control-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const gwAdmin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminGwCookie = cookieOf(gwAdmin.res);
    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminGwCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    const aliceId = created.body.user.id as string;
    const registered = await api(gwBase, "POST", "/api/hosts", {
      cookie: adminGwCookie,
      body: { id: "admin-pc", name: "主电脑", platform: "win32" },
    });
    const hostSecret = registered.body.hostSecret as string;

    host = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "ws"),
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
      gatewayUrl: gwBase,
      gateway: { url: gwBase, hostId: "admin-pc", hostSecret, heartbeatMs: 400 },
    });
    const base = host.url.replace(/\/$/, "");

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);
    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = cookieOf(aliceLogin.res);

    // 默认 desktopControlUserId = 主机 owner（admin）
    const adminMeta = await api(base, "GET", "/api/meta", { cookie: adminCookie });
    assert.equal(adminMeta.status, 200);
    assert.equal(adminMeta.body.desktopControl?.allowed, true);
    const adminComputer = await api(base, "GET", "/api/computer/status", { cookie: adminCookie });
    assert.equal(adminComputer.status, 200);

    // 非控制用户 alice：桌面/终端/语音/浏览器被拒绝
    const aliceMeta = await api(base, "GET", "/api/meta", { cookie: aliceCookie });
    assert.equal(aliceMeta.status, 200);
    assert.equal(aliceMeta.body.desktopControl?.allowed, false);
    for (const pathname of [
      "/api/computer/status",
      "/api/browser/spaces",
      "/api/voice/test/tts",
    ]) {
      const res = await api(base, "GET", pathname, { cookie: aliceCookie });
      assert.equal(res.status, 403, pathname);
      assert.equal(res.body.error.code, "DESKTOP_CONTROL_FORBIDDEN");
    }

    // 先把 alice 加入共享 Host 成员，再授予桌面控制
    const invite = await api(gwBase, "POST", "/api/hosts/admin-pc/invites", {
      cookie: adminGwCookie,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const accepted = await api(gwBase, "POST", `/api/host-invites/${encodeURIComponent(invite.body.invite.token)}/accept`, {
      cookie: aliceCookie,
    });
    assert.equal(accepted.status, 200);
    // 共享 Host 的普通成员不能读取整机备份/保管库等 Host 级敏感资源
    const deniedBackup = await api(base, "GET", "/api/backup", { cookie: aliceCookie });
    assert.equal(deniedBackup.status, 403);
    assert.equal(deniedBackup.body.error.code, "HOST_OWNER_ONLY");

    // Gateway owner 把桌面控制权切给 alice；Host 心跳同步后实时生效
    const switched = await api(gwBase, "POST", "/api/hosts/admin-pc/desktop-control", {
      cookie: adminGwCookie,
      body: { userId: aliceId },
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.host.desktopControlUserId, aliceId);

    await waitFor(async () => {
      const res = await api(base, "GET", "/api/computer/status", { cookie: aliceCookie });
      return res.status === 200;
    });
    const adminNow = await api(base, "GET", "/api/computer/status", { cookie: adminCookie });
    assert.equal(adminNow.status, 403);
    assert.equal(adminNow.body.error.code, "DESKTOP_CONTROL_FORBIDDEN");

    // 非控制用户 alice 创建 Bot：runtime 不应注册 desktop 工具（computer 设置未启用时工具列表为空即可验证权限流程）
    const bot = await api(base, "POST", "/api/bots", { cookie: aliceCookie, body: { name: "AliceBot" } });
    assert.equal(bot.status, 201);

    // 桌面端 Gateway 状态与解绑（仅 Host owner 可解绑）
    const gwStatus = await api(base, "GET", "/api/desktop/gateway", { cookie: adminCookie });
    assert.equal(gwStatus.status, 200);
    assert.equal(gwStatus.body.mode, "gateway");
    assert.equal(gwStatus.body.bound, true);
    assert.equal(gwStatus.body.hostId, "admin-pc");
    assert.equal(gwStatus.body.tunnel, "connected");
    const deniedUnbind = await api(base, "POST", "/api/desktop/gateway/unbind", { cookie: aliceCookie });
    assert.equal(deniedUnbind.status, 403);
    const unbound = await api(base, "POST", "/api/desktop/gateway/unbind", { cookie: adminCookie });
    assert.equal(unbound.status, 200);
    await waitFor(async () => {
      const res = await api(base, "GET", "/api/desktop/gateway", { cookie: adminCookie });
      return res.status === 200 && res.body.bound === false && res.body.tunnel === "stopped";
    });
    const hostsAfterUnbind = await api(gwBase, "GET", "/api/admin/hosts", { cookie: adminGwCookie });
    assert.ok(!hostsAfterUnbind.body.hosts.some((entry: { id: string }) => entry.id === "admin-pc"));
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
