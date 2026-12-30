import { test } from "vitest";
import assert from "node:assert/strict";
import { createPlanTool } from "../../packages/harness/src/tools/plan.ts";
import type { ToolContext } from "@hl/agent-core";
import {
  PLAN_MAX_STEPS,
  PLAN_MAX_STEP_CHARS,
  PLAN_TOOL_NAME,
  finalizePlan,
  normalizePlan,
  summarizePlanArgs,
  summarizeToolArgs,
} from "@hl/contracts";

const ctx = {} as ToolContext;

test("update_plan: 生成清单文本与结构化 meta", async () => {
  const tool = createPlanTool();
  assert.equal(tool.name, PLAN_TOOL_NAME);
  const result = await tool.run(
    {
      steps: [
        { text: "读取文件", status: "done" },
        { text: "统计数据", status: "in_progress" },
        { text: "写报告", status: "pending" },
      ],
    },
    ctx,
  );
  assert.equal(result.ok, true);
  assert.match(result.content, /1\/3/);
  assert.match(result.content, /\[x\] 1\. 读取文件/);
  assert.match(result.content, /\[~\] 2\. 统计数据/);
  assert.match(result.content, /\[ \] 3\. 写报告/);
  const plan = result.meta?.plan as { steps: Array<{ text: string; status: string }> };
  assert.equal(plan.steps.length, 3);
  assert.equal(plan.steps[1].status, "in_progress");
});

test("update_plan: 非法输入返回 INVALID_ARGS", async () => {
  const tool = createPlanTool();
  assert.equal((await tool.run({ steps: [] }, ctx)).error?.code, "INVALID_ARGS");
  assert.equal((await tool.run({ steps: [{ status: "done" }] }, ctx)).error?.code, "INVALID_ARGS");
  assert.equal(
    (await tool.run({ steps: [{ text: "x", status: "bogus" }] }, ctx)).error?.code,
    "INVALID_ARGS",
  );
  assert.equal((await tool.run({}, ctx)).error?.code, "INVALID_ARGS");
});

test("update_plan: 缺省 status 视为 pending", async () => {
  const tool = createPlanTool();
  const result = await tool.run({ steps: [{ text: "只有文本" }] }, ctx);
  assert.equal(result.ok, true);
  const plan = result.meta?.plan as { steps: Array<{ status: string }> };
  assert.equal(plan.steps[0].status, "pending");
});

test("update_plan: 最多只允许一个进行中步骤", async () => {
  const tool = createPlanTool();
  const result = await tool.run(
    {
      steps: [
        { text: "甲", status: "in_progress" },
        { text: "乙", status: "in_progress" },
      ],
    },
    ctx,
  );
  assert.equal(result.error?.code, "INVALID_ARGS");
  assert.match(result.content, /at most one step/);
});

test("normalizePlan: 按工具上限截断、过滤空步骤并归一状态", () => {
  const steps = Array.from({ length: PLAN_MAX_STEPS + 2 }, (_, index) => ({
    text: "步骤" + index,
    status: index === 1 ? "in_progress" : "pending",
  }));
  steps[0]!.text = "x".repeat(PLAN_MAX_STEP_CHARS + 10);
  steps[PLAN_MAX_STEPS - 1]!.text = "   ";
  const plan = normalizePlan({ steps })!;
  assert.equal(plan.steps.length, PLAN_MAX_STEPS - 1);
  assert.equal(plan.steps[0]!.text.length, PLAN_MAX_STEP_CHARS);
  assert.equal(plan.steps[1]!.status, "in_progress");
  assert.equal(normalizePlan({ steps: "bad" }), undefined);
  assert.equal(normalizePlan({ steps: [{}] }), undefined);
  assert.equal(normalizePlan({ steps: [{ text: "甲", status: "weird" }] })!.steps[0]!.status, "pending");
});

test("summarizePlanArgs: 宿主与客户端共用同一摘要规则", () => {
  const args = JSON.stringify({
    steps: [
      { text: "甲", status: "done" },
      { text: "乙", status: "in_progress" },
    ],
  });
  assert.equal(summarizePlanArgs(PLAN_TOOL_NAME, args), "1/2 完成 · 进行中：乙");
  assert.equal(summarizePlanArgs("read", args), undefined);
  assert.equal(summarizePlanArgs(PLAN_TOOL_NAME, "not json"), undefined);
});

test("summarizeToolArgs: bash 保留换行，执行中与完成后共用同一摘要", () => {
  const command = "for i in 1 2 3; do\necho $i\ndone";
  assert.equal(summarizeToolArgs("bash", JSON.stringify({ command })), command);
  assert.equal(
    summarizeToolArgs("browser_open", JSON.stringify({ url: "https://example.com" })),
    "https://example.com",
  );
  assert.equal(summarizeToolArgs("read", JSON.stringify({ path: "/tmp/a.txt" })), "/tmp/a.txt");
  assert.equal(summarizeToolArgs("bash", "not json"), "not json");
  assert.equal(summarizeToolArgs("read", "{}"), "");
});

test("finalizePlan: 轮次结束时把未更新的步骤统一收尾", () => {
  const plan = {
    steps: [
      { text: "甲", status: "done" as const },
      { text: "乙", status: "in_progress" as const },
      { text: "丙", status: "pending" as const },
    ],
  };
  const finished = finalizePlan(plan)!;
  assert.deepEqual(finished.steps.map((step) => step.status), ["done", "done", "done"]);
  assert.equal(finalizePlan({ steps: [{ text: "甲", status: "done" }] }), undefined);
  assert.equal(finalizePlan(undefined), undefined);
});
