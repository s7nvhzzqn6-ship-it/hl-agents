import { test } from "vitest";
import assert from "node:assert/strict";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";
import { createTestHost } from "../fixtures/test-host.ts";

test("远端调度：节点不可达时消息落盘为失败 turn，不再走旧队列", async () => {
  const fakeDeployer = { deploy: async (t: { botId: string; instanceId: string }) => ({ ok: true, botId: t.botId, instanceId: t.instanceId, remoteHome: "/x", endpoint: "http://127.0.0.1:18789", started: true }) } as unknown as NodeDeployer;
  const host = await createTestHost({
    provider: new FakeProvider([]),
    extraServerOptions: { nodeDeployer: fakeDeployer },
  });
  const base = host.baseUrl;
  const cookie = host.cookie;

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
});
