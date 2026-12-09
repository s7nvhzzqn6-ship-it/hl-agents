import { appendFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "@hl/harness";
import type { TurnView } from "@hl/protocol";
import { atomicWriteJson } from "./settings.ts";

/** 学习信号：只记录客观事实，不在这里做判断。 */
export type LearningSignal =
  | "failed"
  | "aborted"
  | "tool_error"
  | "budget_steps"
  | "budget_tools"
  | "complex"
  | "long"
  | "user_steer"
  | "delegated"
  | "scheduled";

export type LearningSource = "user" | "delegated" | "scheduled";

export interface LearningToolTrace {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
  summary?: string;
  errorCode?: string;
  preview?: string;
}

/** 一轮 Turn 的脱敏轨迹；只用于后续学习，不回到对话上下文。 */
export interface TurnTrace {
  version: 1;
  turnId: string;
  botId: string;
  status: TurnView["status"];
  errorCode?: string;
  source: LearningSource;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  steerCount: number;
  signals: LearningSignal[];
  user: string;
  assistant: string;
  tools: LearningToolTrace[];
  files: string[];
}

export type LearningFeedbackType = "replayed" | "aborted";

export interface LearningFeedback {
  at: string;
  botId: string;
  turnId: string;
  type: LearningFeedbackType;
  code?: string;
  /** 用户重跑时的新输入；只保留开头，够归因即可 */
  text?: string;
}

export interface LearningStoreOptions {
  now?: () => Date;
  /** 每个 Bot 保留的轨迹条数 */
  maxTraces?: number;
  /** 轨迹最长保留天数 */
  retentionDays?: number;
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const MAX_USER_CHARS = 8_000;
const MAX_ASSISTANT_CHARS = 16_000;
const MAX_TOOL_PREVIEW_CHARS = 2_000;
const MAX_TOOLS = 50;
const MAX_FILES = 20;
/** 超过这个工具调用数视为复杂任务，供后续复盘使用 */
const COMPLEX_TOOL_CALLS = 8;
const LONG_TURN_MS = 90_000;

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

function clip(value: string | undefined, max: number): string {
  const text = value ?? "";
  return text.length <= max ? text : text.slice(0, max);
}

/** 工具输出可能带密钥；先脱敏再截断，再落盘。 */
function safeClip(value: string | undefined, max: number): string {
  return clip(redactSecrets(value ?? ""), max);
}

function sourceOf(turn: TurnView): LearningSource {
  if (turn.forwardedBy) return "delegated";
  if (turn.clientTurnId.startsWith("sched-")) return "scheduled";
  return "user";
}

function signalsOf(turn: TurnView, toolErrors: number): LearningSignal[] {
  const signals: LearningSignal[] = [];
  if (turn.status === "failed") signals.push("failed");
  if (turn.status === "aborted") signals.push("aborted");
  if (toolErrors > 0) signals.push("tool_error");
  if (turn.errorCode === "MAX_STEPS") signals.push("budget_steps");
  if (turn.errorCode === "TOOL_BUDGET") signals.push("budget_tools");
  if (turn.tools.length >= COMPLEX_TOOL_CALLS) signals.push("complex");
  if (turn.endedAt && turn.endedAt - turn.startedAt >= LONG_TURN_MS) signals.push("long");
  if ((turn.userMessages?.length ?? 0) > 0) signals.push("user_steer");
  if (turn.forwardedBy) signals.push("delegated");
  if (turn.clientTurnId.startsWith("sched-")) signals.push("scheduled");
  return [...new Set(signals)];
}

/**
 * 学习轨迹存储：~/.hl/bots/<id>/learning/{traces,feedback.jsonl}。
 * 只做采集，不调用模型、不改会话；失败也只写宿主日志。
 */
export class LearningStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly maxTraces: number;
  private readonly retentionDays: number;
  private readonly chains = new Map<string, Promise<unknown>>();
  /** 剪枝会扫描整个 traces 目录；按 Bot 节流，避免每轮都做 O(n) 遍历 */
  private readonly prunedAt = new Map<string, number>();

  constructor(botsRoot: string, options: LearningStoreOptions = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
    this.maxTraces = Math.max(1, options.maxTraces ?? 200);
    this.retentionDays = Math.max(1, options.retentionDays ?? 30);
  }

  learningDir(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "learning");
  }

  tracePath(botId: string, turnId: string): string {
    assertSafe(turnId, "turn id");
    return path.join(this.learningDir(botId), "traces", turnId + ".json");
  }

  feedbackPath(botId: string): string {
    return path.join(this.learningDir(botId), "feedback.jsonl");
  }

  /** 记录一轮已结束的 Turn；内部 Turn、影子 Turn 和排队占位不产生轨迹。 */
  async recordTurn(botId: string, turn: TurnView): Promise<TurnTrace | null> {
    if (turn.internal || turn.forwardedTo || turn.queued) return null;
    assertSafe(botId, "bot id");
    assertSafe(turn.id, "turn id");
    const toolErrors = turn.tools.filter((tool) => tool.state === "error").length;
    const trace: TurnTrace = {
      version: 1,
      turnId: turn.id,
      botId,
      status: turn.status,
      errorCode: turn.errorCode,
      source: sourceOf(turn),
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      durationMs: turn.endedAt ? Math.max(0, turn.endedAt - turn.startedAt) : 0,
      steps: turn.steps ?? 0,
      toolCalls: turn.tools.length,
      toolErrors,
      steerCount: turn.userMessages?.length ?? 0,
      signals: signalsOf(turn, toolErrors),
      user: safeClip(turn.user.content, MAX_USER_CHARS),
      assistant: safeClip(turn.assistant?.content, MAX_ASSISTANT_CHARS),
      tools: turn.tools.slice(0, MAX_TOOLS).map((tool) => ({
        callId: tool.callId,
        name: tool.name,
        state: tool.state,
        summary: tool.summary ? safeClip(tool.summary, 500) : undefined,
        errorCode: tool.errorCode,
        preview: tool.preview ? safeClip(tool.preview, MAX_TOOL_PREVIEW_CHARS) : undefined,
      })),
      files: (turn.files ?? []).slice(0, MAX_FILES).map((file) => file.path),
    };
    await atomicWriteJson(this.tracePath(botId, turn.id), trace);
    // 剪枝不阻塞 Turn 收尾；失败只影响存储体积，不影响会话。
    const nowMs = this.now().getTime();
    if ((this.prunedAt.get(botId) ?? 0) + 30_000 <= nowMs) {
      this.prunedAt.set(botId, nowMs);
      void this.prune(botId).catch(() => undefined);
    }
    return trace;
  }

  /** 用户重跑 / 中止等显式反馈；这些信号比工具报错更能说明“做错了”。 */
  async feedback(
    botId: string,
    input: {
      turnId: string;
      type: LearningFeedbackType;
      code?: string;
      text?: string;
    },
  ): Promise<void> {
    assertSafe(botId, "bot id");
    assertSafe(input.turnId, "turn id");
    const record: LearningFeedback = {
      at: this.now().toISOString(),
      botId,
      turnId: input.turnId,
      type: input.type,
      ...(input.code ? { code: input.code } : {}),
      ...(input.text ? { text: safeClip(input.text, 2_000) } : {}),
    };
    await this.serial(botId, async () => {
      await mkdir(this.learningDir(botId), { recursive: true, mode: 0o700 });
      await appendFile(this.feedbackPath(botId), JSON.stringify(record) + "\n", {
        mode: 0o600,
      });
    });
  }

  /** 按数量和天数裁剪；只动 traces 目录，不碰 feedback。 */
  async prune(botId: string): Promise<void> {
    const dir = path.join(this.learningDir(botId), "traces");
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files: Array<{ file: string; at: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(dir, entry.name);
      const info = await stat(file).catch(() => null);
      if (info) files.push({ file, at: info.mtimeMs });
    }
    const cutoff = this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
    const sorted = files.sort((left, right) => right.at - left.at);
    const stale = sorted.filter((entry, index) => index >= this.maxTraces || entry.at < cutoff);
    await Promise.all(stale.map((entry) => rm(entry.file, { force: true }).catch(() => undefined)));
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 测试与后续复盘共用：按修改时间读出某个 Bot 的最近轨迹。 */
export async function listTraces(
  store: LearningStore,
  botId: string,
  limit = 50,
): Promise<TurnTrace[]> {
  const dir = path.join(store.learningDir(botId), "traces");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: Array<{ file: string; at: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(dir, entry.name);
    const info = await stat(file).catch(() => null);
    if (info) files.push({ file, at: info.mtimeMs });
  }
  const recent = files
    .sort((left, right) => right.at - left.at)
    .slice(0, Math.max(1, limit));
  const traces: TurnTrace[] = [];
  for (const entry of recent) {
    try {
      traces.push(JSON.parse(await readFile(entry.file, "utf8")) as TurnTrace);
    } catch {
      // 损坏的轨迹跳过，不影响其他记录
    }
  }
  return traces;
}
