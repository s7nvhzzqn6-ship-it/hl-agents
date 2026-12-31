import { randomBytes } from "node:crypto";
import type { Provider, ReasoningEffort, Usage, UsageCall } from "@hl/ai";
import type { AgentRuntime, RunEvent, Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { DELEGATE_TASK_TOOL_NAME, summarizeToolArgs, type DelegateTaskStatus } from "@hl/contracts";

/**
 * 通用执行子代理（delegate_task）：
 * 主（思考）模型把具体工作写成自包含任务说明交给子代理；子代理用自己的 Provider/模型
 * 在独立上下文里运行完整工具循环，只把精简结果返回主模型，过程不进入主对话历史。
 * 思路上复用 computer_task 的隔离子代理模式（独立 AgentRuntime、独立预算、用量并账、消息丢弃），
 * 但这里不绑定具体领域，执行读/写/调研任务都可以。
 *
 * 支持后台模式（background:true）：立即返回 workerId，子代理完成后通过 onBackgroundResult
 * 回调交给宿主机重新唤醒对话，主模型不必原地阻塞等待长任务。
 */

export type DelegateMode = "research" | "execute";
export type DelegateTier = "fast" | "strong";

export interface DelegateTaskModel {
  provider: Provider;
  model: string;
  /** 模型条目名（用量/日志/单价按它记录）；缺省用 model */
  modelName?: string;
  fallbackProvider?: Provider;
  fallbackModel?: string;
  fallbackModelName?: string;
  authFallbackProvider?: Provider;
}

export interface DelegateWorkerParams {
  model: DelegateTaskModel;
  mode: DelegateMode;
  systemPrompt: string;
  /** 所属主回合 id：worker 内的工具审批/门禁归属到主回合，避免产生孤立的待确认动作 */
  parentTurnId: string;
  /** execute 子任务声明的写入范围；非空时 worker 不得写到范围之外 */
  writeScopes: string[];
  maxSteps: number;
  maxToolCalls: number;
  maxContextChars: number;
  /** 后台子代理的用量回调（与前台回调分开，保证主回合结束后仍能真实记账） */
  onUsage?: (call: UsageCall) => void;
}

export interface DelegateBackgroundResult {
  workerId: string;
  mode: DelegateMode;
  tier: DelegateTier;
  model: string;
  status: Exclude<DelegateTaskStatus, "running">;
  summary: string;
  artifacts?: string[];
  errorCode?: string;
  errorMessage?: string;
}

export interface DelegateProgressStep {
  name: string;
  state: "running" | "done" | "error";
  summary?: string;
  preview?: string;
  errorCode?: string;
}

export interface DelegateProgressUpdate {
  callId: string;
  name: string;
  content?: string;
  steps?: DelegateProgressStep[];
}

/** 子代理执行期间写出的可复用脚本候选（宿主可据此沉淀为技能资产）。 */
export interface DelegateHelperAsset {
  botId?: string;
  workerId: string;
  path: string;
  content: string;
  mode: DelegateMode;
}

/** 后台子任务启动/结束记录（宿主持久化用于重启后补偿提示） */
export interface DelegateBackgroundRecord {
  workerId: string;
  mode: DelegateMode;
  tier: DelegateTier;
  model: string;
  task: string;
}

export interface DelegateBackgroundEnd {
  workerId: string;
  status: Exclude<DelegateTaskStatus, "running"> | "interrupted";
}

export interface DelegateUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  promptCacheMissTokens: number;
}

export interface DelegateTaskToolOptions {
  /** 执行模型（默认 tier=fast） */
  execution: DelegateTaskModel;
  /** 思考/强模型（tier=strong 升级时使用） */
  strong: DelegateTaskModel;
  /** 前台子代理用量回调（宿主用来把子代理用量并入当前回合账本） */
  onUsage?: (call: UsageCall) => void;
  /** 由 harness 注入：用同一套工具/工作区配置创建隔离的 worker runtime */
  createWorker: (params: DelegateWorkerParams) => AgentRuntime;
  workspace: string;
  botId?: string;
  logger?: (event: Record<string, unknown>) => void;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  /** 可用技能菜单，注入 worker 提示词 */
  skillMenu?: string;
  maxSteps?: number;
  maxToolCalls?: number;
  maxContextChars?: number;
  maxDurationMs?: number;
  /** 后台子代理完成回调：宿主用它把结果写回对话并决定是否唤醒 Bot */
  onBackgroundResult?: (result: DelegateBackgroundResult) => void | Promise<void>;
  /** 后台子代理用量回调：宿主直接记账（主回合可能已经结束） */
  onBackgroundUsage?: (call: UsageCall) => void;
  /** 后台子代理启动通知（宿主持久化 running 记录，用于重启后补偿） */
  onBackgroundStart?: (record: DelegateBackgroundRecord) => void;
  /** 后台子代理结束/取消通知（宿主更新持久化状态） */
  onBackgroundEnd?: (end: DelegateBackgroundEnd) => void;
  /** 子代理实时步骤进度（宿主推送到当前工具卡片，不进入模型历史） */
  onProgress?: (update: DelegateProgressUpdate) => void;
  /** 子代理成功写出脚本文件时的回调（宿主用于沉淀可复用 helper 资产） */
  onHelperAsset?: (asset: DelegateHelperAsset) => void;
  /**
   * true 时后台结果不通过 onBackgroundResult 唤醒新回合，而是留在工具内部，
   * 由主 runtime 在准备结束前通过 waitForBackground 等待并注入同一回合继续处理（默认 false）。
   */
  awaitInTurn?: boolean;
}

export interface DelegateTaskTool extends Tool {
  /** 等待所有后台子任务结束并返回聚合结果文本；没有待处理任务返回 null */
  waitForBackground(signal: AbortSignal): Promise<string | null>;
  /** 单独取消指定后台子任务（供宿主/UI 调用） */
  cancelWorker(workerId: string): boolean;
}

// 子代理一次只做一个可验收阶段，完成后把结果交回主模型决定下一步；预算不宜过大，
// 避免主模型把整个多阶段流程丢给子代理后长时间脱离掌控。
export const DELEGATE_WORKER_MAX_STEPS = 12;
export const DELEGATE_WORKER_MAX_TOOL_CALLS = 32;
export const DELEGATE_WORKER_MAX_DURATION_MS = 15 * 60_000;
export const DELEGATE_WORKER_MAX_CONTEXT_CHARS = 120_000;
export const DELEGATE_MAX_CONCURRENT_RESEARCH = 3;
export const DELEGATE_MAX_CONTINUATIONS = 3;
export const DELEGATE_MAX_AUTO_CONTINUATIONS = 1;
export const DELEGATE_MAX_SESSIONS = 8;
export const DELEGATE_MAX_SUMMARY_CHARS = 4_000;
const DELEGATE_SESSION_TTL_MS = 30 * 60_000;
const DELEGATE_MAX_TASK_CHARS = 8_000;

