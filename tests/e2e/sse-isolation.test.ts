import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createGatewayUser, gatewayLogin, inviteGatewayUserToHost, startTestGateway, type TestGateway } from "../fixtures/gateway-auth.ts";

async function start(dir: string, gatewayUrl: string): Promise<RunningWebServer> {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    gatewayUrl,
  });
}

test("SSE 隔离：viewer 访问 owner 的 bot 事件端点返回 403", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-sse-iso-"));
  let gateway: TestGateway | undefined;
  let server: RunningWebServer | undefined;
  try {
    gateway = await startTestGateway(dir);
    const gwBase = gateway.gwBase;
    const adminGatewayCookie = await gatewayLogin(gwBase, "root", "rootpass");
    await createGatewayUser(gwBase, adminGatewayCookie, "viewer1", "viewer1-pass", "viewer");
    server = await start(dir, gwBase);
    const base = server.url.replace(/\/$/, "");
    const login = async (u: string, p: string) => {
      const r = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: u, password: p }),
      });
      assert.equal(r.status, 200);
      return r.headers.get("set-cookie")?.split(";")[0] ?? "";
    };
    const owner = await login("root", "rootpass");
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie: owner, "content-type": "application/json" },
      body: JSON.stringify({ name: "SecretBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    const viewerGatewayCookie = await gatewayLogin(gwBase, "viewer1", "viewer1-pass");
    await inviteGatewayUserToHost(gwBase, adminGatewayCookie, viewerGatewayCookie, { role: "viewer" });
    const viewer = await login("viewer1", "viewer1-pass");
    const sse = await fetch(base + "/api/bots/" + bot.id + "/events", {
      headers: { cookie: viewer, Accept: "text/event-stream" },
    });
    assert.equal(sse.status, 403);
    const ctrl = new AbortController();
    const ownerSse = await fetch(base + "/api/bots/" + bot.id + "/events", {
      headers: { cookie: owner, Accept: "text/event-stream" }, signal: ctrl.signal,
    });
    assert.equal(ownerSse.status, 200);
    ctrl.abort();
  } finally {
    await server?.close();
    await gateway?.gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
