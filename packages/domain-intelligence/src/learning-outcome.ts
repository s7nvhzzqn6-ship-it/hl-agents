import type { TurnTrace } from "./learning.ts";

export interface LearningVerification {
  source: "mdrun" | "test-command";
  /** 是否观察到执行结果（mdrun 判别到 PASS/FAIL/ABORT 或报告产物；test-command 是测试命令工具调用） */
  executed: boolean;
  /** test-command 的退出结果（bash 工具 done=true 即 exit 0）；mdrun 不靠它判定 */
  ok?: boolean;
  passedSteps?: number;
  failedSteps?: number;
  abortedSteps?: number;
  reportDone?: boolean;
  reportPath?: string;
}

interface VerificationToolLike {
  name: string;
  state: string;
  summary?: string;
  preview?: string;
}

const TEST_COMMAND =
  /(?:^|[\s;&|])(?:pnpm|npm|yarn|bun)\b[^\n;&|]{0,120}\btest\b|\bpytest\b|\bvitest\b|\bjest\b|\bgo\s+test\b|\bcargo\s+test\b|\bnode\s+--test\b|\bplaywright\s+test\b/i;
const MDRUN_LINE = /\[mdrun\]\s+(PASS|FAIL|ABORT)\b/g;
const MDRUN_REPORT = /\[report\]\s+done:\s*([^\r\n]+)/;

/**
 * 从工具调用摘要/预览里提取客观验证结果：
 * - mdrun 运行记录：统计 PASS/FAIL/ABORT 行、是否生成 result 报告；
 * - 常见测试命令：结合 bash 工具状态（done=exit 0，error=非 0）给出客观执行结果。
 * 只做事实提取，不把 mdrun 的 FAIL 当任务失败（测试用例发现缺陷可以是合法产出）。
 */
export function extractVerificationFromTools(
  tools: readonly VerificationToolLike[],
): LearningVerification | undefined {
  let mdrunUsed = false;
  let passed = 0;
  let failed = 0;
  let aborted = 0;
  let reportPath: string | undefined;
  let lastTest: { ok: boolean } | undefined;

  for (const tool of tools) {
    const summary = tool.summary ?? "";
    const preview = tool.preview ?? "";
    const isMdrunTool =
      /(?:^|[\s;&|])mdrun\s+(?:start|pre|log|finish)\b/.test(summary) ||
      /\[mdrun\]|\[report\]\s+done:/.test(preview);
    if (isMdrunTool) mdrunUsed = true;
    if (preview) {
      for (const match of preview.matchAll(MDRUN_LINE)) {
        if (match[1] === "PASS") passed += 1;
        else if (match[1] === "FAIL") failed += 1;
        else aborted += 1;
      }
      const report = MDRUN_REPORT.exec(preview);
      if (report?.[1]?.trim()) reportPath = report[1].trim().slice(0, 500);
    }
    if (
      tool.name === "bash" &&
      TEST_COMMAND.test(summary) &&
      !isMdrunTool &&
      !/mdrun\s+finish/.test(summary)
    ) {
      // 只保留最后一次测试命令的结果；退出码由 bash 工具映射到 state。
      lastTest = { ok: tool.state === "done" };
    }
  }

  if (mdrunUsed) {
    const reportDone = Boolean(reportPath);
    const executed = reportDone || passed + failed + aborted > 0;
    return {
      source: "mdrun",
      executed,
      passedSteps: passed,
      failedSteps: failed,
      abortedSteps: aborted,
      reportDone,
      ...(reportPath ? { reportPath } : {}),
    };
  }
  if (lastTest) {
    return { source: "test-command", executed: true, ok: lastTest.ok };
  }
  return undefined;
}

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
  trace: Pick<
    TurnTrace,
    "status" | "corrections" | "correctionInstructions" | "signals" | "verification"
  >,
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
  const verification = trace.verification;
  if (verification) {
    if (verification.source === "test-command") {
      if (verification.executed && verification.ok === false) return "failure";
    } else if (verification.source === "mdrun") {
      // mdrun：生成了报告或记录了步骤结论即视为有效完成；环境 ABORT 且没有有效步骤算失败。
      const meaningful =
        verification.reportDone === true ||
        (verification.passedSteps ?? 0) > 0 ||
        (verification.failedSteps ?? 0) > 0;
      if (!meaningful && (verification.abortedSteps ?? 0) > 0) return "failure";
      if (!verification.executed) return "failure";
    }
  }
  return "success";
}

export function verificationDigest(verification: LearningVerification | undefined): string {
  if (!verification) return "（无）";
  if (verification.source === "mdrun") {
    return (
      `mdrun：PASS ${verification.passedSteps ?? 0} / FAIL ${verification.failedSteps ?? 0} / ABORT ${verification.abortedSteps ?? 0}` +
      (verification.reportDone ? "；已生成结果报告" : "") +
      (verification.reportPath ? "（" + verification.reportPath + "）" : "")
    );
  }
  return verification.executed
    ? `测试命令：${verification.ok ? "退出码 0（通过）" : "非 0（失败）"}`
    : "（无）";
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