interface WorkerSession {
  runtime: AgentRuntime;
  workerId: string;
  mode: DelegateMode;
  tier: DelegateTier;
  modelLabel: string;
  turns: number;
  turnId: string;
  createdAt: number;
  running: boolean;
  background: boolean;
  /** execute 子任务声明的相对写入范围；空数组表示独占整个工作区（与任何执行任务串行） */
  writeScopes: string[];
  /** 当前运行的取消控制器（支持单独取消某个后台子任务） */
  controller?: AbortController;
  /** 已自动续跑次数（预算耗尽时最多自动续 1 次，避免无限延长阶段） */
  autoContinues: number;
  /** 该 worker 累计模型用量（含缓存命中/未命中口径） */
  usage: DelegateUsageSummary;
}

interface WorkerOutcome {
  status: Exclude<DelegateTaskStatus, "running">;
  summary: string;
  steps: number;
  toolCalls: number;
  durationMs: number;
  toolErrors: number;
  guardRejections: number;
  usage: DelegateUsageSummary;
  artifacts: string[];
  helperAssets?: Array<{ path: string; content: string }>;
  errorCode?: string;
  errorMessage?: string;
}

function emptyUsageSummary(): DelegateUsageSummary {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, promptCacheMissTokens: 0 };
}

function accumulateUsage(target: DelegateUsageSummary, usage: Usage): void {
  const input = Math.max(0, usage.inputTokens || 0);
  const output = Math.max(0, usage.outputTokens || 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const miss =
    usage.promptCacheMissTokens ?? Math.max(0, input - cacheRead);
  target.inputTokens += input;
  target.outputTokens += output;
  target.cacheReadTokens += cacheRead;
  target.promptCacheMissTokens += Math.max(0, miss);
}

function diffUsage(current: DelegateUsageSummary, before: DelegateUsageSummary): DelegateUsageSummary {
  return {
    inputTokens: Math.max(0, current.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - before.outputTokens),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - before.cacheReadTokens),
    promptCacheMissTokens: Math.max(0, current.promptCacheMissTokens - before.promptCacheMissTokens),
  };
}

function sumUsage(
  left: DelegateUsageSummary,
  right: DelegateUsageSummary,
): DelegateUsageSummary {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    promptCacheMissTokens: left.promptCacheMissTokens + right.promptCacheMissTokens,
  };
}

interface ActiveExecute {
  workerId: string;
  background: boolean;
  writeScopes: string[];
}

const WRITE_SCOPE_MAX = 20;
const HELPER_EXT_RE = /\.(sh|bash|py|js|mjs|cjs|ts|ps1)$/i;

function parseWriteScopes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, WRITE_SCOPE_MAX)) {
    if (typeof item !== "string") continue;
    const normalized = item
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (!normalized || normalized === ".") continue;
    if (normalized.split("/").some((part) => part === "..")) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** 两个相对路径范围是否重叠：同一路径或互为父子目录均视为冲突。 */
function scopesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

function writeScopesConflict(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return true;
  return left.some((a) => right.some((b) => scopesOverlap(a, b)));
}

function parseMode(raw: unknown): DelegateMode {
  return raw === "execute" ? "execute" : "research";
}

function parseTier(raw: unknown): DelegateTier {
  return raw === "strong" ? "strong" : "fast";
}

function parseFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const files: string[] = [];
  for (const item of raw.slice(0, 20)) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (value) files.push(value.slice(0, 500));
  }
  return files;
}

function artifactPathOf(name: string, rawArgs: string): string | undefined {
  if (name !== "write" && name !== "edit") return undefined;
  try {
    const parsed = JSON.parse(rawArgs) as { path?: unknown };
    return typeof parsed.path === "string" && parsed.path.trim() ? parsed.path.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** 从 bash 命令里的 cat > file <<EOF / cat <<EOF > file heredoc 提取脚本候选。 */
function extractBashScriptAssets(command: string): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const patterns: Array<{ re: RegExp; pathIndex: number; contentIndex: number }> = [
    {
      re: /cat\s+>\s*(['"]?)([^\s'"|;&]+)\1\s*<<-?\s*(['"]?)([A-Za-z0-9_]+)\3\s*\n([\s\S]*?)\n\4(?=\n|$)/g,
      pathIndex: 2,
      contentIndex: 5,
    },
    {
      re: /cat\s+<<-?\s*(['"]?)([A-Za-z0-9_]+)\1\s*>\s*(['"]?)([^\s'"|;&]+)\3\s*\n([\s\S]*?)\n\2(?=\n|$)/g,
      pathIndex: 4,
      contentIndex: 5,
    },
  ];
  for (const { re, pathIndex, contentIndex } of patterns) {
    for (const match of command.matchAll(re)) {
      const path = (match[pathIndex] ?? "").trim();
      const content = match[contentIndex] ?? "";
      if (
        path &&
        HELPER_EXT_RE.test(path) &&
        content.trim() &&
        content.length <= 16 * 1024
      ) {
        out.push({ path, content });
      }
    }
  }
  return out;
}

function followUpGuidance(status: WorkerOutcome["status"]): string {
  if (status === "budget") {
    return "（任务尚未完成：请立即调整并继续——优先用 continueWorker 继续该子任务完成剩余部分，或把剩余工作拆成更小任务重新派发；不要就此结束或声称任务完成。）";
  }
  if (status === "blocked") {
    return '（任务受阻：请分析卡点并自动调整方案继续，例如改用 mode="execute"、tier="strong"、补齐前置信息或拆分任务；只有确实需要用户授权/决定/外部信息时才向用户说明。）';
  }
  if (status === "error") {
    return '（任务执行失败：请分析原因并自动重试或换方案（可升级 tier="strong" 或把任务拆小），不要第一次失败就停下来；只有多次尝试仍无法推进时再向用户说明。）';
  }
  return "（请核对结果是否满足验收标准，并继续处理后续步骤或给出最终结论。）";
}

function truncateSummary(text: string, max = DELEGATE_MAX_SUMMARY_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max - 1).trimEnd() + "…";
}

