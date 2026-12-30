import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...options.headers,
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

test("Gateway 传输总开关：页面 API 同时控制 Transport v2 + P2P、即时生效并跨重启持久化", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-transport-switch-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    let base = gateway.url.replace(/\/$/, "");
    const login = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const cookie = cookieOf(login.res);

    let ready = await api(base, "GET", "/api/ready");
    assert.deepEqual(ready.body.checks.transport, { v2: false });
    assert.equal(ready.body.checks.p2p, false);
    const beforeIce = await api(base, "GET", "/api/transport/p2p/ice", { cookie });
    assert.equal(beforeIce.status, 409);
    assert.equal(beforeIce.body.error.code, "P2P_DISABLED");

    const state = await api(base, "GET", "/api/admin/transport", { cookie });
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.transport, { enabled: false, v2: false, p2p: false });

    const enabled = await api(base, "PUT", "/api/admin/transport", {
      cookie,
      headers: { origin: base },
      body: { enabled: true },
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.deepEqual(enabled.body.transport, { enabled: true, v2: true, p2p: true });

    ready = await api(base, "GET", "/api/ready");
    assert.deepEqual(ready.body.checks.transport, { v2: true });
    assert.equal(ready.body.checks.p2p, true);
    const afterIce = await api(base, "GET", "/api/transport/p2p/ice", { cookie });
    assert.equal(afterIce.status, 200);
    assert.ok(Array.isArray(afterIce.body.iceServers));
    const metrics = await api(base, "GET", "/api/admin/metrics", { cookie });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.body.transport.v2, true);
    assert.equal(metrics.body.transport.p2p.enabled, true);
    assert.equal(typeof metrics.body.transport.p2p.signaling.created, "number");

    const audit = await api(base, "GET", "/api/admin/audit?action=admin.transport_update", { cookie });
    assert.equal(audit.status, 200);
    assert.equal(audit.body.entries.length, 1);
    assert.deepEqual(audit.body.entries[0].detail, { enabled: true, previous: false });

    const settingsFile = path.join(dataDir, "gateway-transport-settings.json");
    const saved = JSON.parse(await readFile(settingsFile, "utf8"));
    assert.equal(saved.enabled, true);

    // 重启后无需环境变量，页面总开关持久化生效
    await gateway.close();
    gateway = undefined;
    gateway = await startGateway({ dataDir, port: 0 });
    base = gateway.url.replace(/\/$/, "");
    ready = await api(base, "GET", "/api/ready");
    assert.deepEqual(ready.body.checks.transport, { v2: true });
    assert.equal(ready.body.checks.p2p, true);

    const login2 = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(login2.status, 200, JSON.stringify(login2.body));
    const cookie2 = cookieOf(login2.res);
    const persisted = await api(base, "GET", "/api/admin/transport", { cookie: cookie2 });
    assert.deepEqual(persisted.body.transport, { enabled: true, v2: true, p2p: true });

    const disabled = await api(base, "PUT", "/api/admin/transport", {
      cookie: cookie2,
      headers: { origin: base },
      body: { enabled: false },
    });
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.deepEqual(disabled.body.transport, { enabled: false, v2: false, p2p: false });
    ready = await api(base, "GET", "/api/ready");
    assert.deepEqual(ready.body.checks.transport, { v2: false });
    assert.equal(ready.body.checks.p2p, false);
    const disabledIce = await api(base, "GET", "/api/transport/p2p/ice", { cookie: cookie2 });
    assert.equal(disabledIce.status, 409);
    assert.equal(disabledIce.body.error.code, "P2P_DISABLED");
    const metrics2 = await api(base, "GET", "/api/admin/metrics", { cookie: cookie2 });
    assert.equal(metrics2.body.transport.v2, false);
    assert.equal(metrics2.body.transport.p2p.enabled, false);
    assert.equal(metrics2.body.transport.p2p.signaling, null);
    assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).enabled, false);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
