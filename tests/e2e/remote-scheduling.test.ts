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

test("远端调度闭环：部署 → 上线 → 发消息路由到节点 → 回投事件折叠", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-sched-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const fakeDeployer = { deploy: async (t: { botId: string; instanceId: string }) => ({ ok: true, botId: t.botId, instanceId: t.instanceId, remoteHome: "/x", started: true }) } as unknown as NodeDeployer;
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
    const bot = await cr.json() as { id: string };
    // 部署到节点（注入 fake deployer，写入 deployment）
    await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-1" }),
    });
    // 签发节点凭证 + hello 上线
    const tok = await fetch(base + "/api/nodes/node-1/token", { method: "POST", headers: { cookie } });
    const { token } = await tok.json() as { token: string };
    const hello = await fetch(base + "/api/nodes/hello", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-1", role: "bot-node", capabilities: { version: 1, capabilities: [] }, credential: token }),
    });
    assert.equal(hello.status, 200);
    // 发消息 → 应路由到节点（remote:true）
    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "hello remote", clientTurnId: "ct-1" }),
    });
    assert.equal(turn.status, 202);
    const turnResult = await turn.json() as { remote?: boolean; nodeId?: string; turnId: string };
    assert.equal(turnResult.remote, true);
    assert.equal(turnResult.nodeId, "node-1");
    // 节点 poll 拿到 startTurn 任务
    const poll = await fetch(base + "/api/nodes/node-1/poll", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: token, after: 0 }),
    });
    const pollData = await poll.json() as { tasks: Array<{ type: string; botId: string }> };
    assert.ok(pollData.tasks.some((t) => t.type === "startTurn" && t.botId === bot.id));
    // 回投 events → applied 计数
    const result = await fetch(base + "/api/nodes/node-1/result", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: token, result: { taskId: turnResult.turnId, botId: bot.id, ok: true, events: [{ type: "message", ts: 1 }] } }),
    });
    assert.equal(result.status, 200);
    const resData = await result.json() as { applied: number };
    assert.equal(resData.applied, 1);
    // 重复回投同一事件 → applied=0（去重）
    const again = await fetch(base + "/api/nodes/node-1/result", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: token, result: { taskId: turnResult.turnId, botId: bot.id, ok: true, events: [{ type: "message", ts: 1 }] } }),
    });
    const againData = await again.json() as { applied: number };
    assert.equal(againData.applied, 0);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
