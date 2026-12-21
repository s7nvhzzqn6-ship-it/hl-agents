import assert from "node:assert/strict";
import { test } from "node:test";
import type { NodeHello, NodeTask, NodeResult, Transport } from "@hl/fabric";

test("fabric: 节点握手与任务消息可序列化", () => {
  const hello: NodeHello = {
    instanceId: "i-1",
    role: "bot-node",
    capabilities: { version: 1, capabilities: [{ id: "computer", kind: "computer", names: ["computer_use"] }] },
    credential: "secret-node-token",
  };
  const task: NodeTask = { taskId: "t-1", botId: "main", type: "startTurn", payload: { text: "hi" } };
  const result: NodeResult = { taskId: "t-1", botId: "main", ok: true, events: [] };
  assert.equal(JSON.parse(JSON.stringify(hello)).role, "bot-node");
  assert.equal(JSON.parse(JSON.stringify(task)).type, "startTurn");
  assert.equal(JSON.parse(JSON.stringify(result)).ok, true);
});

test("fabric: Transport 契约可被实现", () => {
  let aborted = false;
  const transport: Transport<{ id: string }> = {
    async poll() { return { messages: [{ id: "m1" }], nextCursor: "c2" }; },
    async send() {},
    backoff: { minMs: 2000, maxMs: 30000 },
    abort() { aborted = true; },
  };
  assert.equal(transport.backoff?.minMs, 2000);
  transport.abort();
  assert.equal(aborted, true);
});