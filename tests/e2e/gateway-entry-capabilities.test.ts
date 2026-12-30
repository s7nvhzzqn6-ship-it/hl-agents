import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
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
  return { status: res.status, body, res, text };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("waitFor timeout");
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

test("2026 入口能力：多电脑选择、共享电脑、WebSocket 隧道、流式大请求与 Push 状态", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-cap-"));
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
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const adminGw = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminCookieGw = cookieOf(adminGw.res);
    await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminCookieGw,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    const reg = await api(gwBase, "POST", "/api/hosts", {
      cookie: adminCookieGw,
      body: { id: "admin-pc", name: "管理员的电脑", platform: "win32" },
    });
    hostA = await startHost(path.join(dir, "host-a"), {
      url: gwBase,
      hostId: "admin-pc",
      hostSecret: reg.body.hostSecret,
    });

    // 管理员 / alice 通过入口登录
    const adminEntry = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminCookie = cookieOf(adminEntry.res);
    const aliceEntry = await api(entry, "POST", "/portal-api/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    const aliceCookie = cookieOf(aliceEntry.res);
    assert.equal(aliceEntry.body.online, false);

    // alice 自己的电脑启动并自动绑定 → 成为 her home host
    hostB = await startHost(path.join(dir, "host-b"), { url: gwBase });
    const aliceHostLogin = await api(hostB.url.replace(/\/$/, ""), "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceHostLogin.status, 200);
    const aliceState1 = await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: aliceCookie });
      return state.status === 200 && state.body.online ? state.body : undefined;
    });
    const aliceHostId = aliceState1.selectedHostId as string;
    assert.ok(aliceHostId && aliceHostId !== "admin-pc");

    // 管理员邀请 alice 加入共享电脑 admin-pc；alice 可在 /portal 选择进入哪台电脑
    const invite = await api(gwBase, "POST", "/api/hosts/admin-pc/invites", {
      cookie: adminCookieGw,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const accept = await api(gwBase, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
      cookie: aliceCookie,
    });
    assert.equal(accept.status, 200);
    const multiState = await api(entry, "GET", "/portal-api/state", { cookie: aliceCookie });
    assert.equal(multiState.status, 200);
    assert.ok(multiState.body.hosts.filter((host: { online: boolean }) => host.online).length >= 2);
    assert.equal(multiState.body.selectedHostId, aliceHostId); // 默认仍进入自己的主电脑

    // 切到共享电脑 admin-pc：实际经隧道路由到 Host A
    const select = await api(entry, "POST", "/portal-api/select-host", {
      cookie: aliceCookie,
      body: { hostId: "admin-pc" },
    });
    assert.equal(select.status, 200);
    assert.equal(select.body.selectedHostId, "admin-pc");
    const selectedCookie = cookieOf(select.res);
    const routedAdmin = await api(entry, "GET", "/api/desktop/gateway", {
      cookie: `${aliceCookie}; ${selectedCookie}`,
    });
    assert.equal(routedAdmin.status, 200);
    assert.equal(routedAdmin.body.hostId, "admin-pc");
    // 切回自己的电脑 Host B
    const back = await api(entry, "POST", "/portal-api/select-host", {
      cookie: aliceCookie,
      body: { hostId: aliceHostId },
    });
    const routedOwn = await api(entry, "GET", "/api/desktop/gateway", {
      cookie: `${aliceCookie}; ${cookieOf(back.res)}`,
    });
    assert.equal(routedOwn.body.hostId, aliceHostId);

    // WebSocket 升级经隧道进入 Host（远程桌面 / 终端 / 语音 / 浏览器等均走同一机制）
    const wsUrl = entry.replace(/^http/, "ws") + "/api/computer/live/ws?botId=main";
    const wsOpened = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { cookie: adminCookie } });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("ws open timeout"));
      }, 8000);
      ws.on("open", () => {
        clearTimeout(timer);
        ws.close();
        resolve(true);
      });
      ws.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.equal(wsOpened, true);

    // 流式大请求：>8MB（旧上限）的请求体经隧道传输（9MB 文本 base64 -> ~12MB JSON）
    const largeText = Buffer.alloc(9 * 1024 * 1024, 65).toString("base64");
    const imported = await api(entry, "POST", "/api/bots/main/workspace/import", {
      cookie: adminCookie,
      body: { name: "large-upload.txt", content: largeText },
    });
    assert.equal(imported.status, 200);
    assert.ok(imported.body.path || imported.body.name === "large-upload.txt");

    // Push Hub：Gateway 入口接管 /api/push/*，按用户保存订阅
    const status0 = await api(entry, "GET", "/api/push/status", { cookie: adminCookie });
    assert.equal(status0.status, 200);
    assert.ok(status0.body.publicKey);
    const sub = await api(entry, "POST", "/api/push/subscribe", {
      cookie: adminCookie,
      body: {
        subscription: {
          endpoint: "https://example.com/push/fake-device-1",
          keys: { p256dh: "BOr1234567890abcdef", auth: "abcdef123456" },
        },
      },
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.body.subscriptionCount, 1);
    const status1 = await api(entry, "GET", "/api/push/status", { cookie: aliceCookie });
    assert.equal(status1.status, 200);
    assert.equal(status1.body.subscriptionCount, 0);
    const unsub = await api(entry, "POST", "/api/push/unsubscribe", {
      cookie: adminCookie,
      body: { endpoint: "https://example.com/push/fake-device-1" },
    });
    assert.equal(unsub.status, 200);
    assert.equal(unsub.body.subscriptionCount, 0);
  } finally {
    await hostB?.close().catch(() => undefined);
    await hostA?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
