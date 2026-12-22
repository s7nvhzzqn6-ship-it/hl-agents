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

test("远端调度：节点不可达时消息落盘为失败 turn，不再走旧队列", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-sched-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const fakeDeployer = { deploy: async (t: { botId: string; instanceId: string }) => ({ ok: true, botId: t.botId, instanceId: t.instanceId, remoteHome: "/x", endpoint: "http://127.0.0.1:18789", started: true }) } as unknown as NodeDeployer;
    server = await start(dir, fakeDeployer);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.equal(login.status, 200);

    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteBot" }),
    });
    const bot = await cr.json() as { id: string };
    await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-1" }),
    });

    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "hello remote", clientTurnId: "ct-1" }),
    });
    assert.equal(turn.status, 202);
    const result = await turn.json() as { remote?: boolean; failed?: boolean; nodeId?: string };
    assert.equal(result.remote, true);
    assert.equal(result.failed, true);
    assert.equal(result.nodeId, "node-1");

    // 失败 turn 已写入会话，用户消息不会丢失。
    const conversation = await fetch(base + "/api/bots/" + bot.id + "/conversation", { headers: { cookie } });
    const view = await conversation.json() as { turns: Array<{ status: string; errorCode?: string; user?: { content?: string } }> };
    const failed = view.turns.find((t) => t.errorCode === "NODE_OFFLINE");
    assert.ok(failed);
    assert.equal(failed.status, "failed");
    assert.equal(failed.user?.content, "hello remote");
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
