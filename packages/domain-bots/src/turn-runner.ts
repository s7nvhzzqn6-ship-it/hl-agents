import { randomUUID } from "node:crypto";
import { cacheMissOf, cacheReadOf, mergeUsage, normalizeUsage } from "@hl/ai";
import type { ContentBlockDetail, ImageInput, Message, Usage, UsageCall } from "@hl/ai";
import type { AgentRuntime, RunEvent } from "@hl/agent-core";
import type {
  ConversationMeta,
  HostEvent,
  ServerEvent,
  StartTurnResult,
  TurnChangeView,
  TurnView,
} from "@hl/contracts";
import { errorLabelOf, finalizePlan } from "@hl/contracts";
import { redactSecrets } from "@hl/harness";
import { messagesChars } from "./compact.ts";
import { pruneIncompleteToolCalls, sanitizeBlockedText } from "./resume.ts";
import type { RetrievalCache } from "@hl/domain-memory";
import type { ConversationState } from "@hl/domain-bots";
import { resolveTurnLimits, type ExecutionPlan } from "./execution-policy.ts";
import type { LearningStore, TurnTrace } from "@hl/domain-intelligence";
import type { ConversationStore } from "./store.ts";
import {
  costOf,
  recordModelUsage,
  recordUsageCall,
  type UsagePricing,
  type UsageStore,
} from "@hl/domain-observability";
import type { DiagnosticsStore } from "@hl/domain-observability";
import { classifyErrorCode } from "@hl/domain-observability";
import type { WorkspaceChangeEntry } from "@hl/domain-memory";
import {
  applyEvent as applyEventCtx,
  type ConversationCtx,
} from "./conversation-state.ts";

/** 整条输入为 /compact 或 /压缩 时，作为命令 Turn 执行，不调用模型。 */
export function isCompactCommand(input: string): boolean {
  return /^\/(compact|压缩)$/.test(input.trim());
}

/** 整条输入为 OpenUI 演示命令时，直接流式吐出显式 OpenUI 代码块，用于展示渲染效果。 */
export function isOpenUIDemoCommand(input: string): boolean {
  return /^\/(openui|openui-demo|ui-demo|界面演示)$/i.test(input.trim());
}

const OPENUI_DEMO_BUGS = [
  {
    id: "BUG-1421",
    title: "登录页偶发 500",
    status: "待修复",
    priority: "高",
    assignee: "张三",
    createdAt: "2026-12-11",
  },
  {
    id: "BUG-1418",
    title: "导出报表缺少最后一页",
    status: "处理中",
    priority: "中",
    assignee: "李娜",
    createdAt: "2026-12-10",
  },
  {
    id: "BUG-1409",
    title: "移动端筛选器无法折叠",
    status: "已修复",
    priority: "低",
    assignee: "王强",
    createdAt: "2026-12-08",
  },
];

const OPENUI_DEMO_BUGS_JSON = JSON.stringify(OPENUI_DEMO_BUGS);

function openuiDemoTableLang(): string {
  const columns = ["ID", "标题", "状态", "优先级", "负责人", "创建时间"];
  const rows = OPENUI_DEMO_BUGS.map((bug) => [
    bug.id,
    bug.title,
    bug.status,
    bug.priority,
    bug.assignee,
    bug.createdAt,
  ]);
  const columnVars = columns.map((_, index) => `col${index}`);
  return [
    "root = Card([header, table])",
    `header = CardHeader("Bug 列表", "共 ${rows.length} 条")`,
    `table = Table([${columnVars.join(", ")}])`,
    ...columns.map(
      (column, index) =>
        `col${index} = Col(${JSON.stringify(column)}, [${rows
          .map((row) => JSON.stringify(row[index] ?? ""))
          .join(", ")}])`,
    ),
  ].join("\n");
}

const OPENUI_DEMO_TEXT = [
  "已用显式 OpenUI 代码块渲染工具返回的 bug 单（工具结果不再自动转数据列表）。",
  "每一行都来自工具结果里的 JSON 对象，不是 Markdown 表格，也不是截图。",
  "",
  "```openui",
  openuiDemoTableLang(),
  "```",
].join("\n");

/** Turn 执行需要的 BotManager 能力；不含准入和 startTurn 入口。 */
interface Ctx {
  states: Map<string, ConversationState>;
  store: ConversationStore;
  learning: LearningStore;
  usage: UsageStore;
  diagnostics: DiagnosticsStore;
  retrievalCache: RetrievalCache;
  runtimePromptMeta: WeakMap<
    AgentRuntime,
    { system: string; tools: string; systemChars: number }
  >;
  runtimeToolChars: WeakMap<AgentRuntime, number>;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
  ensureState(botId: string): Promise<ConversationState>;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: { background?: boolean; resumeQueuedTurnId?: string },
  ): Promise<StartTurnResult>;
  saveNow(state: ConversationState): Promise<void>;
  broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void;
  metaOf(state: ConversationState): ConversationMeta;
  pricingOfModel(name: string): UsagePricing | undefined;
  activeTurnOf(state: ConversationState): TurnView | null;
  activeTurnsOf(state: ConversationState): TurnView[];
  releaseTurnSlot(turnId: string): void;
  /** 释放本回合持有的 Bot 级执行权（与群聊回合串行）；未实现时忽略 */
  releaseTurnExecutionSlot?(turnId: string): void;
  flushPendingRuntime(state: ConversationState): void;
  maybeCompact(
    state: ConversationState,
    force?: boolean,
    mustKeep?: readonly string[],
  ): Promise<{ before: number; after: number; summaryChars: number } | null>;
  compactCommandEvents(
    state: ConversationState,
    input: string,
  ): AsyncGenerator<RunEvent>;
  openuiDemoEvents(
    state: ConversationState,
    input: string,
  ): AsyncGenerator<RunEvent>;
  scheduleConsolidation(state: ConversationState): void;
  enqueueConsolidation(state: ConversationState, turn: TurnView): Promise<void>;
  completeDelegationBackfill(turn: TurnView): Promise<void>;
  /** 失败时列出工作区当前改动路径，供用户核对残留产物 */
  residualFilesOf(botId: string): Promise<string[]>;
  /** 本轮开始前的工作区快照；非 Git 工作区返回 null */
  workspaceChangeBaseline(botId: string): Promise<WorkspaceChangeEntry[] | null>;
  /** 与基线对比，生成本轮改动摘要 */
  workspaceChangesSince(
    botId: string,
    baseline: WorkspaceChangeEntry[] | null,
  ): Promise<TurnChangeView | undefined>;
  contextUsageOf(state: ConversationState): import("@hl/contracts").ContextUsageView;
  afterTurnMemory(state: ConversationState, turn: TurnView): Promise<void>;
  /** 回合完成后的会话状态检查点（可选，宿主实现） */
  maybeCheckpoint?(state: ConversationState): Promise<void>;
  /** 把本轮新增原始消息追加进 Penro 风格事件日志（可选，宿主实现） */
  recordTurnContext?(
    state: ConversationState,
    turn: TurnView,
    before: readonly Message[],
    after: readonly Message[],
  ): Promise<void>;
  enqueueReflect(state: ConversationState, trace: TurnTrace): Promise<void>;
  broadcastHost(event: HostEvent): void;
}