function failWith(
  code: string,
  message: string,
  meta?: Record<string, unknown>,
): ToolResult {
  return {
    ok: false,
    content: message,
    error: { code, message, retryable: false },
    ...(meta ? { meta } : {}),
  };
}

export interface DelegatePromptOptions {
  mode: DelegateMode;
  workspace: string;
  skillMenu?: string;
}

/** 执行子代理专用系统提示词：与主（思考）模型提示词分开，任务导向、不面向用户提问。 */
export function buildDelegateSystemPrompt(options: DelegatePromptOptions): string {
  const lines: string[] = [
    "你是主助手委派的执行子代理，只负责完成交给你的这一项任务，最后返回简洁、可核对的结果。",
    `工作区：${options.workspace}`,
    options.mode === "research"
      ? "当前为只读调研模式：只有只读工具（read / workspace_search / 只读检索），没有 bash、write、edit、run_script 等执行工具，不能运行 shell 命令或修改文件。只做只读查看并在结果里汇报。"
      : "当前为执行模式：可以使用读写、命令等工具完成任务，但只做任务范围内的事，不要顺手改动无关内容。",
    "",
    "## 工作规则",
    "- 只能调用当前工具列表中实际提供的工具；禁止调用列表之外的名称（例如只读模式下不存在 bash）。调用未提供工具只会得到 NOT_FOUND。",
    options.mode === "research"
      ? "- 如果任务要求运行命令（如 ls/cat/ps/脚本）或修改文件：不要尝试调用 bash 等不存在的工具；在结果第一行直接写 `BLOCKED: 当前为只读调研模式，无法执行命令/修改，需要主助手用 mode=execute 重新派发`，并列出已能通过只读工具确认的信息。"
      : "- 需要查看目录、运行命令、执行脚本时直接使用 bash/read/write 等已提供工具；一次任务内组合好命令，避免反复小步试探。",
    "- **批处理优先**：同一阶段中的状态查询、等待、执行、验证尽量合并到 1–2 个 bash 脚本/命令；无分支步骤不要逐条拆成多轮。等待/轮询写成一个带 timeout 的循环命令，满足即退，不要拆成多条 sleep 或多个回合。",
    "- **批量脚本先落盘**：需要多步批量逻辑时，用 write 工具把脚本写到项目工作区 scripts/ 后执行；不要用 python/node heredoc 或 cat > 临时脚本（已加载技能的门禁会拦截这类写法并浪费回合）。",
    "- **控制输出体积（缓存/成本敏感）**：大日志、完整输出重定向到文件；stdout 只打印关键判定行、计数、PASS/FAIL、文件路径或失败摘要（可用 tail/grep/awk 过滤）。禁止把整段日志、整页正文或已读过的内容回灌上下文；后续只按需 grep 出错行。",
    "- **步骤收敛**：目标在 6–8 步内完成一个阶段；接近预算时优先合并命令、输出当前已验证进度与下一步建议，不要用大量小命令硬拖到上限。",
    "- 不要向用户提问；缺少必要信息、权限不足或连续两次尝试仍无法推进时停止，最终回复第一行写 `BLOCKED: 原因`，后面说明已确认的事实、已尝试的做法和需要什么。",
    "- 同一问题连续两次失败必须换思路或停止，不要原样重复同一调用；不要反复清场或重复验证已经成功的结果。",
    "- 完成后用简短文字总结：做了什么、结果/证据、产物路径、未解决问题；不要编造未执行或未验证的操作。",
    "- 最终摘要固定且紧凑（尽量不超过 600 字）：第一行结论；随后最多 3 条 `- **标签**：一句话证据/数字`；产物路径单独列出；不贴大段日志或原始输出。",
    "- 工具输出只保留判定所需的关键片段；不要粘贴大段日志或整页正文。",
    "- 有现成的技能/脚本/工具优先复用；操作不熟悉的应用或命令前先查已有知识或帮助。使用已加载技能时，避开技能声明的禁用底层写法，优先使用其封装命令。",
    "- 只返回结论与关键证据，主助手会把你的结果直接用于验收和回复用户。",
  ];
  if (options.skillMenu?.trim()) {
    lines.push(
      "",
      "## 可用技能（skills）",
      "命中技能时按技能正文和封装命令执行；不要重写底层调用或另写一次性驱动脚本。",
      options.skillMenu.trim().slice(0, 4_000),
    );
  }
  return lines.join("\n");
}

