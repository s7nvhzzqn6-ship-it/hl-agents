import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventRing, type FsmDefinition } from "@hl/orchestration";

test("orchestration: 事件环有界且按顺序回放", () => {
  const ring = createEventRing<{ n: number }>(3);
  ring.append({ seq: 1, event: { n: 1 }, ts: 1 });
  ring.append({ seq: 2, event: { n: 2 }, ts: 2 });
  ring.append({ seq: 3, event: { n: 3 }, ts: 3 });
  ring.append({ seq: 4, event: { n: 4 }, ts: 4 });
  assert.equal(ring.lastSeq, 4);
  assert.deepEqual(ring.since(2).map(e => e.event.n), [3, 4]);
  assert.ok(ring.since(4).length === 0);
});

test("orchestration: 状态机转移契约可表达挂起与恢复", () => {
  // 验证 FSM 定义结构可被构造（接口契约测试）
  const def: FsmDefinition<string> = {
    id: "workflow",
    initial: "running",
    transition: ({ state, event }) => {
      if (state === "running" && event.type === "APPROVAL_REQUESTED") return { state: "waiting_approval", actions: ["persist"] };
      if (state === "waiting_approval" && event.type === "APPROVAL_RESOLVED") return { state: "running" };
      return null;
    },
    isTerminal: (s) => s === "succeeded",
  };
  assert.equal(def.transition({ state: "running", event: { type: "APPROVAL_REQUESTED" }, emit: () => {} })!.state, "waiting_approval");
  assert.equal(def.transition({ state: "waiting_approval", event: { type: "APPROVAL_RESOLVED" }, emit: () => {} })!.state, "running");
  assert.equal(def.transition({ state: "running", event: { type: "UNKNOWN" }, emit: () => {} }), null);
});