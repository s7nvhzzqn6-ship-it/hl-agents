import test from "node:test";
import assert from "node:assert/strict";
import {
  contextKeepInstruction,
  contextNeedQuery,
  contextPlanSections,
  shouldHonorCompact,
  COMPACT_COOLDOWN_TURNS,
  COMPACT_SOFT_RATIO,
  type ContextPlan,
} from "@hl/host";
import { contextTools } from "../../packages/host/src/manager/tools/context-tools.ts";

test("context plan sections carry focus and needs, skip empty ones", () => {
  const plan: ContextPlan = {
    focus: "查 OA 待办并汇总",
    need: ["fact:user.name", "history:上周报表"],
    keep: ["报表列名约定"],
    compact: true,
  };
  const sections = contextPlanSections(plan);
  assert.equal(sections.length, 2);
  assert.match(sections[0]!, /model-managed/);
  assert.match(sections[0]!, /查 OA 待办并汇总/);
  assert.match(sections[1]!, /fact:user\.name/);
  assert.match(sections[1]!, /history:上周报表/);

  assert.deepEqual(
    contextPlanSections({ focus: "", need: [], keep: [], compact: false }),
    [],
  );
});

test("context keep instruction is empty when nothing to keep", () => {
  assert.equal(contextKeepInstruction([]), "");
  const text = contextKeepInstruction(["OA 地址", "列名约定"]);
  assert.match(text, /preserve these points verbatim/);
  assert.match(text, /- OA 地址/);
  assert.match(text, /- 列名约定/);
});

test("compact suggestion passes the cooldown and soft-ratio guard", () => {
  const plan: ContextPlan = {
    focus: "",
    need: [],
    keep: [],
    compact: true,
  };
  // 未压缩过：turn 达到冷却轮数且占比够，honor
  assert.equal(
    shouldHonorCompact(plan, {
      turn: COMPACT_COOLDOWN_TURNS,
      lastCompactTurn: undefined,
      ratio: COMPACT_SOFT_RATIO,
    }),
    true,
  );
  // 距上次压缩太近：拒绝
  assert.equal(
    shouldHonorCompact(plan, {
      turn: 2,
      lastCompactTurn: 1,
      ratio: 0.9,
    }),
    false,
  );
  // 上下文太短：拒绝
  assert.equal(
    shouldHonorCompact(plan, {
      turn: 10,
      lastCompactTurn: 1,
      ratio: COMPACT_SOFT_RATIO - 0.01,
    }),
    false,
  );
  // 冷却已过且占比够：honor
  assert.equal(
    shouldHonorCompact(plan, {
      turn: 1 + COMPACT_COOLDOWN_TURNS,
      lastCompactTurn: 1,
      ratio: 0.8,
    }),
    true,
  );
  // 模型没建议压缩：一律拒绝
  assert.equal(
    shouldHonorCompact({ ...plan, compact: false }, { turn: 10, ratio: 0.9 }),
    false,
  );
});

test("context need becomes a retrieval query", () => {
  const plan: ContextPlan = {
    focus: "",
    need: ["上周报表", "vault:oa"],
    keep: [],
    compact: false,
  };
  assert.equal(contextNeedQuery(plan), "上周报表 vault:oa");
  assert.equal(
    contextNeedQuery({ focus: "", need: [], keep: [], compact: false }),
    "",
  );
});

test("context_manage tool writes a bounded plan into state and rejects empty input", async () => {
  const state: { contextPlan?: ContextPlan } = {};
  const states = new Map<string, typeof state>([["bot-1", state]]);
  const tool = contextTools.buildContextTool.call({ states: states as never }, "bot-1");

  const written = await tool.run(
    {
      focus: "  焦点  ",
      need: [" a ", "", "b", "c", "d", "e", "f", "g", "h", "i"],
      keep: ["要点"],
      compact: true,
    },
    {} as never,
  );
  assert.equal(written.ok, true);

  const plan = state.contextPlan!;
  assert.equal(plan.focus, "焦点");
  assert.equal(plan.compact, true);
  assert.deepEqual(plan.keep, ["要点"]);
  // need 被裁到 8 条并去空
  assert.equal(plan.need.length, 8);
  assert.equal(plan.need[0], "a");

  const empty = await tool.run({}, {} as never);
  assert.equal(empty.ok, false);
  assert.equal(empty.error?.code, "EMPTY_PLAN");
});
