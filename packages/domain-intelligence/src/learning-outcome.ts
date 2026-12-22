import type { TurnTrace } from "./learning.ts";

/**
 * 任务结果的统一口径（用于技能/规则/偏好/召回效果结算）：
 * - 回合未正常完成（失败/中止/中断）→ 失败；
 * - 用户明确纠正或改写后重跑 → 失败（即使模型自己认为完成）；
 * - 步骤/工具预算触顶、子代理失败 → 失败；
 * - 工具中途报错但任务最终完成且用户未纠正 → 成功，避免把探索过程中的正常报错误判为失败。
 * 测试用例里“发现缺陷导致 FAIL”属于有效产出，不在这里按 PASS/FAIL 计任务失败。
 */
export function hasUserCorrection(trace: Pick<TurnTrace, "corrections" | "correctionInstructions">): boolean {
  return (trace.corrections?.length ?? 0) > 0 || (trace.correctionInstructions?.length ?? 0) > 0;
}

export function taskOutcomeOf(
  trace: Pick<TurnTrace, "status" | "corrections" | "correctionInstructions" | "signals">,
): "success" | "failure" {
  if (trace.status !== "done") return "failure";
  if (hasUserCorrection(trace)) return "failure";
  if (
    trace.signals.includes("budget_steps") ||
    trace.signals.includes("budget_tools") ||
    trace.signals.includes("subagent_failure")
  ) {
    return "failure";
  }
  return "success";
}

/** 粗粒度效率摘要：用于学习视图/复盘判断某轮是否过慢或步骤过多，不是评分本身。 */
export function efficiencyOf(trace: Pick<TurnTrace, "durationMs" | "steps" | "toolCalls">): {
  durationMs: number;
  steps: number;
  toolCalls: number;
} {
  return {
    durationMs: Math.max(0, trace.durationMs || 0),
    steps: Math.max(0, trace.steps || 0),
    toolCalls: Math.max(0, trace.toolCalls || 0),
  };
}
