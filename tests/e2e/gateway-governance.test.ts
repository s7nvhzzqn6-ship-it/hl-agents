import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HttpError } from "@hl/contracts";
import { LoginRateLimiter, startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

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
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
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

test("安全治理：改密、CSRF、登录限流、备份与 DM 保留上限", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-governance-"));
  let gateway: RunningGateway | undefined;
  const prevMax = process.env.HL_GATEWAY_DM_MAX_MESSAGES;
  process.env.HL_GATEWAY_DM_MAX_MESSAGES = "3";
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const adminLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);
    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const aliceId = created.body.user.id as string;
    const aliceLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = cookieOf(aliceLogin.res);

    // 自助改密：旧密码错误拒绝、弱密码拒绝、成功后旧会话失效且新密码可登录
    const wrongOld = await api(gwBase, "POST", "/api/auth/change-password", {
      cookie: aliceCookie,
      body: { oldPassword: "wrong", newPassword: "alice-new-pass" },
    });
    assert.equal(wrongOld.status, 401);
    const weak = await api(gwBase, "POST", "/api/auth/change-password", {
      cookie: aliceCookie,
      body: { oldPassword: "alice-pass", newPassword: "123" },
    });
    assert.equal(weak.status, 422);
    const changed = await api(gwBase, "POST", "/api/auth/change-password", {
      cookie: aliceCookie,
      body: { oldPassword: "alice-pass", newPassword: "alice-new-pass" },
    });
    assert.equal(changed.status, 200);
    assert.match(changed.res.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal((await api(gwBase, "GET", "/api/auth/me", { cookie: aliceCookie })).status, 401);
    assert.equal(
      (await api(gwBase, "POST", "/api/auth/login", { body: { username: "alice", password: "alice-pass" } })).status,
      401,
    );
    const aliceRelogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-new-pass" },
    });
    assert.equal(aliceRelogin.status, 200);
    const aliceNewCookie = cookieOf(aliceRelogin.res);

    // CSRF：跨站 Origin 拒绝，同源 Origin 放行
    const crossOrigin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "alice", password: "alice-new-pass" },
      headers: { origin: "https://evil.example" },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.body.error.code, "CSRF_REJECTED");
    const sameOrigin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "alice", password: "alice-new-pass" },
      headers: { origin: entry },
    });
    assert.equal(sameOrigin.status, 200);

    // 登录失败限流器（纯内存窗口）
    const limiter = new LoginRateLimiter(3, 60_000);
    limiter.check("1.2.3.4");
    limiter.fail("1.2.3.4");
    limiter.fail("1.2.3.4");
    limiter.fail("1.2.3.4");
    assert.throws(() => limiter.check("1.2.3.4"), (error: unknown) => error instanceof HttpError && error.status === 429);

    // 备份：手动触发 + 列表可见
    const backup = await api(gwBase, "POST", "/api/admin/backup", { cookie: adminCookie });
    assert.equal(backup.status, 201);
    assert.ok(backup.body.backup.files.includes("users.json"));
    const backups = await api(gwBase, "GET", "/api/admin/backups", { cookie: adminCookie });
    assert.equal(backups.status, 200);
    assert.ok(backups.body.backups.length >= 1);
    assert.equal((await api(gwBase, "GET", "/api/admin/backups", { cookie: aliceNewCookie })).status, 403);

    // DM 消息保留上限：设置 3 条后发送 5 条，只保留最近 3 条
    const request = await api(gwBase, "POST", "/api/friends/requests", {
      cookie: aliceNewCookie,
      body: { handle: "admin" },
    });
    assert.equal(request.status, 201);
    await api(gwBase, "POST", `/api/friends/requests/${request.body.request.id}/accept`, { cookie: adminCookie });
    const conversation = await api(gwBase, "POST", "/api/dm/conversations", {
      cookie: adminCookie,
      body: { userId: aliceId },
    });
    assert.equal(conversation.status, 200);
    const conversationId = conversation.body.conversation.id as string;
    for (let i = 1; i <= 5; i++) {
      const sent = await api(gwBase, "POST", `/api/dm/conversations/${conversationId}/messages`, {
        cookie: adminCookie,
        body: { content: "消息 " + i, clientMessageId: "m" + i },
      });
      assert.equal(sent.status, 201);
    }
    const listed = await api(gwBase, "GET", `/api/dm/conversations/${conversationId}/messages?limit=50`, {
      cookie: aliceNewCookie,
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.messages.length, 3);
    assert.deepEqual(
      listed.body.messages.map((message: { content: string }) => message.content),
      ["消息 3", "消息 4", "消息 5"],
    );
  } finally {
    if (prevMax === undefined) delete process.env.HL_GATEWAY_DM_MAX_MESSAGES;
    else process.env.HL_GATEWAY_DM_MAX_MESSAGES = prevMax;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("流量治理：每日中转流量统计与超限提示/拦截", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-traffic-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
      trafficLimitBytes: 2048,
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const adminGw = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminGwCookie = cookieOf(adminGw.res);
    const registered = await api(gwBase, "POST", "/api/hosts", {
      cookie: adminGwCookie,
      body: { id: "admin-pc", name: "管理电脑", platform: "win32" },
    });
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
      gateway: { url: gwBase, hostId: "admin-pc", hostSecret: registered.body.hostSecret },
    });
    const adminEntry = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminEntry.status, 200);
    const adminCookie = cookieOf(adminEntry.res);
    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: adminCookie });
      return state.status === 200 && state.body.online === true;
    });

    // 流式传输超过 2KB 上限：本次请求在传输过程中立即中止并返回 429，同时计入已中转流量
    const first = await api(entry, "POST", "/api/bots/main/workspace/import", {
      cookie: adminCookie,
      body: { name: "traffic.txt", content: Buffer.alloc(4096, 66).toString("base64") },
    });
    assert.equal(first.status, 429);
    assert.equal(first.body.error.code, "TRAFFIC_LIMIT_REACHED");
    const traffic = await api(gwBase, "GET", "/api/admin/traffic", { cookie: adminGwCookie });
    assert.equal(traffic.status, 200);
    assert.equal(traffic.body.traffic.exceeded, true);
    assert.ok(traffic.body.traffic.inboundBytes > 2048);

    // 超限后 API 429 TRAFFIC_LIMIT_REACHED；页面返回入口页（前端展示流量上限提示）
    const blocked = await api(entry, "GET", "/api/bots", { cookie: adminCookie });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "TRAFFIC_LIMIT_REACHED");
    const page = await fetch(entry + "/", { headers: { cookie: adminCookie } });
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes("需要电脑登录才能连接"));
    const state = await api(entry, "GET", "/portal-api/state", { cookie: adminCookie });
    assert.equal(state.body.trafficLimited, true);
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
