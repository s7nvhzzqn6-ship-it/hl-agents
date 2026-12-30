import { test } from "vitest";
import assert from "node:assert/strict";
import type { ToolView, TurnView } from "@hl/contracts";
import {
  advanceRound,
  executionRoundCount,
  executionRoundLabel,
  executionSummaryText,
  groupExecutionTools,
  LEGACY_STEPS_INITIAL,
  LEGACY_STEPS_PAGE,
  legacyVisibleSteps,
} from "../../packages/client-next/src/core/legacy/execution-groups.ts";

function tool(callId: string, name: string, round?: number, state: ToolView["state"] = "done"): ToolView {
  return {
    callId,
    name,
    state,
    ...(round !== undefined ? { round } : {}),
    summary: name + " args",
  };
}

function turn(partial: Pick<TurnView, "tools"> & Partial<TurnView>): Pick<TurnView, "tools" | "rounds" | "steps"> {
  return { tools: partial.tools, rounds: partial.rounds, steps: partial.steps };
}

test("execution groups: 按 AI 轮次分组并统计轮数与步操作", () => {
  const input = turn({
    rounds: 3,
    steps: 3,
    tools: [
      tool("a", "read", 1),
      tool("b", "bash", 1),
      tool("c", "edit", 2, "error"),
      tool("d", "bash", 3),
    ],
  });
  assert.equal(executionRoundCount(input), 3);
  assert.equal(executionSummaryText(input), "3 轮 · 4 步操作");
  const grouped = groupExecutionTools(input);
  assert.equal(grouped.rounds, 3);
  assert.equal(grouped.steps, 4);
  assert.equal(grouped.errorCount, 1);
  assert.equal(grouped.legacy, false);
  assert.equal(grouped.lastToolRound, 3);
  assert.deepEqual(
    grouped.groups.map((group) => ({ round: group.round, count: group.tools.length, errors: group.errorCount })),
    [
      { round: 1, count: 2, errors: 0 },
      { round: 2, count: 1, errors: 1 },
      { round: 3, count: 1, errors: 0 },
    ],
  );
});

test("execution groups: 同轮多个并行工具合并为一个轮次", () => {
  const grouped = groupExecutionTools(
    turn({
      rounds: 2,
      tools: [tool("a", "read", 1), tool("b", "bash", 1), tool("c", "http_request", 1)],
    }),
  );
  assert.equal(grouped.groups.length, 1);
  assert.equal(grouped.groups[0]?.round, 1);
  assert.equal(grouped.groups[0]?.tools.length, 3);
  assert.equal(grouped.rounds, 2);
  assert.equal(executionSummaryText(turn({ rounds: 2, tools: [tool("a", "read", 1)] })), "2 轮 · 1 步操作");
});

test("execution groups: 旧记录缺少 tool.round 时标记为旧记录分组但不冒充轮次", () => {
  const legacy = turn({ steps: 12, tools: [tool("a", "bash"), tool("b", "read")] });
  assert.equal(executionRoundCount(legacy), 12);
  assert.equal(executionSummaryText(legacy), "12 轮 · 2 步操作");
  const grouped = groupExecutionTools(legacy);
  assert.equal(grouped.legacy, true);
  assert.equal(grouped.groups.length, 1);
  assert.equal(grouped.groups[0]?.round, null);
  assert.equal(grouped.groups[0]?.legacy, true);
  assert.equal(grouped.lastToolRound, 0);
  // UI 对旧记录直接按执行顺序平铺，不再显示“历史步骤”文案
  assert.equal(executionRoundLabel(null), "执行步骤");
  assert.doesNotMatch(executionRoundLabel(null), /历史/);
  assert.equal(executionRoundLabel(3), "第 3 轮");
});

test("execution groups: 旧记录平铺步骤分页展开且不超过总数", () => {
  assert.equal(LEGACY_STEPS_PAGE > 0, true);
  assert.equal(legacyVisibleSteps(LEGACY_STEPS_INITIAL, 201, LEGACY_STEPS_PAGE), 48);
  assert.equal(legacyVisibleSteps(190, 201, LEGACY_STEPS_PAGE), 201);
  assert.equal(legacyVisibleSteps(10, 5, LEGACY_STEPS_PAGE), 5);
  assert.equal(legacyVisibleSteps(10, 0, LEGACY_STEPS_PAGE), 0);
});

test("execution groups: 无工具的回答不显示步数摘要", () => {
  assert.equal(executionSummaryText(turn({ rounds: 1, tools: [] })), undefined);
  assert.equal(executionSummaryText(turn({ rounds: 2, tools: [] })), "2 轮");
  assert.equal(executionSummaryText(turn({ tools: [] })), undefined);
  assert.equal(groupExecutionTools(turn({ rounds: 1, tools: [] })).groups.length, 0);
});

test("execution groups: 每次 step 事件按 index 推进轮次并兼容无 index", () => {
  const first = advanceRound({}, 1);
  assert.deepEqual(first, { steps: 1, rounds: 1 });
  const second = advanceRound(first, 2);
  assert.deepEqual(second, { steps: 2, rounds: 2 });
  assert.deepEqual(advanceRound(second, undefined), { steps: 3, rounds: 3 });
  // index 回退或跳变不应减少已有轮数
  assert.deepEqual(advanceRound(second, 2), { steps: 3, rounds: 2 });
});

test("execution groups: 工具缺少 round 时归到第 1 轮", () => {
  const grouped = groupExecutionTools(
    turn({
      rounds: 2,
      tools: [tool("a", "bash"), tool("b", "read", 2)],
    }),
  );
  assert.equal(grouped.legacy, false);
  assert.deepEqual(
    grouped.groups.map((group) => ({ round: group.round, ids: group.tools.map((item) => item.callId) })),
    [
      { round: 1, ids: ["a"] },
      { round: 2, ids: ["b"] },
    ],
  );
});
