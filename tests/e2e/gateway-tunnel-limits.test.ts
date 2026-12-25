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
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("waitFor timeout");
}

test("隧道流式流量限制：每用户配额在传输过程中生效并记录用量", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-user-traffic-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    const gw = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
      trafficLimitBytes: 100 * 1024 * 1024,
      userTrafficLimitBytes: 2048,
    });
    gateway = gw;
    const base = gw.url.replace(/\/$/, "");
    const entry = gw.entryUrl?.replace(/\/$/, "") ?? "";
    const adminLogin = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const adminCookie = cookieOf(adminLogin.res);
    const me = await api(base, "GET", "/api/auth/me", { cookie: adminCookie });
    const adminId = me.body.user.id as string;
    const registered = await api(base, "POST", "/api/hosts", {
      cookie: adminCookie,
      body: { id: "admin-pc", name: "管理员电脑", platform: "win32" },
    });
    assert.equal(registered.status, 201);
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
      gatewayUrl: base,
      gateway: { url: base, hostId: "admin-pc", hostSecret: registered.body.hostSecret as string },
    });
    const entryLogin = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const entryCookie = cookieOf(entryLogin.res);
    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: entryCookie });
      return state.body.online === true;
    });

    const upload = await api(entry, "POST", "/api/bots/main/workspace/import", {
      cookie: entryCookie,
      body: { name: "big.txt", content: Buffer.alloc(4096, 65).toString("base64") },
    });
    assert.equal(upload.status, 429);
    assert.equal(upload.body.error.code, "TRAFFIC_LIMIT_REACHED");

    const traffic = await api(base, "GET", "/api/admin/traffic", { cookie: adminCookie });
    assert.equal(traffic.status, 200);
    assert.equal(traffic.body.traffic.userDailyLimitBytes, 2048);
    assert.ok(traffic.body.traffic.byUser[adminId].totalBytes > 2048);
    assert.equal(traffic.body.traffic.exceeded, false);
    assert.ok(traffic.body.traffic.resetsAt);

    const portal = await api(entry, "GET", "/portal-api/state", { cookie: entryCookie });
    assert.equal(portal.body.trafficLimited, true);
    const blocked = await api(entry, "GET", "/api/bots", { cookie: entryCookie });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "TRAFFIC_LIMIT_REACHED");
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