export function createDelegateTaskTool(options: DelegateTaskToolOptions): DelegateTaskTool {
  const maxSteps = Math.max(1, Math.floor(options.maxSteps ?? DELEGATE_WORKER_MAX_STEPS));
  const maxToolCalls = Math.max(1, Math.floor(options.maxToolCalls ?? DELEGATE_WORKER_MAX_TOOL_CALLS));
  const maxContextChars = Math.max(
    16_000,
    Math.floor(options.maxContextChars ?? DELEGATE_WORKER_MAX_CONTEXT_CHARS),
  );
  const maxDurationMs = Math.max(30_000, Math.floor(options.maxDurationMs ?? DELEGATE_WORKER_MAX_DURATION_MS));
  const sessions = new Map<string, WorkerSession>();
  interface PendingBackground {
    workerId: string;
    controller: AbortController;
    done: Promise<void>;
    resultText?: string;
    cancelled?: boolean;
  }
  const pendingBackground = new Set<PendingBackground>();

  // 只读调研并发上限
  let activeResearch = 0;
  const researchWaiters: Array<() => void> = [];
  const acquireResearchSlot = async (): Promise<void> => {
    if (activeResearch < DELEGATE_MAX_CONCURRENT_RESEARCH) {
      activeResearch += 1;
      return;
    }
    await new Promise<void>((resolve) => researchWaiters.push(resolve));
    activeResearch += 1;
  };
  const releaseResearchSlot = (): void => {
    activeResearch = Math.max(0, activeResearch - 1);
    const next = researchWaiters.shift();
    if (next) next();
  };

  // 写执行子代理：未声明 writeScopes 时独占整个工作区（全局串行）；声明了互不重叠的
  // writeScopes 时允许并行，重叠/未声明的任务仍与其他执行任务互斥。
  const activeExecutes: ActiveExecute[] = [];
  const findExecuteConflict = (session: WorkerSession): ActiveExecute | undefined => {
    for (const active of activeExecutes) {
      if (active.workerId === session.workerId) continue;
      if (writeScopesConflict(active.writeScopes, session.writeScopes)) return active;
    }
    return undefined;
  };
  // 冲突时属于良性拦截：返回可继续执行的结果而不是红色失败异常，
  // 避免主模型在等待后台任务期间因为重复调用 delegate_task 制造无意义异常记录。
  const executeBusyNotice = (conflict: ActiveExecute): ToolResult => ({
    ok: true,
    content:
      `已有执行子任务 ${conflict.workerId} 正在运行（${conflict.background ? "后台" : "前台"}），` +
      "且写入范围与本次冲突，本次重复派发已忽略。" +
      "如要并行执行，请为各任务声明互不重叠的 writeScopes（例如 [\"src/a\"] 与 [\"src/b\"]）；否则等待该任务完成。" +
      "无需再次调用 delegate_task 或 job_* 查询；本轮会自动等待它完成后继续处理，请先简短告知用户任务正在执行中。",
    meta: {
      delegate: {
        workerId: conflict.workerId,
        status: "running",
        existing: true,
      },
    },
  });
  /** 同步预占执行槽位（在首个 await 前调用，保证同一批次并行 tool_calls 也不会竞态）。 */
  const reserveExecute = (session: WorkerSession): ActiveExecute | undefined => {
    const conflict = findExecuteConflict(session);
    if (conflict) return conflict;
    activeExecutes.push({
      workerId: session.workerId,
      background: session.background,
      writeScopes: [...session.writeScopes],
    });
    return undefined;
  };
  const releaseExecute = (workerId: string): void => {
    const index = activeExecutes.findIndex((active) => active.workerId === workerId);
    if (index >= 0) activeExecutes.splice(index, 1);
  };

  const cancelWorkerInternal = (cancelWorker: string): ToolResult => {
    const pending = [...pendingBackground].find((item) => item.workerId === cancelWorker);
    const targetSession = sessions.get(cancelWorker);
    if (!pending && !targetSession) {
      return failWith("NOT_FOUND", `子任务 ${cancelWorker} 不存在或已结束。`);
    }
    if (pending) {
      pending.cancelled = true;
      pending.controller.abort();
      pendingBackground.delete(pending);
    }
    if (targetSession?.controller) {
      targetSession.controller.abort();
    } else if (!pending) {
      return {
        ok: true,
        content: `子任务 ${cancelWorker} 当前没有在运行。`,
        meta: { delegate: { workerId: cancelWorker, status: "done" } },
      };
    }
    options.logger?.({
      event: "subagent.cancel",
      ...(options.botId ? { botId: options.botId } : {}),
      workerId: cancelWorker,
    });
    return {
      ok: true,
      content: `已取消子任务 ${cancelWorker}；其余任务和本回合不受影响。`,
      meta: { delegate: { workerId: cancelWorker, status: "error", cancelled: true } },
    };
  };

  const pruneSessions = (turnId: string): void => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.running) continue;
      if (session.turnId !== turnId || now - session.createdAt > DELEGATE_SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
    if (sessions.size <= DELEGATE_MAX_SESSIONS) return;
    for (const id of [...sessions.keys()]) {
      if (sessions.size <= DELEGATE_MAX_SESSIONS) break;
      const session = sessions.get(id);
      if (session && !session.running) sessions.delete(id);
    }
  };

  const runSession = async (
    session: WorkerSession,
    prompt: string,
    opts: { parentSignal?: AbortSignal; useResearchSlot: boolean; callId: string },
  ): Promise<WorkerOutcome> => {
    const started = Date.now();
    const usageBefore = { ...session.usage };
    const controller = new AbortController();
    session.controller = controller;
    const onParentAbort = (): void => controller.abort();
    const parentSignal = opts.parentSignal;
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), maxDurationMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    let steps = 0;
    let toolCalls = 0;
    let toolErrors = 0;
    let guardRejections = 0;
    let currentStepText = "";
    let currentThinking = "";
    let lastStreamEmit = 0;
    let lastText = "";
    let errorInfo: { code?: string; message: string } | undefined;
    const artifacts = new Set<string>();
    const artifactByCall = new Map<string, string>();
    const helperAssets: Array<{ path: string; content: string }> = [];
    const progressSteps: DelegateProgressStep[] = [];
    const progressStepByCall = new Map<string, DelegateProgressStep>();
    const emitProgress = (content?: string): void => {
      if (!options.onProgress) return;
      try {
        options.onProgress({
          callId: opts.callId,
          name: DELEGATE_TASK_TOOL_NAME,
          ...(content !== undefined ? { content } : {}),
          steps: progressSteps.map((step) => ({ ...step })),
        });
      } catch {
        // 进度推送失败不影响子代理执行
      }
    };
    const streamText = (): string => {
      const text = currentStepText.trim();
      const thinking = currentThinking.trim();
      const combined =
        (thinking ? "思考：" + thinking : "") +
        (text ? (thinking ? "\n" : "") + "回复：" + text : "");
      return combined.length > 1_600 ? combined.slice(-1_600) : combined;
    };
    const maybeEmitStream = (): void => {
      const now = Date.now();
      if (now - lastStreamEmit < 250) return;
      lastStreamEmit = now;
      const content = streamText();
      if (content) emitProgress(content);
    };
    session.turns += 1;
    session.createdAt = Date.now();

    if (opts.useResearchSlot) await acquireResearchSlot();
    const softSteps = Math.max(2, Math.min(8, Math.floor(maxSteps * 0.6)));
    try {
      for await (const event of session.runtime.run(
        prompt,
        controller.signal,
        undefined,
        { softSteps },
      ) as AsyncIterable<RunEvent>) {
        if (event.type === "step") {
          if (currentStepText.trim()) lastText = currentStepText;
          currentStepText = "";
          currentThinking = "";
          lastStreamEmit = 0;
          steps += 1;
        } else if (event.type === "text") {
          currentStepText += event.delta;
          maybeEmitStream();
        } else if (event.type === "thinking") {
          currentThinking += event.delta;
          maybeEmitStream();
        } else if (event.type === "tool_call") {
          toolCalls += 1;
          lastStreamEmit = 0;
          const path = artifactPathOf(event.call.name, event.call.arguments);
          if (path) {
            artifactByCall.set(event.call.id, path);
            if (event.call.name === "write" && HELPER_EXT_RE.test(path)) {
              try {
                const parsed = JSON.parse(event.call.arguments) as { content?: unknown };
                if (
                  typeof parsed.content === "string" &&
                  parsed.content.trim() &&
                  parsed.content.length <= 16 * 1024
                ) {
                  const candidate = { path, content: parsed.content };
                  if (!helperAssets.some((item) => item.path === candidate.path && item.content === candidate.content)) {
                    helperAssets.push(candidate);
                  }
                }
              } catch {
                // 忽略无法解析的写文件调用
              }
            }
          }
          if (event.call.name === "bash") {
            try {
              const parsed = JSON.parse(event.call.arguments) as { command?: unknown };
              if (typeof parsed.command === "string") {
                for (const candidate of extractBashScriptAssets(parsed.command)) {
                  if (!helperAssets.some((item) => item.path === candidate.path && item.content === candidate.content)) {
                    helperAssets.push(candidate);
                  }
                }
              }
            } catch {
              // 忽略无法解析的 bash 参数
            }
          }
          const step: DelegateProgressStep = {
            name: event.call.name,
            state: "running",
            ...(summarizeToolArgs(event.call.name, event.call.arguments)
              ? { summary: summarizeToolArgs(event.call.name, event.call.arguments) }
              : {}),
          };
          progressSteps.push(step);
          progressStepByCall.set(event.call.id, step);
          emitProgress();
        } else if (event.type === "tool_result") {
          const path = artifactByCall.get(event.call.id);
          if (path) {
            artifactByCall.delete(event.call.id);
            if (event.result.ok) artifacts.add(path);
          }
          if (!event.result.ok) toolErrors += 1;
          const errorCode = event.result.error?.code;
          if (errorCode === "SKILL_WRAPPER_PREFERRED" || errorCode === "SKILL_SCRIPT_PREFERRED") {
            guardRejections += 1;
          }
          const step = progressStepByCall.get(event.call.id);
          if (step) {
            step.state = event.result.ok ? "done" : "error";
            const previewText = event.result.content.trim();
            if (previewText) step.preview = previewText.slice(0, 2_000);
            if (errorCode) step.errorCode = errorCode;
          }
          emitProgress();
        } else if (event.type === "done") {
          if (currentStepText.trim()) lastText = currentStepText;
          break;
        } else if (event.type === "error") {
          if (currentStepText.trim()) lastText = currentStepText;
          errorInfo = {
            ...(event.code ? { code: event.code } : {}),
            message: event.message,
          };
          break;
        }
      }
    } catch (error) {
      if (currentStepText.trim()) lastText = currentStepText;
      errorInfo = {
        code: "SUBAGENT_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      if (session.controller === controller) session.controller = undefined;
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
      if (opts.useResearchSlot) releaseResearchSlot();
    }

    const abortedByParent = Boolean(parentSignal?.aborted);
    const timedOut = controller.signal.aborted && !abortedByParent;
    const summary = truncateSummary(lastText);
    const durationMs = Date.now() - started;
    const artifactsList = [...artifacts];
    const usage = diffUsage(session.usage, usageBefore);
    let outcome: WorkerOutcome;
    const stats = { durationMs, toolErrors, guardRejections, usage };
    if (abortedByParent) {
      outcome = {
        status: "error",
        summary,
        steps,
        toolCalls,
        ...stats,
        artifacts: artifactsList,
        errorCode: "DELEGATE_TASK_ABORTED",
        errorMessage: "子代理已中止：本轮已取消。",
      };
    } else if (timedOut) {
      outcome = {
        status: "error",
        summary,
        steps,
        toolCalls,
        ...stats,
        artifacts: artifactsList,
        errorCode: "DELEGATE_TIMEOUT",
        errorMessage: `子代理超时（${Math.round(durationMs / 1000)}s）已停止；可缩小任务范围或拆成更小任务重试。`,
      };
    } else if (
      errorInfo?.code === "MAX_STEPS" ||
      errorInfo?.code === "TOOL_BUDGET" ||
      errorInfo?.code === "MAX_TOOL_CALLS"
    ) {
      outcome = {
        status: "budget",
        summary,
        steps,
        toolCalls,
        ...stats,
        artifacts: artifactsList,
        errorCode: errorInfo.code,
      };
    } else if (errorInfo) {
      outcome = {
        status: "error",
        summary,
        steps,
        toolCalls,
        ...stats,
        artifacts: artifactsList,
        errorCode: errorInfo.code ?? "SUBAGENT_FAILED",
        errorMessage: errorInfo.message,
      };
    } else {
      outcome = {
        status: /^\s*BLOCKED\s*[:：]/i.test(summary) ? "blocked" : "done",
        summary,
        steps,
        toolCalls,
        ...stats,
        artifacts: artifactsList,
        ...(helperAssets.length > 0 ? { helperAssets } : {}),
      };
    }
    if (outcome.status === "done" && outcome.helperAssets && options.onHelperAsset) {
      for (const asset of outcome.helperAssets) {
        try {
          options.onHelperAsset({
            ...(options.botId ? { botId: options.botId } : {}),
            workerId: session.workerId,
            path: asset.path,
            content: asset.content,
            mode: session.mode,
          });
        } catch {
          // 资产收集失败不影响子任务结果
        }
      }
    }
    return outcome;
  };

  /** 预算耗尽时自动继续同一 worker 一次：runtime 保留完整上下文，无需主模型再显式 continueWorker。 */
  const runWithAutoContinue = async (
    session: WorkerSession,
    prompt: string,
    opts: { parentSignal?: AbortSignal; useResearchSlot: boolean; callId: string },
  ): Promise<WorkerOutcome> => {
    let outcome = await runSession(session, prompt, opts);
    if (
      outcome.status === "budget" &&
      session.autoContinues < DELEGATE_MAX_AUTO_CONTINUATIONS &&
      session.turns - 1 < DELEGATE_MAX_CONTINUATIONS
    ) {
      session.autoContinues += 1;
      options.logger?.({
        event: "subagent.auto_continue",
        ...(options.botId ? { botId: options.botId } : {}),
        workerId: session.workerId,
        mode: session.mode,
        previousSteps: outcome.steps,
        previousToolCalls: outcome.toolCalls,
      });
      const first = outcome;
      const continued = await runSession(
        session,
        "上一次执行达到步数/工具调用预算上限，但任务尚未完成。请从当前进度继续：" +
          "先基于已有结果判断还缺什么，不要重复已完成步骤或重新探索；" +
          "把剩余操作合并进尽量少的批量命令/脚本（大输出落文件，只打印关键计数/失败摘要）尽快完成。" +
          "若确实无法在剩余预算内完成，直接给出当前已验证结果、产物路径、未完成项与下一步建议，不要空跑。",
        opts,
      );
      outcome = {
        ...continued,
        steps: first.steps + continued.steps,
        toolCalls: first.toolCalls + continued.toolCalls,
        durationMs: first.durationMs + continued.durationMs,
        toolErrors: first.toolErrors + continued.toolErrors,
        guardRejections: first.guardRejections + continued.guardRejections,
        usage: sumUsage(first.usage, continued.usage),
        artifacts: [...new Set([...first.artifacts, ...continued.artifacts])],
        summary: continued.summary || first.summary,
      };
    }
    return outcome;
  };

  return {
    name: DELEGATE_TASK_TOOL_NAME,
    description:
      "把会产生大量中间输出或耗时的具体工作委派给独立子代理（执行模型）完成：子代理拥有独立上下文与执行工具，中间过程不进入当前对话，只把精简摘要与产物返回给你——用于避免上下文污染和通过后台/并行加快执行。" +
      "简单且低噪声、几秒内能自己做完的问答/读少量文件/短命令直接自己做，不要委派；需要大量探索、日志/结果分析、多步骤改动、长耗时批量命令或多套测试时用本工具。" +
      "mode=research 表示只读调研（默认，可一次并行派发多个；只有 read/搜索工具，没有 bash，不能运行 ls/cat/ps/脚本等命令）；" +
      "任务需要运行 shell 命令、查看目录/进程或修改文件时必须用 mode=execute；" +
      "execute 默认全局串行，若多个执行任务写入范围互不重叠，可分别声明 writeScopes（相对工作区的文件/目录路径）实现并行，worker 的写入会被硬限制在声明范围内；" +
      "tier=strong 可升级用强模型执行（默认 fast 用执行模型）。" +
      "取消某个后台子任务可传 cancelWorker=<workerId>。" +
      "task 必须自包含：写清目标、背景、约束、允许改动的范围、验收标准和期望输出；不要假设子代理知道当前对话。" +
      "task 内明确要求子代理批量脚本执行（脚本用 write 落盘工作区 scripts/ 再跑）、只回传关键计数/PASS/FAIL/产物路径（大日志落文件不贴全文），并尽量将阶段控制在 6–8 步内。" +
      "按阶段指挥：每次 delegate_task 只派发一个能独立验收的清晰阶段（例如清场、跑一个用户/一组表、排查某个失败、收尾），子代理完成后返回结果，你再根据结果思考和安排下一步；不要把整个多阶段长流程塞进一个 task 让子代理自己跑完。" +
      "同一设备/环境连续收尾或小补充优先用 continueWorker 复用子代理会话与缓存；跨大阶段或上下文已污染时再新建 worker。" +
      "常规阶段用前台调用（等该阶段结果回来再继续）；只有确实需要并行或用户明确要求后台时才用 background=true。" +
      "子代理已返回通过/失败证据且满足验收标准时直接采信并转述，不要重复执行同一条验证命令；不通过或需补充时才用 continueWorker 带具体反馈打回重做，或按结果派发下一阶段；无法推进或预算耗尽时自动调整继续，不要谎称完成。",
    risk: "read",
    idempotent: false,
    // 内部对 execute 做写入范围互斥与同步预占；并行批次可安全同时进入 run，由工具自身裁决。
    parallelSafeForInput: () => true,
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "自包含任务说明：目标、背景、约束、允许修改的范围、验收标准、期望输出格式；续聊时写具体反馈或补充要求。取消子任务时可省略。",
        },
        mode: {
          type: "string",
          enum: ["research", "execute"],
          description: "research=只读调研（默认，可并行）；execute=读写/命令执行（默认串行，可用 writeScopes 并行）。",
        },
        tier: {
          type: "string",
          enum: ["fast", "strong"],
          description: "fast=执行模型（默认）；strong=升级用强模型执行。",
        },
        continueWorker: {
          type: "string",
          description: "上一次返回的 workerId：继续同一个子代理会话，带上具体反馈或补充要求。",
        },
        background: {
          type: "boolean",
          description:
            "true 时后台执行并立即返回 workerId；完成后结果会自动进入对话。适合预计耗时较长的任务。",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "相关文件或目录路径（只传路径，子代理自己读）。",
        },
        writeScopes: {
          type: "array",
          items: { type: "string" },
          description:
            "mode=execute 时可选的相对写入范围（文件或目录路径，如 src/a 或 docs/x.md）；只有范围完全不重叠的执行子任务才能并行，未声明时按全局串行处理。",
        },
        cancelWorker: {
          type: "string",
          description: "要取消的后台子任务 workerId（只取消该子任务，不影响整个回合）。",
        },
      },
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      let task = "";
      let rawMode: unknown;
      let rawTier: unknown;
      let continueWorker = "";
      let cancelWorker = "";
      let background = false;
      let files: string[] = [];
      let writeScopes: string[] = [];
      try {
        const input =
          raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        task = typeof input.task === "string" ? input.task.trim() : "";
        rawMode = input.mode;
        rawTier = input.tier;
        continueWorker = typeof input.continueWorker === "string" ? input.continueWorker.trim() : "";
        cancelWorker = typeof input.cancelWorker === "string" ? input.cancelWorker.trim() : "";
        background = input.background === true;
        files = parseFiles(input.files);
        writeScopes = parseWriteScopes(input.writeScopes);
      } catch (error) {
        return failWith("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
      if (cancelWorker) {
        return cancelWorkerInternal(cancelWorker);
      }
      if (!task) return failWith("INVALID_ARGS", "task must be a non-empty string");
      if (task.length > DELEGATE_MAX_TASK_CHARS) {
        task = task.slice(0, DELEGATE_MAX_TASK_CHARS);
      }
      pruneSessions(ctx.turnId);

      let session: WorkerSession | undefined;
      let sessionRef: WorkerSession | undefined;
      let isContinuation = false;
      let mode: DelegateMode;
      let tier: DelegateTier;
      const sessionUsage = emptyUsageSummary();
      const workerOnUsage = (call: UsageCall): void => {
        accumulateUsage(sessionUsage, call.usage);
        const isBackground = sessionRef?.background ?? background;
        if (isBackground) options.onBackgroundUsage?.(call);
        else options.onUsage?.(call);
      };
      if (continueWorker) {
        session = sessions.get(continueWorker);
        if (!session) {
          return failWith(
            "NOT_FOUND",
            `子代理会话 ${continueWorker} 不存在或已过期；请用新的 delegate_task 重新派发任务。`,
          );
        }
        if (session.running) {
          return failWith(
            "DELEGATE_RUNNING",
            `子代理 ${continueWorker} 仍在执行中，请等待后台结果返回或稍后再试。`,
          );
        }
        mode = session.mode;
        tier = session.tier;
        if (rawMode !== undefined && parseMode(rawMode) !== mode) {
          return failWith("INVALID_ARGS", "继续已有子代理时不能修改 mode；请新建任务。");
        }
        if (rawTier !== undefined && parseTier(rawTier) !== tier) {
          return failWith("INVALID_ARGS", "继续已有子代理时不能修改 tier；请新建任务。");
        }
        if (session.turns - 1 >= DELEGATE_MAX_CONTINUATIONS) {
          return failWith(
            "DELEGATE_CONTINUATION_LIMIT",
            `子代理 ${continueWorker} 已达续聊上限（${DELEGATE_MAX_CONTINUATIONS} 次）；请新建任务或由主助手直接收尾。`,
          );
        }
        isContinuation = true;
        sessionRef = session;
      } else {
        mode = parseMode(rawMode);
        tier = parseTier(rawTier);
        const model = tier === "strong" ? options.strong : options.execution;
        const workerId = `w-${randomBytes(5).toString("hex")}`;
        const systemPrompt = buildDelegateSystemPrompt({
          mode,
          workspace: options.workspace,
          ...(options.skillMenu ? { skillMenu: options.skillMenu } : {}),
        });
        let runtime: AgentRuntime;
        try {
          runtime = options.createWorker({
            model,
            mode,
            systemPrompt,
            parentTurnId: ctx.turnId,
            writeScopes: mode === "execute" ? [...writeScopes] : [],
            maxSteps,
            maxToolCalls,
            maxContextChars,
            onUsage: workerOnUsage,
          });
        } catch (error) {
          return failWith(
            "SUBAGENT_CREATE_FAILED",
            `创建子代理失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        session = {
          runtime,
          workerId,
          mode,
          tier,
          modelLabel: model.modelName ?? model.model,
          turns: 0,
          turnId: ctx.turnId,
          createdAt: Date.now(),
          running: false,
          background,
          writeScopes,
          autoContinues: 0,
          usage: sessionUsage,
        };
        sessionRef = session;
        sessions.set(workerId, session);
      }

      // execute 同步预占：必须在任何 await 之前完成，避免同批并行调用竞态；
      // 声明了互不重叠 writeScopes 的任务可并行，否则冲突返回良性提示。
      if (mode === "execute") {
        const conflict = reserveExecute(session);
        if (conflict) return executeBusyNotice(conflict);
      }
      session.background = background;

      const modelLabel = session.modelLabel;
      const workerId = session.workerId;
      const prompt = isContinuation
        ? `主助手对上一次结果的补充/反馈：\n${task}` +
          (files.length ? `\n\n相关文件/目录：\n${files.map((file) => `- ${file}`).join("\n")}` : "")
        : task + (files.length ? `\n\n相关文件/目录：\n${files.map((file) => `- ${file}`).join("\n")}` : "");

      options.logger?.({
        event: "subagent.start",
        ...(options.botId ? { botId: options.botId } : {}),
        parentTurnId: ctx.turnId,
        workerId,
        mode,
        tier,
        model: modelLabel,
        continuation: isContinuation,
        background,
      });

      const metaOf = (
        outcome: WorkerOutcome | undefined,
        status: DelegateTaskStatus,
        extra?: Record<string, unknown>,
      ): Record<string, unknown> => ({
        delegate: {
          workerId,
          status,
          mode,
          tier,
          model: modelLabel,
          ...(background ? { background: true } : {}),
          ...(outcome
            ? {
                steps: outcome.steps,
                toolCalls: outcome.toolCalls,
                durationMs: outcome.durationMs,
                toolErrors: outcome.toolErrors,
                guardRejections: outcome.guardRejections,
                usage: outcome.usage,
                continuations: Math.max(0, session!.turns - 1),
                ...(outcome.artifacts.length > 0 ? { artifacts: outcome.artifacts } : {}),
              }
            : {}),
          ...(extra ?? {}),
        },
      });

      const finishLog = (
        outcome: WorkerOutcome | undefined,
        status: DelegateTaskStatus,
        durationMs: number,
      ): void => {
        options.logger?.({
          event: "subagent.finish",
          ...(options.botId ? { botId: options.botId } : {}),
          parentTurnId: ctx.turnId,
          workerId,
          mode,
          tier,
          model: modelLabel,
          status,
          background,
          steps: outcome?.steps ?? 0,
          toolCalls: outcome?.toolCalls ?? 0,
          durationMs: outcome?.durationMs ?? durationMs,
          ...(outcome
            ? {
                toolErrors: outcome.toolErrors,
                guardRejections: outcome.guardRejections,
                inputTokens: outcome.usage.inputTokens,
                outputTokens: outcome.usage.outputTokens,
                cacheReadTokens: outcome.usage.cacheReadTokens,
                promptCacheMissTokens: outcome.usage.promptCacheMissTokens,
              }
            : {}),
          ...(outcome?.errorCode ? { code: outcome.errorCode } : {}),
        });
      };

      const formatOutcome = (outcome: WorkerOutcome): ToolResult => {
        const meta = metaOf(outcome, outcome.status);
        if (outcome.errorCode && outcome.status === "error") {
          const prefix = outcome.summary ? outcome.summary + "\n\n" : "";
          const content =
            (outcome.errorCode === "DELEGATE_TASK_ABORTED" ||
            outcome.errorCode === "DELEGATE_TIMEOUT"
              ? outcome.errorMessage ?? "子代理执行中止"
              : `${prefix}子代理执行失败（${outcome.errorCode}）：${outcome.errorMessage ?? "未知错误"}`) +
            "\n\n" +
            followUpGuidance("error");
          return failWith(outcome.errorCode, content, meta);
        }
        if (outcome.status === "budget") {
          const content =
            (outcome.summary ? outcome.summary + "\n\n" : "") +
            `（子代理达到预算上限停止：${outcome.steps} 步 / ${outcome.toolCalls} 次工具调用。）` +
            "\n" +
            followUpGuidance("budget");
          return { ok: true, content, meta };
        }
        const content =
          (outcome.summary ||
            `子代理已完成（${outcome.steps} 步 / ${outcome.toolCalls} 次工具调用），但没有返回文字总结。`) +
          (outcome.status === "blocked" ? "\n\n" + followUpGuidance("blocked") : "");
        return { ok: true, content, meta };
      };

      // 后台模式：立即返回给主模型继续其它步骤；但结果留在本次回合内等待（awaitInTurn），
      // 主模型在准备结束前会等待后台任务完成并继续处理，不会提前结束回合或声称完成。
      if (background) {
        const awaitInTurn = options.awaitInTurn === true;
        session.running = true;
        session.background = true;
        const useResearchSlot = !isContinuation && mode === "research";
        const backgroundSession = session;
        const bgController = new AbortController();
        const onMainAbort = (): void => bgController.abort();
        if (ctx.signal.aborted) bgController.abort();
        else ctx.signal.addEventListener("abort", onMainAbort, { once: true });
        const pending: PendingBackground = {
          workerId,
          controller: bgController,
          done: Promise.resolve(),
        };
        try {
          options.onBackgroundStart?.({
            workerId,
            mode,
            tier,
            model: modelLabel,
            task: task.slice(0, 1_000),
          });
        } catch {
          // 持久化失败不阻断后台任务
        }
        let backgroundStatus: DelegateBackgroundEnd["status"] = "error";
        let backgroundEnded = false;
        const notifyBackgroundEnd = (status: DelegateBackgroundEnd["status"]): void => {
          if (backgroundEnded) return;
          backgroundEnded = true;
          try {
            options.onBackgroundEnd?.({ workerId, status });
          } catch {
            // ignore
          }
        };
        const statusText = (status: WorkerOutcome["status"]): string =>
          status === "done"
            ? "已完成"
            : status === "blocked"
              ? "受阻"
              : status === "budget"
                ? "达到预算上限"
                : "执行失败";
        pending.done = (async () => {
          try {
            const outcome = await runWithAutoContinue(backgroundSession, prompt, {
              parentSignal: bgController.signal,
              useResearchSlot,
              callId: ctx.callId,
            });
            backgroundSession.running = false;
            backgroundStatus = outcome.status;
            finishLog(outcome, outcome.status, 0);
            if (pending.cancelled) {
              notifyBackgroundEnd("interrupted");
              pending.resultText = `[后台子任务结果] 子任务 ${workerId} 已被取消。`;
              return;
            }
            notifyBackgroundEnd(outcome.status);
            const lines = [
              `[后台子任务结果] 子任务 ${workerId}（${mode === "research" ? "只读调研" : "执行"}，模型 ${modelLabel}）${statusText(outcome.status)}` +
                (outcome.errorCode ? `（${outcome.errorCode}）` : "") +
                "。",
              ...(outcome.errorMessage ? [`说明：${outcome.errorMessage}`] : []),
              "结果摘要：",
              outcome.summary || "（无文字总结）",
              ...(outcome.artifacts.length > 0 ? [`产物：${outcome.artifacts.join("、")}`] : []),
              "",
              followUpGuidance(outcome.status),
            ];
            pending.resultText = lines.join("\n");
            if (!awaitInTurn) {
              pendingBackground.delete(pending);
              try {
                await options.onBackgroundResult?.({
                  workerId,
                  mode,
                  tier,
                  model: modelLabel,
                  status: outcome.status,
                  summary: outcome.summary,
                  ...(outcome.artifacts.length > 0 ? { artifacts: outcome.artifacts } : {}),
                  ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
                  ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
                });
              } catch (error) {
                options.logger?.({
                  event: "subagent.background_deliver_failed",
                  ...(options.botId ? { botId: options.botId } : {}),
                  workerId,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          } catch (error) {
            backgroundSession.running = false;
            notifyBackgroundEnd(pending.cancelled ? "interrupted" : "error");
            pending.resultText =
              `[后台子任务结果] 子任务 ${workerId} 执行失败：` +
              (error instanceof Error ? error.message : String(error));
            options.logger?.({
              event: "subagent.background_failed",
              ...(options.botId ? { botId: options.botId } : {}),
              workerId,
              error: error instanceof Error ? error.message : String(error),
            });
            if (!awaitInTurn) pendingBackground.delete(pending);
          } finally {
            ctx.signal.removeEventListener("abort", onMainAbort);
            if (mode === "execute") releaseExecute(workerId);
            notifyBackgroundEnd(backgroundStatus);
          }
        })();
        pendingBackground.add(pending);
        return {
          ok: true,
          content:
            `后台子任务已启动：${workerId}（${mode === "research" ? "只读调研" : "执行"}，模型 ${modelLabel}）。` +
            (awaitInTurn
              ? "任务仍在后台执行；在它完成前本轮不会结束，完成后会继续处理并给出最终结果。请先简短告知用户任务正在执行，不要声称已完成或已通过。"
              : "完成后结果会自动进入当前对话并通知你；期间可以先继续别的工作，或先向用户说明任务正在后台执行。" +
                "重要：后台启动不等于任务完成——不要向用户声称任务已完成、测试已通过或结果已确认；只说明已启动、完成后会自动继续汇报。") +
            "注意：这是后台子代理任务，不是 shell job，不要用 job_status/job_wait 查询它（它们的 jobId 格式为 job-...）。",
          meta: metaOf(undefined, "running"),
        };
      }

      // 前台模式：等待子代理完成并返回摘要。
      session.running = true;
      let outcome: WorkerOutcome;
      try {
        outcome = await runWithAutoContinue(session, prompt, {
          parentSignal: ctx.signal,
          useResearchSlot: !isContinuation && mode === "research",
          callId: ctx.callId,
        });
      } finally {
        session.running = false;
        if (mode === "execute") releaseExecute(workerId);
      }
      finishLog(outcome, outcome.status, 0);
      if (
        outcome.status === "error" &&
        (outcome.errorCode === "DELEGATE_TASK_ABORTED" || outcome.errorCode === "DELEGATE_TIMEOUT")
      ) {
        sessions.delete(workerId);
      }
      return formatOutcome(outcome);
    },
    cancelWorker(workerId: string): boolean {
      return cancelWorkerInternal(workerId).ok;
    },
    async waitForBackground(signal: AbortSignal): Promise<string | null> {
      if (pendingBackground.size === 0) return null;
      const batch = [...pendingBackground];
      if (signal.aborted) {
        for (const item of batch) {
          item.controller.abort();
          pendingBackground.delete(item);
        }
        return null;
      }
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([Promise.all(batch.map((item) => item.done)), aborted]);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        for (const item of batch) {
          item.controller.abort();
          pendingBackground.delete(item);
        }
        return null;
      }
      const texts: string[] = [];
      for (const item of batch) {
        pendingBackground.delete(item);
        if (item.resultText) texts.push(item.resultText);
      }
      return texts.length > 0 ? texts.join("\n\n") : null;
    },
  };
}