/**
 * 把错误变成对话正文里的一句人话。所有错误码都换成中文标签，裸英文码不再直接显示；
 * 上游原文（尤其 provider 的整段 JSON、网关路径）不进正文，只由 failureContextNote
 * 写进历史、由事件日志保留，排查信息不丢。
 */
export function userFacingError(
  code: string,
  message: string,
  options: { blockedCategory?: string } = {},
): string {
  const label = errorLabelOf(code) || "执行失败";
  if (code === "PROVIDER_ERROR") {
    return `${label}：模型服务暂时无法响应，请重试；若反复出现，请检查模型配置或稍后再试。`;
  }
  // 内容审核不重复上游原文（可能带命中词），只给出安全的类别提示
  if (code === "CONTENT_BLOCKED") {
    const category = options.blockedCategory?.trim();
    return category ? `${label}（命中类别：${category}）` : label;
  }
  // 具体原因由上游给出时附上
  const detail = message.trim();
  return !detail ? label : `${label}：${detail}`;
}

/** 本轮改动摘要：文件清单 + 行数，最多列 20 个，避免把上下文塞满 */
export function turnChangesLine(changes: TurnChangeView | undefined): string {
  if (!changes) {
    return "本轮的工作区改动可能仍然存在；继续前先用 git status / ls 核对，不要假设这些文件是其他人创建的。";
  }
  if (changes.files.length === 0) {
    return "已核对工作区：本轮没有留下文件改动。";
  }
  const shown = changes.files.slice(0, 20).map((file) => {
    const mark = file.status === "added" ? "+" : file.status === "deleted" ? "-" : "~";
    const delta = file.added || file.removed ? ` (+${file.added}/-${file.removed})` : "";
    return `  ${mark} ${file.path}${delta}`;
  });
  const hidden = changes.files.length - shown.length;
  const more = hidden > 0 || changes.truncated ? `\n  …另有 ${Math.max(hidden, 0)} 个文件` : "";
  return (
    `本轮工作区改动（${changes.files.length} 个文件，+${changes.added}/-${changes.removed}）：\n` +
    shown.join("\n") +
    more
  );
}

/** 按轮落盘指标：增量 token 与上下文构成分开记录，便于定位缓存命中变化。 */
async function writeTurnMetric(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
  extra: {
    model?: string;
    httpStatus?: number;
    steps?: number;
    meta?: { system: string; tools: string };
    messages?: readonly Message[];
  } = {},
): Promise<void> {
  const usage = turn.usage;
  const meta = extra.meta ?? ctx.runtimePromptMeta.get(state.runtime);
  const runtimeMessages = extra.messages ?? state.runtime.getMessages();
  const context = ctx.contextUsageOf(state);
  const inputTokens = usage?.inputTokens ?? 0;
  const cacheReadTokens = usage ? cacheReadOf(usage) : 0;
  const cacheMissTokens = usage ? cacheMissOf(usage) : 0;
  await ctx.diagnostics.recordTurn({
    at: turn.endedAt ?? Date.now(),
    botId: turn.botId,
    turnId: turn.id,
    model: extra.model ?? state.profile.model,
    status: turn.status,
    durationMs: Math.max(0, (turn.endedAt ?? Date.now()) - turn.startedAt),
    inputTokens,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens,
    promptCacheMissTokens: cacheMissTokens,
    cacheHitRatio: inputTokens > 0 ? cacheReadTokens / inputTokens : 0,
    context: {
      system: context.breakdown.system,
      tools: context.breakdown.tools,
      messages: context.breakdown.messages,
      used: context.used,
      limit: context.limit,
    },
    messages: runtimeMessages.length,
    historyChars: messagesChars(runtimeMessages.slice(1)),
    toolCalls: turn.tools.length,
    ...(turn.tools.length > 0
      ? { toolSequence: turn.tools.map((tool) => tool.name).slice(0, 80) }
      : {}),
    ...(turn.steps !== undefined ? { steps: turn.steps } : {}),
    ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
    ...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
    ...(turn.changes
      ? {
          changes: {
            files: turn.changes.files.length,
            added: turn.changes.added,
            removed: turn.changes.removed,
          },
        }
      : {}),
    ...(meta ? { systemFingerprint: meta.system, toolsFingerprint: meta.tools } : {}),
  });
}

/**
 * 回合用量落账与归因：
 * - 每次实际模型调用（含备用模型/子代理）按自己的模型条目名与调用时间写入账本并计费；
 * - turn.usage / state.record.usage 只做汇总，不再按当前模型或结束时间重算；
 * - 兼容没有 usageCalls 的旧/第三方 runtime：退回单条记录。
 */
