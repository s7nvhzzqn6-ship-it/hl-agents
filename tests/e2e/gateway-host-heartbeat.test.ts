import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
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
  return { status: res.status, body, res };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("waitFor timeout");
}

test("Host 心跳超时：隧道仍残留但心跳停止时，控制台与 2026 入口都判定离线", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-heartbeat-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    const gw = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
      hostHeartbeatTimeoutMs: 2000,
      hostHeartbeatSweepMs: 100,
    });
    gateway = gw;
    const base = gw.url.replace(/\/$/, "");
    const entry = gw.entryUrl?.replace(/\/$/, "") ?? "";
    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminGwCookie = cookieOf(adminLogin.res);
    const registered = await api(base, "POST", "/api/hosts", {
      cookie: adminGwCookie,
      body: { id: "admin-pc", name: "管理员电脑", platform: "darwin" },
    });
    assert.equal(registered.status, 201);
    const hostId = registered.body.host.id as string;
    const hostSecret = registered.body.hostSecret as string;

    host = await startWebServer({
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
      gateway: { url: base, hostId, hostSecret, heartbeatMs: 2000 },
    });
    const entryLogin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const entryCookie = cookieOf(entryLogin.res);

    await waitFor(async () => {
      const [adminHosts, portal] = await Promise.all([
        api(base, "GET", "/api/admin/hosts", { cookie: adminGwCookie }),
        api(entry, "GET", "/portal-api/state", { cookie: entryCookie }),
      ]);
      return adminHosts.body.hosts.find((item: any) => item.id === hostId)?.status === "online" && portal.body.online === true;
    });

    // 只停掉心跳/事件流，模拟 Host 休眠或断网但旧隧道尚未立刻关闭
    host.gatewayLink?.stop();
    assert.equal(gw.tunnel.has(hostId), true);

    await waitFor(async () => {
      const [adminHosts, portal] = await Promise.all([
        api(base, "GET", "/api/admin/hosts", { cookie: adminGwCookie }),
        api(entry, "GET", "/portal-api/state", { cookie: entryCookie }),
      ]);
      const row = adminHosts.body.hosts.find((item: any) => item.id === hostId);
      return row?.status === "offline" && portal.body.online === false && !gw.tunnel.has(hostId);
    });

    // 隧道已被清掉后，单次 HTTP 心跳也不能让控制台误显示在线
    const heartbeat = await fetch(base + "/api/host/heartbeat", {
      method: "POST",
      headers: { "x-host-id": hostId, "x-host-secret": hostSecret, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(heartbeat.status, 200);
    const adminHostsAfter = await api(base, "GET", "/api/admin/hosts", { cookie: adminGwCookie });
    assert.equal(adminHostsAfter.body.hosts.find((item: any) => item.id === hostId)?.status, "offline");
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
