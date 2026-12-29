import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { loadGatewayConfig, type GatewayConfig } from "../../packages/gateway/src/kernel/index.ts";

async function getJson(url: string) {
  const res = await fetch(url);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res };
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close();
        reject(new Error("probe address unavailable"));
        return;
      }
      const { port } = address;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

test("Gateway /api/ready returns readiness checks and flips after close", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-ready-"));
  let gw: RunningGateway | undefined;
  try {
    gw = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      version: "1.2.3",
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gw.url.replace(/\/$/, "");

    const health = await getJson(base + "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, {
      ok: true,
      version: "1.2.3",
      service: "hl-gateway",
      needsBootstrap: false,
    });

    const ready = await getJson(base + "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.res.headers.get("x-request-id")?.length, 12);
    assert.equal(ready.body.ok, true);
    assert.equal(ready.body.version, "1.2.3");
    assert.equal(typeof ready.body.uptimeMs, "number");
    assert.ok(ready.body.uptimeMs >= 0);
    assert.equal(ready.body.checks.storage, "ok");
    assert.deepEqual(ready.body.checks.transport, { v2: false });
    assert.equal(ready.body.checks.p2p, false);
    assert.equal(gw.isReady?.(), true);

    const closing = gw;
    await gw.close();
    gw = undefined;
    assert.equal(closing.isReady?.(), false);
  } finally {
    await gw?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gateway server accepts kernel config as option defaults", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-ready-config-"));
  let gw: RunningGateway | undefined;
  try {
    const port = await freePort();
    const baseConfig = loadGatewayConfig(
      {},
      {
        version: "2.3.4",
        dataDir: path.join(dir, "gateway"),
        transportV2: true,
        p2pEnabled: true,
      },
    );
    const config: GatewayConfig = {
      ...baseConfig,
      server: {
        ...baseConfig.server,
        host: "localhost",
        port,
        entry: { ...baseConfig.server.entry },
      },
    };
    const logs: Array<Record<string, unknown>> = [];
    gw = await startGateway({ config, logger: (event) => logs.push(event) });

    assert.equal(gw.port, port);
    assert.equal(gw.url, `http://localhost:${port}`);
    assert.equal(gw.version, "2.3.4");
    assert.equal(gw.config, config);
    assert.equal(gw.transportV2, true);
    assert.equal(gw.p2pEnabled, true);
    assert.equal(gw.isReady?.(), true);
    assert.equal((await stat(path.join(dir, "gateway"))).isDirectory(), true);

    const health = await getJson(gw.url + "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.version, "2.3.4");

    const ready = await getJson(gw.url + "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.ok, true);
    assert.equal(ready.body.version, "2.3.4");
    assert.equal(ready.body.checks.storage, "ok");
    assert.deepEqual(ready.body.checks.transport, { v2: true });
    assert.equal(ready.body.checks.p2p, true);
    const requestId = ready.res.headers.get("x-request-id");
    assert.ok(requestId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(
      logs.some(
        (event) =>
          event.event === "gateway.access" &&
          event.scope === "main" &&
          event.requestId === requestId &&
          event.path === "/api/ready" &&
          event.status === 200,
      ),
    );
  } finally {
    await gw?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("hl-gateway.mjs fails fast with a clear message on invalid config", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "./scripts/workspace-ts-loader.mjs", "packages/gateway/bin/hl-gateway.mjs"],
      {
        cwd: root,
        env: { ...process.env, HL_GATEWAY_PORT: "not-a-port" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("hl-gateway.mjs did not exit after invalid config"));
    }, 15_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /HL Gateway configuration error/);
  assert.match(result.stderr, /HL_GATEWAY_PORT/);
  assert.doesNotMatch(result.stdout, /HL Gateway listening/);
});