async function applyTurnUsage(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
  usage?: Usage,
  calls?: readonly UsageCall[],
): Promise<void> {
  const callList = (calls ?? []).filter((call) => Boolean(call?.usage));
  let aggregate: Usage | undefined;
  if (callList.length > 0) {
    aggregate = mergeUsage(...callList.map((call) => call.usage));
  } else if (usage) {
    aggregate = normalizeUsage(usage);
  }
  if (!aggregate) return;
  turn.usage = aggregate;
  state.record.usage = mergeUsage(state.record.usage, aggregate);
  // 只用主模型自己的调用判断前缀缓存冷暖（子代理/flash 调用不计入主上下文缓存）；
  // provider 不返回缓存口径时按冷处理，保留原有 70% 软压缩行为。
  const mainCalls =
    callList.length > 0
      ? callList.filter((call) => call.model === state.profile.model)
      : [];
  const lastMainUsage =
    mainCalls.length > 0
      ? mainCalls[mainCalls.length - 1]!.usage
      : callList.length === 0
        ? aggregate
        : undefined;
  if (lastMainUsage) {
    state.contextCacheWarm = cacheReadOf(lastMainUsage) > 0;
    state.contextCacheModel = state.profile.model;
  }
  if (callList.length > 0) {
    for (const call of callList) {
      await recordUsageCall(ctx.usage, { botId: turn.botId, source: "turn", call });
    }
    let cost: number | null = null;
    for (const call of callList) {
      const callCost = costOf({
        inputTokens: call.usage.inputTokens,
        outputTokens: call.usage.outputTokens,
        cacheReadTokens: call.usage.cacheReadTokens,
        promptCacheMissTokens: call.usage.promptCacheMissTokens,
        at: call.at,
        pricing: ctx.pricingOfModel(call.model),
      });
      if (callCost !== null) cost = (cost ?? 0) + callCost;
    }
    turn.cost = cost;
    return;
  }
  const at = turn.endedAt ?? Date.now();
  await recordModelUsage(ctx.usage, {
    botId: turn.botId,
    model: state.profile.model,
    source: "turn",
    usage: aggregate,
    at,
  });
  turn.cost = costOf({
    inputTokens: aggregate.inputTokens,
    outputTokens: aggregate.outputTokens,
    cacheReadTokens: aggregate.cacheReadTokens,
    promptCacheMissTokens: aggregate.promptCacheMissTokens,
    at,
    pricing: ctx.pricingOfModel(state.profile.model),
  });
}

/** 失败轮次的工具摘要：只保留次数和最后一步，避免把 33 条记录全量塞回上下文 */
function residualChangesLine(files: string[]): string {
  if (files.length === 0) return "已自动核对工作区：本轮未留下文件改动。";
  const shown = files.slice(0, 40).map((file) => `  ${file}`);
  const more = files.length > shown.length ? `\n  …另有 ${files.length - shown.length} 个文件` : "";
  return (
    `已自动核对工作区，本轮留下的文件改动（${files.length}）：\n${shown.join("\n")}${more}\n` +
    "这些文件是本轮残留，不要当成别人创建的；继续前请确认是否保留或回滚。"
  );
}

