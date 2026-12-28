import { appendFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "@hl/harness";
import type {
  DiagnosisDepth,
  DiagnosisMetricView,
  DiagnosisRouteView,
  DiagnosisVerification,
  DiagnosisView,
  DiagnosisVerdict,
} from "@hl/contracts";
import type { TurnTrace } from "./learning.ts";
import { verificationDigest } from "./learning-outcome.ts";
import { atomicWriteJson } from "@hl/harness";

/** 可配置的轻度诊断上限：超过这个字符数只发结构化摘要，不发原文 */
const MAX_LIGHT_DIGEST = 4_000;

export type DiagnosisWrite = DiagnosisView["writes"][number];

/** 规则快筛结果：0 token，决定是否值得进入轻度诊断 */
export interface ScreenResult {
  verdict: DiagnosisVerdict;
  metrics: DiagnosisMetricView[];
  escalate: boolean;
  reason: string;
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

/** 从 metrics 派生记录 verdict：bad > failed > good。与 ai-vision 的 verdict-derivation 一致。 */
export function deriveVerdict(metrics: readonly DiagnosisMetricView[]): DiagnosisVerdict {
  if (metrics.some((metric) => metric.verdict === "bad")) return "bad";
  if (metrics.some((metric) => metric.verdict === "failed")) return "failed";
  return "good";
}

/** 汇总 metrics 的 reason 作为记录摘要；异常优先，稳定去重 */
export function deriveReason(metrics: readonly DiagnosisMetricView[], fallback = "全部诊断项通过"): string {
  const abnormal = metrics
    .filter((metric) => metric.verdict !== "good")
    .map((metric) => metric.reason.trim())
    .filter(Boolean);
  const pool = abnormal.length > 0 ? abnormal : metrics.map((metric) => metric.reason.trim()).filter(Boolean);
  return [...new Set(pool)].join("；") || fallback;
}

/**
 * 规则快筛：纯代码、0 token。只消费 TurnTrace 的客观事实，不复用学习信号标签做判定。
 * 目的是把明显正常的轮次挡在模型调用之外，给真正异常的轮次让出预算。
 */
export function screenTrace(trace: TurnTrace, now = Date.now()): ScreenResult {
  const metrics: DiagnosisMetricView[] = [];
  const escalationReasons: string[] = [];

  if (trace.status !== "done") {
    metrics.push({
      name: "turn_outcome",
      verdict: "bad",
      reason: `回合未正常完成（${trace.status}${trace.errorCode ? "/" + trace.errorCode : ""}）`,
      evidence: { status: trace.status, errorCode: trace.errorCode ?? null },
    });
    escalationReasons.push("回合未完成");
  } else {
    metrics.push({ name: "turn_outcome", verdict: "good", reason: "回合正常完成", evidence: {} });
  }

  const failedTools = trace.tools.filter((tool) => tool.state === "error");
  if (failedTools.length > 0) {
    metrics.push({
      name: "tool_success",
      verdict: "bad",
      reason: `${failedTools.length} 个工具调用失败`,
      evidence: {
        failures: failedTools.map((tool) => ({
          callId: tool.callId,
          name: tool.name,
          errorCode: tool.errorCode ?? null,
        })),
        unknown: 0,
        recovery: "unknown",
      },
    });
    escalationReasons.push("工具调用失败");
  } else {
    metrics.push({ name: "tool_success", verdict: "good", reason: "工具调用无失败", evidence: { failures: 0 } });
  }

  if ((trace.corrections?.length ?? 0) > 0 || (trace.correctionInstructions?.length ?? 0) > 0) {
    metrics.push({
      name: "user_alignment",
      verdict: "bad",
      reason: "用户明确纠正、改写重跑或要求重做",
      evidence: {
        corrections: (trace.corrections ?? []).length,
        correctionInstructions: (trace.correctionInstructions ?? []).length,
      },
    });
    escalationReasons.push("用户纠正");
  }

  if (trace.signals.includes("budget_steps") || trace.signals.includes("budget_tools")) {
    metrics.push({
      name: "budget_exhaustion",
      verdict: "bad",
      reason: "步骤或工具预算触顶",
      evidence: { signals: trace.signals.filter((s) => s.startsWith("budget_")) },
    });
    escalationReasons.push("预算触顶");
  }

  if (trace.toolCalls >= 4 || trace.steps >= 5 || trace.signals.includes("complex")) {
    metrics.push({
      name: "complexity",
      verdict: "good",
      reason: `复杂任务（${trace.steps} 轮 AI 请求 / ${trace.toolCalls} 步操作）`,
      evidence: { toolCalls: trace.toolCalls, steps: trace.steps },
    });
    escalationReasons.push("复杂任务");
  }

  if (trace.durationMs >= 60_000) {
    metrics.push({
      name: "latency",
      verdict: "bad",
      reason: `回合耗时 ${Math.round(trace.durationMs / 1000)} 秒，明显偏慢`,
      evidence: { durationMs: trace.durationMs, steps: trace.steps, toolCalls: trace.toolCalls },
    });
    escalationReasons.push("耗时过长");
  }

  if (trace.steps >= 12 || trace.toolCalls >= 10) {
    metrics.push({
      name: "efficiency",
      verdict: "bad",
      reason: `AI 轮次/操作步数过多（${trace.steps} 轮 / ${trace.toolCalls} 步操作）`,
      evidence: { steps: trace.steps, toolCalls: trace.toolCalls },
    });
    escalationReasons.push("步骤过多");
  }

  const verdict = deriveVerdict(metrics);
  const escalate = verdict !== "good" || escalationReasons.length > 0;
  return { verdict, metrics, escalate, reason: escalate ? escalationReasons.join("；") : "规则快筛未发现异常" };
}

/** 构造轻度诊断的结构化摘要：给模型的是事实清单，不是截断文本。工具输出先脱敏。 */
export function buildLightDigest(trace: TurnTrace, screen: ScreenResult): string {
  const lines = [
    "用户请求：",
    redactSecrets(trace.user).slice(0, MAX_LIGHT_DIGEST),
    "",
    "助手结论：",
    redactSecrets(trace.assistant).slice(0, MAX_LIGHT_DIGEST),
    "",
    `客观事实：status=${trace.status} steps=${trace.steps} toolCalls=${trace.toolCalls} toolErrors=${trace.toolErrors} durationMs=${trace.durationMs}`,
    `信号：${trace.signals.join(",") || "无"}`,
    `客观验证：${verificationDigest(trace.verification)}`,
    "",
    "工具调用事实：",
    ...trace.tools.map((tool) =>
      [
        `- ${tool.name} [${tool.state}]${tool.skill ? " skill=" + tool.skill : ""}${tool.errorCode ? " error=" + tool.errorCode : ""}`,
        tool.subagent
          ? [
              `  子代理内部：步骤=${tool.subagent.steps} 报错=${tool.subagent.errors} 撤销=${tool.subagent.undos} 超批量被拒=${tool.subagent.oversizedBatch}`,
              `  动作分布：${Object.entries(tool.subagent.actions).map(([k, v]) => k + "=" + v).join(" ") || "无"}`,
              `  步骤序列：${tool.subagent.sequence}`,
              `  失败模式：${tool.subagent.patterns.join("；") || "无"}`,
            ].join("\n")
          : "",
        tool.preview ? "  " + redactSecrets(tool.preview).slice(0, 400) : "",
      ].filter(Boolean).join("\n"),
    ),
    "",
    "规则快筛结论：",
    screen.reason,
    ...screen.metrics.map((m) => `- ${m.name}=${m.verdict} ${m.reason}`),
    "",
    "用户纠正原文：",
    (trace.corrections ?? []).length > 0 ? (trace.corrections ?? []).join(" / ") : "无",
    "用户纠正/改写后的完整要求：",
    (trace.correctionInstructions ?? []).length > 0
      ? (trace.correctionInstructions ?? []).map((item) => redactSecrets(item).slice(0, 600)).join("\n---\n")
      : "无",
  ];
  return lines.join("\n").slice(0, MAX_LIGHT_DIGEST * 2);
}

/** 每条 Bot 的诊断记录目录 */
export class DiagnosisStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly maxRecords: number;
  private readonly retentionDays: number;

  constructor(botsRoot: string, options: { now?: () => Date; maxRecords?: number; retentionDays?: number } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
    this.maxRecords = Math.max(1, options.maxRecords ?? 200);
    this.retentionDays = Math.max(1, options.retentionDays ?? 30);
  }

  private dir(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "learning", "diagnosis");
  }

  private recordPath(botId: string, turnId: string): string {
    assertSafe(turnId, "turn id");
    return path.join(this.dir(botId), turnId + ".json");
  }

  async write(record: DiagnosisView): Promise<void> {
    assertSafe(record.botId, "bot id");
    assertSafe(record.turnId, "turn id");
    await this.serial(record.botId, async () => {
      await mkdir(this.dir(record.botId), { recursive: true, mode: 0o700 });
      await atomicWriteJson(this.recordPath(record.botId, record.turnId), record);
    });
  }

  async read(botId: string, turnId: string): Promise<DiagnosisView | null> {
    try {
      return JSON.parse(await readFile(this.recordPath(botId, turnId), "utf8")) as DiagnosisView;
    } catch {
      return null;
    }
  }

  async list(botId: string, limit = 30): Promise<DiagnosisView[]> {
    const dir = this.dir(botId);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files: Array<{ file: string; at: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(dir, entry.name);
      const info = await stat(file).catch(() => null);
      if (info) files.push({ file, at: info.mtimeMs });
    }
    files.sort((a, b) => b.at - a.at);
    const out: DiagnosisView[] = [];
    for (const { file } of files.slice(0, limit)) {
      try {
        out.push(JSON.parse(await readFile(file, "utf8")) as DiagnosisView);
      } catch {
        // 损坏记录跳过
      }
    }
    return out;
  }

  async markVerification(botId: string, turnId: string, status: DiagnosisVerification, note?: string): Promise<DiagnosisView | null> {
    return await this.serial(botId, async () => {
      const record = await this.read(botId, turnId);
      if (!record) return null;
      record.verification = status;
      record.verificationAt = this.now().getTime();
      record.verificationNote = note ? redactSecrets(note).slice(0, 500) : undefined;
      await atomicWriteJson(this.recordPath(botId, turnId), record);
      return record;
    });
  }

  async prune(botId: string, protectedTurnIds: readonly string[] = []): Promise<void> {
    const dir = this.dir(botId);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const protectedIds = new Set(protectedTurnIds);
    const cutoff = this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
    const files: Array<{ file: string; turnId: string; at: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const turnId = entry.name.slice(0, -".json".length);
      const file = path.join(dir, entry.name);
      const info = await stat(file).catch(() => null);
      if (info) files.push({ file, turnId, at: info.mtimeMs });
    }
    files.sort((a, b) => b.at - a.at);
    const stale = files.filter((entry, index) => !protectedIds.has(entry.turnId) && (index >= this.maxRecords || entry.at < cutoff));
    await Promise.all(stale.map((entry) => rm(entry.file, { force: true }).catch(() => undefined)));
  }

  async appendLog(botId: string, line: Record<string, unknown>): Promise<void> {
    try {
      await mkdir(this.dir(botId), { recursive: true, mode: 0o700 });
      await appendFile(
        path.join(this.dir(botId), "diagnosis.jsonl"),
        JSON.stringify({ at: this.now().toISOString(), botId, ...line }) + "\n",
        { encoding: "utf8", mode: 0o600 },
      );
    } catch {
      // 诊断日志写入失败不影响主流程
    }
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 构造一条诊断记录；集中处理派生字段 */
export function makeDiagnosis(input: {
  turnId: string;
  botId: string;
  at: number;
  depth: DiagnosisDepth;
  metrics: DiagnosisMetricView[];
  routes: DiagnosisRouteView[];
  selfAssessment?: string;
  writes?: DiagnosisWrite[];
  usage?: { inputTokens: number; outputTokens: number };
  verification?: DiagnosisVerification;
}): DiagnosisView {
  return {
    turnId: input.turnId,
    botId: input.botId,
    at: input.at,
    depth: input.depth,
    verdict: deriveVerdict(input.metrics),
    reason: deriveReason(input.metrics),
    metrics: input.metrics,
    routes: input.routes,
    ...(input.selfAssessment ? { selfAssessment: redactSecrets(input.selfAssessment).slice(0, 500) } : {}),
    verification: input.verification ?? "pending",
    ...(input.writes ? { writes: input.writes } : { writes: [] }),
    usage: input.usage ?? { inputTokens: 0, outputTokens: 0 },
  };
}