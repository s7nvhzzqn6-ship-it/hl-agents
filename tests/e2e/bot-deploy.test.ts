import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";

async function start(dir: string, deployer: NodeDeployer) {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    nodeDeployer: deployer,
  });
}

test("SSH 部署 API：deploy 下发 → deployment 状态反映归属", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-deploy-api-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const calls: Array<{ botId: string; connectionId: string; instanceId: string; credential: string }> = [];
    const fakeDeployer = {
      deploy: async (t: { botId: string; connectionId: string; instanceId: string; credential: string }) => {
        calls.push(t);
        return { ok: true, botId: t.botId, instanceId: t.instanceId, remoteHome: "/home/root/.hl/node", started: true };
      },
    } as unknown as NodeDeployer;
    server = await start(dir, fakeDeployer);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.equal(login.status, 200);
    // 建 bot
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    // deploy（需 owner 权限）
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-remote" }),
    });
    assert.equal(dep.status, 200);
    const depResult = await dep.json() as { ok: boolean; started: boolean };
    assert.equal(depResult.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].botId, bot.id);
    assert.equal(calls[0].connectionId, "conn-1");
    assert.ok(calls[0].credential);
    // deployment 状态反映归属
    const status = await fetch(base + "/api/bots/" + bot.id + "/deployment", { headers: { cookie } });
    assert.equal(status.status, 200);
    const view = await status.json() as { deployment: { ownerNodeId?: string; connectionId?: string }; nodeOnline: boolean };
    assert.equal(view.deployment.ownerNodeId, "node-remote");
    assert.equal(view.deployment.connectionId, "conn-1");
    assert.equal(view.nodeOnline, false);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