function failureContextNote(
  turn: TurnView,
  code: string,
  message: string,
  aborted: boolean,
  changes?: TurnChangeView,
  residualFiles: string[] = [],
  taskText = "",
): string {
  const counts = new Map<string, number>();
  for (const tool of turn.tools) {
    counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  }
  const toolLine = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name}×${count}`)
    .join("、");
  const recent = turn.tools.slice(-6).map((tool) => {
    const summary = (tool.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    return `- ${tool.name}${tool.state !== "done" ? `[${tool.state}]` : ""}${summary ? "：" + summary : ""}`;
  });
  const goal = taskText.replace(/\s+/g, " ").trim().slice(0, 400);
  const lines = [
    `[上一轮未完成] ${aborted ? "已中止" : "失败"}：${code}（${message}）`,
    goal ? `任务目标：${goal}` : "",
    toolLine ? `已执行工具：${toolLine}` : "",
    ...(recent.length > 0 ? ["最近步骤：", ...recent] : []),
    changes ? turnChangesLine(changes) : residualChangesLine(residualFiles),
    "继续时请从上述断点继续，必要时先核对当前状态，不要从头重做。",
  ];
  return lines.filter(Boolean).join("\n");
}

/** 内容审核命中的类别（规则名/原因），不包含命中的关键词本身 */
export function blockedCategoryLabel(detail?: ContentBlockDetail, keyword?: string): string | undefined {
  if (!detail) return undefined;
  const guardrail = detail.guardrail?.trim();
  if (guardrail) return guardrail.slice(0, 80);
  const reason = detail.reason?.trim();
  if (reason && (!keyword || !reason.includes(keyword))) return reason.slice(0, 80);
  if (detail.mode?.trim()) return `规则触发(${detail.mode.trim()})`;
  return undefined;
}

/** 被内容拦截轮次已执行的操作清单，换措辞继续时不必重复核对 */
export function completedOpsLine(turn: TurnView): string {
  const counts = new Map<string, number>();
  for (const tool of turn.tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name}×${count}`)
    .join("、");
  const last = turn.tools[turn.tools.length - 1];
  const lines = [
    summary ? `被拦轮次已完成的操作：${summary}` : "被拦轮次已完成的操作：无（拦截发生在工具执行前）",
    last ? `最后一步：${last.name} ${(last.summary ?? "").slice(0, 200)}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

function applyEvent(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
  event: RunEvent,
): void {
  applyEventCtx(ctx as unknown as ConversationCtx, state, turn, event);
}

async function appendTurnEnd(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
): Promise<void> {
  await ctx.store
    .appendLog(state.record.botId, { type: "turn.end", at: Date.now(), turn })
    .catch((error) => {
      ctx.logger?.({
        event: "web.log.error",
        botId: state.record.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

/** 轨迹落盘后入队复盘；召回命中随轨迹一起保存，供后续效果回收。 */
function recordLearning(ctx: Ctx, state: ConversationState, turn: TurnView): void {
  const lessons = state.recallByTurn.get(turn.id) ?? [];
  const rules = state.rulesByTurn.get(turn.id) ?? [];
  const preferences = state.preferencesByTurn.get(turn.id) ?? [];
  state.recallByTurn.delete(turn.id);
  state.rulesByTurn.delete(turn.id);
  state.preferencesByTurn.delete(turn.id);
  state.learningPhases.set(turn.id, "writing");
  void (async () => {
    try {
      const trace = await ctx.learning.recordTurn(state.record.botId, turn, {
        lessons,
        rules,
        preferences,
        ...(turn.forwardedBy ? { delegated: true } : {}),
      });
      if (!trace) {
        state.learningPhases.delete(turn.id);
        return;
      }
      await ctx.enqueueReflect(state, trace);
      state.learningPhases.set(turn.id, "queued");
    } catch (error) {
      // 状态机不能卡死：落盘或入队失败时移除该轮，允许后续主动思考继续。
      state.learningPhases.delete(turn.id);
      ctx.logger?.({
        event: "web.learning.trace_error",
        botId: state.record.botId,
        turnId: turn.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

async function resumeLeftoverSteer(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
): Promise<void> {
  for (const [clientTurnId, turnId] of state.steerTurns) {
    if (turnId === turn.id) state.steerTurns.delete(clientTurnId);
  }
  if (state.pendingSteer.length === 0) return;
  const leftovers = state.pendingSteer.splice(0);
  const ids = new Set(leftovers.map((message) => message.id));
  if (turn.userMessages) {
    turn.userMessages = turn.userMessages.filter((message) => !ids.has(message.id));
    if (turn.userMessages.length === 0) delete turn.userMessages;
  }
  state.record.updatedAt = new Date().toISOString();
  await ctx.saveNow(state);
  ctx.broadcast(state, (seq) => ({
    type: "conversation",
    conversation: ctx.metaOf(state),
    activeTurn: null,
    activeTurns: ctx.activeTurnsOf(state),
    lastSeq: state.seq,
    epoch: ctx.epoch,
    seq,
  }));
  const text = leftovers
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n\n");
  if (!text) return;
  setTimeout(() => {
    void ctx
      .startTurn(state.record.botId, text, "steer-" + randomUUID(), {
        background: true,
      })
      .catch((error) => {
        ctx.logger?.({
          event: "web.steer.resume.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, 0);
}

/** 当前执行轮结束后，按顺序把排队任务交给 runtime；同一 Bot 始终只有一个 run 在跑。 */
async function launchNextQueued(ctx: Ctx, state: ConversationState): Promise<void> {
  // 队首启动失败时移除它并继续尝试下一个，避免整个队列卡死
  for (;;) {
    if (state.queuedLaunching) return;
    if (
      state.record.turns.some(
        (turn) => turn.status === "running" && !turn.forwardedTo && !turn.queued,
      )
    ) {
      return;
    }
    const next = state.queuedTurns[0];
    if (!next) return;
    state.queuedLaunching = true;
    let failed = false;
    try {
      await ctx.startTurn(state.record.botId, next.text, next.clientTurnId, {
        resumeQueuedTurnId: next.turn.id,
        ...(next.forwardedBy ? { forwardedBy: next.forwardedBy } : {}),
        ...(next.silent ? { silent: true } : {}),
        ...(next.background ? { background: true } : {}),
        ...(next.kind ? { kind: next.kind } : {}),
        ...(next.taskName ? { taskName: next.taskName } : {}),
      });
    } catch (error) {
      failed = true;
      const index = state.queuedTurns.findIndex((entry) => entry.turn.id === next.turn.id);
      if (index >= 0) {
        state.queuedTurns.splice(index, 1);
        const turn = next.turn;
        turn.status = "failed";
        turn.endedAt = Date.now();
        turn.errorCode = "START_FAILED";
        delete turn.queued;
        if (turn.assistant) turn.assistant.deliveryStatus = "failed";
        state.record.clientTurns[turn.clientTurnId] = {
          turnId: turn.id,
          status: "failed",
          retryable: true,
        };
        state.record.status = state.queuedTurns.length > 0 ? "running" : "idle";
        state.record.updatedAt = new Date().toISOString();
        await ctx.saveNow(state);
        ctx.broadcast(state, (seq) => ({
          type: "turn.end",
          turnId: turn.id,
          status: "failed",
          errorCode: "START_FAILED",
          seq,
        }));
        // 排队中的委派/提及启动失败时也要回填来源，不能让它一直挂在 running 等超时。
        if (turn.forwardedBy) await ctx.completeDelegationBackfill(turn);
      }
      ctx.logger?.({
        event: "web.queued.start.error",
        botId: state.record.botId,
        error: error instanceof Error ? error.message : String(error),
      });
      // 队首已被消费（启动阶段抛错导致状态不一致），交给 onTurnEnd 或下一轮事件兜底
      if (index < 0) return;
    } finally {
      state.queuedLaunching = false;
    }
    if (!failed) return;
  }
}

/** 语音打断等场景的干净中断：保留已生成部分回复，不写失败摘要，不污染下一轮上下文。 */
async function finalizeInterruptedTurn(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
  baseMessages: Message[],
): Promise<void> {
  const partial = turn.assistant?.content?.trim() ?? "";
  turn.status = "interrupted";
  turn.endedAt = Date.now();
  delete turn.errorCode;
  delete turn.retryable;
  if (turn.assistant) {
    turn.assistant.deliveryStatus = partial ? "delivered" : "failed";
  }
  const rawUserText = turn.user.content.trim()
    ? turn.user.content
    : turn.user.attachments?.length
      ? "（本轮输入为附件：" + turn.user.attachments.map((item) => item.name).join("、") + "）"
      : "（空输入）";
  const keptMessages: Message[] = [
    ...baseMessages,
    { role: "user", content: rawUserText },
    ...(partial ? [{ role: "assistant" as const, content: partial }] : []),
  ];
  state.record.messages = keptMessages;
  state.runtime.restoreMessages(keptMessages);
  await ctx
    .recordTurnContext?.(state, turn, baseMessages, keptMessages)
    .catch(() => undefined);
  state.record.status = state.queuedTurns.length > 0 ? "running" : "idle";
  state.record.updatedAt = new Date().toISOString();
  state.record.clientTurns[turn.clientTurnId] = {
    turnId: turn.id,
    status: "interrupted",
    retryable: true,
  };
  if (state.activeTurnId === turn.id) state.activeTurnId = null;
  ctx.releaseTurnSlot(turn.id);
  ctx.flushPendingRuntime(state);
  await ctx.saveNow(state);
  await appendTurnEnd(ctx, state, turn);
  await writeTurnMetric(ctx, state, turn).catch(() => undefined);
  if (!turn.forwardedBy) recordLearning(ctx, state, turn);
  await ctx.completeDelegationBackfill(turn);
  ctx.broadcastHost({ type: "bot.changed", id: turn.botId, action: "turn.ended" });
  ctx.broadcast(state, (seq) => ({
    type: "turn.end",
    turnId: turn.id,
    status: "interrupted",
    seq,
  }));
}

async function failTurn(
  ctx: Ctx,
  state: ConversationState,
  turn: TurnView,
  baseMessages: Message[],
  code: string,
  message: string,
  retryable: boolean,
  aborted: boolean,
  blockedKeyword?: string,
  blockedDetail?: ContentBlockDetail,
  baseline: WorkspaceChangeEntry[] | null = null,
  httpStatus?: number,
): Promise<void> {
  // 统一归类：供应商 401/403、429 等状态即使没有自带 code，也落成稳定错误码再计数。
  if (code === "PROVIDER_ERROR" && httpStatus !== undefined) {
    code = classifyErrorCode(httpStatus);
  }
  // Provider 错误原文可能包含密钥特征或审核命中词，脱敏后再写入会话，
  // 避免下一轮把同一段内容发回去，形成 400 自循环。
  const safeMessage = redactSecrets(message);
  turn.status = aborted ? "aborted" : "failed";
  turn.endedAt = Date.now();
  turn.errorCode = code;
  turn.retryable = retryable;
  // 失败也要给出本轮具体改了哪些文件，而不是只留一句泛泛的提醒。
  const changes = await ctx
    .workspaceChangesSince(turn.botId, baseline)
    .catch(() => undefined);
  if (changes) turn.changes = changes;
  if (turn.assistant) turn.assistant.deliveryStatus = "failed";
  // 失败/中止不再把整轮抹掉：保留用户原话和一条失败摘要，让下一轮知道
  // 上一轮尝试过什么、工作区里可能留下了哪些产物。否则 Bot 会重复探索，
  // 甚至把上一轮自己写的文件当成别人创建的。
  const partial = turn.assistant?.content?.trim() ?? "";
  // 失败/中止后主动核对工作区残留改动，用户不必自己 ls / git status。
  // 这是只读 git 查询，失败就当没有改动，绝不让核对逻辑影响失败处理主流程。
  const residualFiles = await ctx.residualFilesOf(turn.botId).catch(() => []);
  // 内容审核拦截时，命中的内容必须从历史里抹掉，避免下一轮整包重发再次触发同一 400；
  // 但不再把整段原话和本轮进度一起删光：脱敏后保留任务目标与已完成步骤，
  // 用户换模型或直接说“继续”时能从最后一步接着做。
  const scrub =
    code === "CONTENT_BLOCKED"
      ? (text: string) => sanitizeBlockedText(text, blockedKeyword, blockedDetail)
      : (text: string) => text;
  const rawUserText = turn.user.content.trim()
    ? turn.user.content
    : turn.user.attachments?.length
      ? "（本轮输入为附件：" + turn.user.attachments.map((item) => item.name).join("、") + "）"
      : "（空输入）";
  const note = scrub(
    failureContextNote(turn, code, safeMessage, aborted, changes, residualFiles, rawUserText),
  );
  const genericUser =
    code === "CONTENT_BLOCKED"
      ? "（本轮原话命中内容审核并已脱敏移除；进度仍保留，可直接说「继续」接着做，或换一种表述补充要求。）"
      : "（空输入）";
  const userText = scrub(rawUserText).trim() ? scrub(rawUserText) : genericUser;
  // 实时进度消息：优先用本轮 runtime 已经真实执行过的步骤（含工具调用与回显），
  // 异常中断/被拦时脱敏后继续保留，而不是只留下“工具次数 + 最后一步”的简略摘要。
  const progress = pruneIncompleteToolCalls(state.runtime.snapshotMessages());
  const sanitizedProgress =
    code === "CONTENT_BLOCKED"
      ? progress.map((message) => ({
          ...message,
          content:
            message.role === "user"
              ? scrub(message.content).trim()
                ? scrub(message.content)
                : genericUser
              : scrub(message.content),
          ...(message.toolCalls
            ? {
                toolCalls: message.toolCalls.map((call) => ({
                  ...call,
                  arguments: scrub(call.arguments),
                })),
              }
            : {}),
        }))
      : progress;
  const hasTurnUser =
    sanitizedProgress.length > baseMessages.length &&
    sanitizedProgress
      .slice(baseMessages.length)
      .some((message) => message.role === "user" && message.content.trim().length > 0);
  let keptMessages: Message[] = hasTurnUser
    ? [...sanitizedProgress]
    : [
        ...(code === "CONTENT_BLOCKED"
          ? baseMessages.map((message) => ({
              ...message,
              content: scrub(message.content),
            }))
          : baseMessages),
        { role: "user", content: userText },
      ];
  const failureContent = partial ? `${scrub(partial)}\n\n${note}` : note;
  const tail = keptMessages[keptMessages.length - 1];
  if (tail?.role === "assistant" && !tail.toolCalls?.length) {
    const prior = tail.content.trim();
    keptMessages[keptMessages.length - 1] = {
      ...tail,
      content: prior.includes("[上一轮未完成]")
        ? prior
        : prior
          ? `${prior}\n\n${failureContent}`
          : failureContent,
    };
  } else {
    keptMessages.push({ role: "assistant", content: failureContent });
  }
  // 没有收尾总结时也给界面一个可读说明，避免只显示“（无回复）”和错误码。
  // 上游原始错误不进对话正文，只留在日志和上面的历史摘要里供排查。
  if (!partial && turn.assistant) {
    const shown = userFacingError(
      code,
      safeMessage,
      code === "CONTENT_BLOCKED"
        ? { blockedCategory: blockedCategoryLabel(blockedDetail, blockedKeyword) }
        : {},
    );
    const base =
      code === "CONTENT_BLOCKED"
        ? `本轮未完成：${shown}\n\n${completedOpsLine(turn)}\n\n${
            blockedKeyword
              ? "命中的词已从会话历史中清除，任务目标与已完成步骤进度已保留；换模型或直接说「继续」即可接着做。"
              : "命中内容已脱敏，任务目标与已完成步骤进度已保留；换模型或直接说「继续」即可接着做。"
          }`
        : `本轮未完成：${shown}`;
    // 内容拦截场景下残留文件本来就不该出现，避免把敏感路径显示给用户
    turn.assistant.content =
      code === "CONTENT_BLOCKED"
        ? base
        : `${base}\n\n${changes ? turnChangesLine(changes) : residualChangesLine(residualFiles)}`;
  }
  state.record.messages = keptMessages;
  state.runtime.restoreMessages(keptMessages);
  await ctx
    .recordTurnContext?.(state, turn, baseMessages, keptMessages)
    .catch(() => undefined);
  state.record.status = state.queuedTurns.length > 0 ? "running" : aborted ? "interrupted" : "failed";
  state.record.updatedAt = new Date().toISOString();
  state.record.clientTurns[turn.clientTurnId] = {
    turnId: turn.id,
    status: turn.status,
    retryable,
  };
  state.activeTurnId = null;
  ctx.releaseTurnSlot(turn.id);
  // keptMessages 已经写回当前实例；挂起的重建要基于这份消息，而不是失败前的半截上下文。
  ctx.flushPendingRuntime(state);
  await ctx.saveNow(state);
  if (code === "CONTENT_BLOCKED" && blockedKeyword) {
    await ctx.store.redactLogKeyword(turn.botId, blockedKeyword).catch(() => undefined);
  }
  await appendTurnEnd(ctx, state, turn);
  await writeTurnMetric(ctx, state, turn, {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  }).catch(() => undefined);
  if (!aborted) {
    void ctx.diagnostics.recordError({
      at: turn.endedAt ?? Date.now(),
      botId: turn.botId,
      turnId: turn.id,
      code,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      retryable,
      message: safeMessage.slice(0, 500),
    });
  }
  if (!turn.forwardedBy) recordLearning(ctx, state, turn);
  if (aborted) {
    void ctx.learning
      .feedback(state.record.botId, { turnId: turn.id, type: "aborted", code })
      .catch(() => undefined);
  }
  await ctx.completeDelegationBackfill(turn);
  ctx.broadcastHost({
    type: "bot.changed",
    id: turn.botId,
    action: "turn.ended",
  });
  ctx.broadcast(state, (seq) => ({
    type: "turn.end",
    turnId: turn.id,
    status: turn.status,
    errorCode: code,
    seq,
  }));
  if (!aborted) {
    // 拦截详情只写宿主日志，便于排查到底哪个词/规则触发；不进会话，也不回传模型
    ctx.logger?.({
      event: "web.turn.error",
      botId: state.record.botId,
      turnId: turn.id,
      code,
      message,
      ...(blockedKeyword ? { blockedKeyword } : {}),
      ...(blockedDetail?.guardrail ? { blockedGuardrail: blockedDetail.guardrail } : {}),
      ...(blockedDetail?.mode ? { blockedGuardrailMode: blockedDetail.mode } : {}),
      ...(blockedDetail?.reason ? { blockedReason: blockedDetail.reason } : {}),
    });
  }
}

export const turnRunner = {
  /** 把异步事件写入目标 Bot 会话；忙时走 steer 队列，空闲时只记入上下文。 */
  async deliverAsyncNote(
    this: Ctx,
    botId: string,
    content: string,
    triggerPrompt: string,
    logContext: Record<string, unknown> = {},
  ): Promise<void> {
    const state =
      this.states.get(botId) ?? (await this.ensureState(botId).catch(() => null));
    if (!state) return;
    const eventContent = "[ASYNC_EVENT]\n" + content;
    if (state.activeTurnId) {
      // 目标正在和用户对话：写入 runtime 与落库，但不新开 Turn、不阻塞沟通。
      state.runtime.appendContextMessage({ role: "user", content: eventContent });
      state.record.messages.push({ role: "user", content: eventContent });
      state.record.updatedAt = new Date().toISOString();
      await this.saveNow(state);
      this.broadcast(state, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(state),
        activeTurn: this.activeTurnOf(state),
        activeTurns: this.activeTurnsOf(state),
        lastSeq: seq,
        seq,
        epoch: this.epoch,
      }));
      return;
    }
    state.runtime.appendContextMessage({ role: "user", content: eventContent });
    state.record.messages.push({ role: "user", content: eventContent });
    state.record.updatedAt = new Date().toISOString();
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(state),
      activeTurn: null,
      activeTurns: this.activeTurnsOf(state),
      lastSeq: seq,
      seq,
      epoch: this.epoch,
    }));
    // 不自动开启新的主 Bot Turn：结果只作为事件进入会话，等下一次用户对话时转告，
    // 避免打扰用户当前沟通。triggerPrompt/logContext 保留给未来可配置的主动转告策略。
    void triggerPrompt;
    void logContext;
  },

  /** /compact 命令 Turn：不调用模型，把压缩结果作为 Bot 回复发回对话。 */
  async *compactCommandEvents(
    this: Ctx,
    state: ConversationState,
    input: string,
  ): AsyncGenerator<RunEvent> {
    const text = input.trim();
    const userMessage: Message = { role: "user", content: text };
    state.runtime.appendContextMessage(userMessage);
    state.record.messages.push(userMessage);
    try {
      const result = await this.maybeCompact(state, true);
      if (result) state.compactedThisTurn = true;
      const saved = result && result.before > 0
        ? Math.round((1 - result.after / result.before) * 100)
        : 0;
      const content = result
        ? `上下文已压缩：${(result.before / 1000).toFixed(0)}k → ${(result.after / 1000).toFixed(0)}k 字符，释放 ${saved}%。`
        : "当前上下文太短，无需压缩。";
      state.runtime.appendContextMessage({ role: "assistant", content });
      yield { type: "text", delta: content };
      yield { type: "done", stopReason: "end" };
    } catch (error) {
      // 不回显上游原文（可能含内容网关命中的措辞或密钥），只给安全的类别文案。
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
      const message = redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      yield {
        type: "text",
        delta: `压缩失败：${userFacingError(code, message)}`,
      };
      yield { type: "done", stopReason: "error" };
    }
  },

  /** OpenUI 演示 Turn：先输出工具结果，再用显式 ```openui 代码块渲染数据列表。 */
  async *openuiDemoEvents(
    this: Ctx,
    state: ConversationState,
    input: string,
  ): AsyncGenerator<RunEvent> {
    const text = input.trim();
    state.runtime.appendContextMessage({ role: "user", content: text });
    state.record.messages.push({ role: "user", content: text });
    const call = { id: "openui-demo-" + randomUUID(), name: "bug_list", arguments: "{}" };
    yield { type: "tool_call", call };
    yield { type: "tool_result", call, result: { ok: true, content: OPENUI_DEMO_BUGS_JSON } };
    let offset = 0;
    while (offset < OPENUI_DEMO_TEXT.length) {
      const size = 32;
      yield { type: "text", delta: OPENUI_DEMO_TEXT.slice(offset, offset + size) };
      offset += size;
      await new Promise((resolve) => setTimeout(resolve, 12));
    }
    yield { type: "done", stopReason: "end" };
  },

  async runTurn(
    this: Ctx,
    state: ConversationState,
    turn: TurnView,
    input: string,
    baseMessages: Message[],
    controller: AbortController,
    images: ImageInput[] = [],
    executionPlan?: ExecutionPlan,
    videos: import("@hl/ai").VideoInput[] = [],
  ): Promise<void> {
    // 基线与本轮并行采集：git status 不应拖慢模型首包，也不该让并发的定时任务误判 BOT_BUSY。
    // 真实模型的首轮往返远慢于本地 git 查询，通常能在任何写文件工具之前拿到基线。
    const workspaceBaselinePromise = this.workspaceChangeBaseline(turn.botId).catch(() => null);
    let terminal = false;
    const cleanInterrupted = (): boolean =>
      controller.signal.aborted && state.cleanInterruptTurnId === turn.id;
    try {
      const turnLimits = resolveTurnLimits(state.profile);
      const runOptions =
        executionPlan?.mode === "direct"
          ? { mode: "direct" as const }
          : {
              mode: "task" as const,
              // 步数/工具调用硬上限只跟 Bot 配置，不用执行路由的固定预算覆盖配置
              maxSteps: turnLimits.maxSteps,
              maxToolCalls: turnLimits.maxToolCalls,
              ...(executionPlan ? { softSteps: turnLimits.softSteps } : {}),
              ...(executionPlan?.allowedTools
                ? { allowedTools: executionPlan.allowedTools }
                : {}),
            };
      const events = isCompactCommand(input)
        ? this.compactCommandEvents(state, input)
        : isOpenUIDemoCommand(input)
          ? this.openuiDemoEvents(state, input)
          : state.runtime.run(input, controller.signal, images, {
              ...runOptions,
              ...(videos.length > 0 ? { videos } : {}),
            });
      for await (const event of events) {
        if (event.type === "tool_call") {
          await this.store
            .writeToolArgs(turn.botId, event.call.id, event.call.arguments)
            .catch(() => undefined);
        }
        if (
          event.type === "tool_result" &&
          event.result.content &&
          event.result.meta?.archived !== true
        ) {
          await this.store
            .writeToolOutput(turn.botId, event.call.id, event.result.content)
            .catch(() => undefined);
        }
        applyEvent(this, state, turn, event);
        // 上下文预算实时刷新：每次模型轮次/工具调用变化后广播最新用量，输入框无需等回合结束
        if (
          event.type === "step" ||
          event.type === "tool_call" ||
          event.type === "tool_result" ||
          event.type === "done"
        ) {
          const contextUsage = this.contextUsageOf(state);
          this.broadcast(state, (seq) => ({ type: "context.usage", contextUsage, seq }));
        }
        // 每一步都同步当前 runtime 消息到会话记录（applyEvent 已安排 1s 内落盘），
        // 这样长任务中途被拦、被中止或进程重启时，已完成步骤和工具回显不会丢。
        if (event.type === "step" || event.type === "tool_call" || event.type === "tool_result") {
          state.record.messages = state.runtime.snapshotMessages();
        }
        if (event.type === "done") {
          terminal = true;
          if (turn.assistant) turn.assistant.deliveryStatus = "delivered";
          await applyTurnUsage(this, state, turn, event.usage, event.usageCalls);
          const usage = turn.usage;
          const meta = this.runtimePromptMeta.get(state.runtime);
          const runtimeMessages = state.runtime.getMessages();
          this.logger?.({
            event: "web.request.context",
            botId: state.record.botId,
            turnId: turn.id,
            systemChars: meta?.systemChars ?? 0,
            dynamicChars: state.runtime.contextOverheadChars(),
            toolsChars: this.runtimeToolChars.get(state.runtime) ?? 0,
            historyChars: messagesChars(runtimeMessages.slice(1)),
            messages: runtimeMessages.length,
            systemFingerprint: meta?.system ?? "",
            toolsFingerprint: meta?.tools ?? "",
            cacheReadTokens: usage ? cacheReadOf(usage) : 0,
            promptCacheMissTokens: usage ? cacheMissOf(usage) : 0,
            cacheHitRatio:
              usage && usage.inputTokens > 0
                ? cacheReadOf(usage) / usage.inputTokens
                : 0,
          });
          const finishedPlan = finalizePlan(turn.plan);
          if (finishedPlan) turn.plan = finishedPlan;
          state.record.messages = state.runtime.snapshotMessages();
          // 追加式事件日志先记录本轮原始消息，旧窗口压缩/投影只影响读模型，不再丢失原文。
          await this.recordTurnContext?.(
            state,
            turn,
            baseMessages,
            state.record.messages,
          ).catch(() => undefined);
          // 维护操作放在模型回合完成之后；委派轮/直接回答/本回合刚压缩过不触发额外隐藏模型调用。
          if (!turn.forwardedBy && executionPlan?.mode !== "direct" && !state.compactedThisTurn) {
            await this.maybeCheckpoint?.(state).catch(() => undefined);
          }
          state.compactedThisTurn = false;
          this.retrievalCache.invalidate();
          // 在线只落待整合队列；提升事实与情景写入交给空闲 Worker。
          // 委派/后台 Turn（forwardedBy）不进入目标 Bot 的长期记忆/学习/知识整理。
          if (!turn.forwardedBy) await this.enqueueConsolidation(state, turn);
          turn.status = "done";
          turn.endedAt = Date.now();
          state.record.status = state.queuedTurns.length > 0 ? "running" : "idle";
          state.record.updatedAt = new Date().toISOString();
          state.record.clientTurns[turn.clientTurnId] = { turnId: turn.id, status: "done" };
          state.activeTurnId = null;
          this.releaseTurnSlot(turn.id);
          // 先按跑完的实例换上挂起的 runtime，再落盘；观察者在这次让出之后就能看到新实例。
          this.flushPendingRuntime(state);
          // 完成态和 runtime 重建都已同步生效，之后再做 git 差分：
          // 既不会让快照看到中间态，也不会在被调度器判定为「仍在运行」。
          const workspaceBaseline = await workspaceBaselinePromise;
          const changes = await this.workspaceChangesSince(turn.botId, workspaceBaseline).catch(
            () => undefined,
          );
          if (changes) turn.changes = changes;
          await this.saveNow(state);
          // 不再做后台摘要预热：常规折叠由任务模型按收益判断，避免额外隐藏模型调用。
          if (!turn.forwardedBy) this.scheduleConsolidation(state);
          await appendTurnEnd(this, state, turn);
          await writeTurnMetric(this, state, turn, {
            meta,
            messages: runtimeMessages,
          }).catch(() => undefined);
          if (!turn.forwardedBy || state.profile.learnFromDelegation !== false) recordLearning(this, state, turn);
          await this.completeDelegationBackfill(turn);
          // Bot 可能在本 Turn 中更新了记忆文件
          if (!turn.forwardedBy) await this.afterTurnMemory(state, turn);
          this.broadcastHost({
            type: "bot.changed",
            id: turn.botId,
            action: "turn.ended",
          });
          this.broadcast(state, (seq) => ({
            type: "turn.end",
            turnId: turn.id,
            status: "done",
            plan: turn.plan,
            usage,
            cost: turn.cost,
            seq,
          }));
          return;
        }
        if (event.type === "error") {
          terminal = true;
          if (event.usage || event.usageCalls?.length) {
            await applyTurnUsage(this, state, turn, event.usage, event.usageCalls);
          }
          if (cleanInterrupted()) {
            await finalizeInterruptedTurn(this, state, turn, baseMessages);
            return;
          }
          await failTurn(
            this,
            state,
            turn,
            baseMessages,
            event.code ?? "PROVIDER_ERROR",
            event.message,
            event.retryable ?? false,
            controller.signal.aborted,
            event.blockedKeyword,
            event.blockedDetail,
            await workspaceBaselinePromise,
            event.httpStatus,
          );
          return;
        }
      }
      if (!terminal) {
        if (cleanInterrupted()) {
          await finalizeInterruptedTurn(this, state, turn, baseMessages);
          return;
        }
        await failTurn(
          this,
          state,
          turn,
          baseMessages,
          "INTERNAL",
          "turn ended without a terminal event",
          false,
          controller.signal.aborted,
          undefined,
          undefined,
          await workspaceBaselinePromise,
        );
      }
    } catch (error) {
      if (cleanInterrupted()) {
        await finalizeInterruptedTurn(this, state, turn, baseMessages);
        return;
      }
      await failTurn(
        this,
        state,
        turn,
        baseMessages,
        controller.signal.aborted ? "ABORTED" : "INTERNAL",
        error instanceof Error ? error.message : String(error),
        false,
        controller.signal.aborted,
        undefined,
        undefined,
        await workspaceBaselinePromise,
      );
    } finally {
      if (state.cleanInterruptTurnId === turn.id) state.cleanInterruptTurnId = null;
      if (state.contextActiveTurnId === turn.id) state.contextActiveTurnId = undefined;
      if (state.activeTurnId === turn.id) state.activeTurnId = null;
      this.releaseTurnSlot(turn.id);
      // 先归还 Bot 执行权，再启动下一个排队回合（否则排队回合会一直等执行权）。
      this.releaseTurnExecutionSlot?.(turn.id);
      state.activeController = null;
      state.activeRun = null;
      // 成功/失败路径已经刷过一次；这里兜住中途抛错、挂起重建还没应用的情况。
      // 插话续跑必须看到换过的 runtime，否则新 Turn 仍绑在旧配置上。
      this.flushPendingRuntime(state);
      await resumeLeftoverSteer(this, state, turn);
      await launchNextQueued(this, state);
    }
  },

  async appendTurnEnd(
    this: Ctx,
    state: ConversationState,
    turn: TurnView,
  ): Promise<void> {
    await appendTurnEnd(this, state, turn);
  },
};

export type TurnRunner = {
  [K in keyof typeof turnRunner]: (
    ...args: Parameters<(typeof turnRunner)[K]>
  ) => ReturnType<(typeof turnRunner)[K]>;
};
