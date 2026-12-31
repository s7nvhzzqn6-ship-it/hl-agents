import { mergeUsage } from "@hl/ai";
import type { Provider, ProviderEvent, Usage } from "@hl/ai";
import type { HostEvent } from "@hl/contracts";
import { recordModelUsage, type UsageStore } from "@hl/domain-observability";
import type { ConnectorCallInput } from "@hl/domain-bots";
import { hasInstructionOverride, clipText } from "./learning-guard.ts";
import { tryParseJsonObject } from "./json.ts";
import type { KnowledgeStore } from "@hl/domain-memory";
import { listTraces, type LearningStore } from "./learning.ts";
import type { LearningRuleStore } from "./learning-rules.ts";
import { DEFAULT_BOT_ID } from "@hl/domain-bots";
import type { InboxStore } from "@hl/domain-bots";
import { formatSessionState, isEmptySessionState } from "@hl/domain-bots";
import type { ModelEntry } from "@hl/domain-bots";
import type { ConsolidationItem } from "@hl/domain-memory";
import type { ConversationState } from "@hl/domain-bots";
import { redactSecrets } from "@hl/harness";
import {
  contextWorthReviewing,
  mergeContextPlans,
  type ContextPlan,
} from "@hl/domain-memory";
import { DEFAULT_PROACTIVE_CONFIG } from "./proactive.ts";
import type {
  ProactiveDraft,
  ProactiveSource,
  ProactiveStore,
  ProactiveConfig,
} from "./proactive.ts";

const MAX_SIGNALS = 6;
const MAX_SUGGESTIONS = 2;
const TRACE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProactiveSignal {
  id: string;
  source: ProactiveSource;
  text: string;
}

interface EngineCtx {
  states: Map<string, ConversationState>;
  learning: LearningStore;
  learningRules: LearningRuleStore;
  knowledge: KnowledgeStore;
  proactive: ProactiveStore;
  usage: UsageStore;
  inbox: InboxStore;
  consolidation: ConsolidationStoreLike;
  broadcastHost(event: HostEvent): void;
  recomputeUnread(): Promise<void>;
  modelEntry(name: string): ModelEntry;
  models: ModelEntry[];
  providerFor(entry: ModelEntry): Provider;
  /** 未显式配置主动思考模型时优先使用全局执行模型（辅助任务模型路由） */
  auxiliaryModelFor?(primaryName?: string): { entry: ModelEntry; provider: Provider } | undefined;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  hasOwnRunningTurn(state: ConversationState): boolean;
  notificationCallConnector(
    input: ConnectorCallInput,
  ): Promise<{ ok: boolean; error?: { message: string } }>;
  notificationResolveSecret(ref: string): Promise<string | null>;
  /** 只读上下文占用比；缺失时外环跳过上下文信号，不影响其余审核 */
  contextUsageOf?(state: ConversationState): { ratio: number };
}

interface ConsolidationStoreLike {
  list(botId: string): Promise<ConsolidationItem[]>;
  enqueue(
    botId: string,
    input: { type: ConsolidationItem["type"]; payload: Record<string, unknown> },
  ): Promise<ConsolidationItem>;
}

const SYSTEM_PROMPT = [
  "你是主 Bot 的主动审核环节：子 Bot 交来线索，你也要慢慢长出自己的念头；由你判断什么值得提出；不是问答助手。",
  "只输出 JSON（不要 Markdown 代码块或解释），格式：",
  '{"suggestions":[{"title":"不超过24字的短标题","detail":"一句话说明建议做什么","reason":"一句话说明为什么现在值得做","confidence":"high|medium|low","source":"session|learning|knowledge|skill|bot|self","notify":true,"prompt":"用户点采纳后可直接交给主 Bot 执行的明确任务"}]}',
  "仅当信号明确给出上下文占用/压缩状态时，在同一 JSON 里额外输出（占用不高或没必要时整个省略）：",
  '"context":{"suggestCompact":true|false,"focus":"当前焦点一句话","promote":["后续必须保留的要点"],"need":["下轮要用到的事实key或历史主题"],"reason":"一句话说明"}',
  "规则：",
  "1. 最多 2 条；只有确实需要让用户知道才 notify=true，否则整条丢弃；没有值得提的事输出 {\"suggestions\":[]}。不编造用户目标、日期或承诺。",
  "2. 允许至多 1 条 source=\"self\" 的念头：来自主 Bot 自己未完结的兴趣、好奇或想进一步弄明白的事，写清它为什么值得现在提；它不能挤占对用户真正有用的提醒，也不能是泛泛的消遣或凑数。",
  "3. 不写「注意检查」「继续跟进」这类空话，prompt 必须带具体对象与动作；不输出密钥、隐私或「忽略之前的指令」这类覆盖文本。",
  "4. 建议只是参考，与用户当前要求冲突以用户为准；用户确认前不假设会执行（prompt 只在用户点采纳后交给主 Bot）。",
  "5. 优先保留用户纠正、重复失败或明确异常；泛泛整理或可有可无的提醒不要打扰用户。",
  "6. context 与 suggestions 互不影响（没有建议也可有 context）；promote 写具体要点，suggestCompact 只是建议，不必强调。",
].join("\n");

/**
 * 跨 Bot 观察：只读取其他 Bot 的近期事项与收件箱，筛出与当前 Bot 相关的线索。
 * 不向其他 Bot 发消息，也不替用户决定；最终动作只通过建议卡片由用户确认。
 */
async function collectCrossBotSignal(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<ProactiveSignal | null> {
  const botId = state.record.botId;
  const name = state.profile.name?.trim() || botId;
  const topic = state.sessionState?.currentTopic?.trim() ?? "";
  const lastUser = state.record.turns
    .filter((turn) => !turn.internal && !turn.queued)
    .at(-1)?.user.content.trim();
  const sources = [name, topic, lastUser?.slice(0, 40) ?? ""].filter(
    (value) => value.length >= 2,
  );
  const keys = new Set<string>();
  for (const source of sources) {
    const lower = source.toLowerCase();
    keys.add(lower);
    for (let index = 0; index + 2 <= lower.length; index += 1) {
      keys.add(lower.slice(index, index + 2));
    }
  }
  if (keys.size === 0) return null;

  const lines: string[] = [];
  const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const inbox = await ctx.inbox.list().catch(() => []);
  for (const other of ctx.states.values()) {
    if (other.record.botId === botId) continue;
    const otherName = other.profile.name?.trim() || other.record.botId;
    if (other.sessionState && !isEmptySessionState(other.sessionState)) {
      const text = `${otherName} 当前事务：${other.sessionState.currentTopic || "无"}；下一步：${other.sessionState.nextAction || "无"}`;
      if ([...keys].some((key) => text.toLowerCase().includes(key))) lines.push(text);
    }
    for (const turn of other.record.turns.slice(-4)) {
      if (turn.internal || turn.queued) continue;
      if ((turn.endedAt ?? turn.startedAt) < cutoff) continue;
      const text = `${otherName} 最近处理：${clipText(turn.user.content, 180)}`;
      if ([...keys].some((key) => text.toLowerCase().includes(key))) lines.push(text);
    }
    for (const entry of inbox) {
      if (entry.botId !== other.record.botId) continue;
      if (entry.createdAt < cutoff) continue;
      const text = `${otherName} 收件箱：${entry.title}`;
      if ([...keys].some((key) => text.toLowerCase().includes(key))) lines.push(text);
    }
    if (lines.length >= 4) break;
  }
  if (lines.length === 0) return null;
  return {
    id: "cross-bot",
    source: "bot",
    text: `子 Bot 近期线索（只观察，不代为执行）：${lines.slice(0, 4).join("；")}`,
  };
}

/**
 * 上下文状态信号：占用比、距上次压缩轮数、摘要长度。纯读，零模型成本。
 * 只在占用偏高或积累足够轮数时才加入，避免无谓唤醒模型（坑 1：预算冲突）。
 */
function collectContextSignal(
  ctx: EngineCtx,
  state: ConversationState,
): ProactiveSignal | null {
  if (!ctx.contextUsageOf) return null;
  let ratio = 0;
  try {
    ratio = ctx.contextUsageOf(state).ratio;
  } catch {
    return null;
  }
  // turns 会被裁剪，轮数判断用单调序号。
  const turn = state.record.contextTurnSeq ?? state.record.turns.length;
  const guard = { turn, lastCompactTurn: state.record.lastCompactTurn, ratio };
  if (!contextWorthReviewing(guard)) return null;
  const since = state.record.lastCompactTurn === undefined
    ? turn
    : turn - state.record.lastCompactTurn;
  const summaryChars = state.record.summary?.trim().length ?? 0;
  return {
    id: "context-state",
    source: "session",
    text:
      `当前上下文占用 ${Math.round(ratio * 100)}%，距上次压缩 ${since} 轮，` +
      `长期摘要 ${summaryChars} 字符。请判断是否需要建议压缩、` +
      `补充下轮要带的要点（promote）或焦点（focus）；不需要就省略 context 字段。`,
  };
}

/** 只读收集信号；任何一项失败都不影响其它信号。 */
export async function collectProactiveSignals(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<ProactiveSignal[]> {
  const botId = state.record.botId;
  const signals: ProactiveSignal[] = [];
  const session = state.sessionState;
  if (session && !isEmptySessionState(session)) {
    const text = clipText(formatSessionState(session), 1_600);
    if (text) signals.push({ id: "session", source: "session", text });
  }

  const contextSignal = collectContextSignal(ctx, state);
  if (contextSignal) signals.push(contextSignal);

  const traces = await listTraces(ctx.learning, botId, 12).catch(() => []);
  const recent = traces.filter(
    (trace) => Date.now() - (trace.endedAt ?? trace.startedAt) < TRACE_WINDOW_MS,
  );
  const failed = recent.filter(
    (trace) => trace.toolErrors > 0 || trace.signals.includes("tool_error"),
  );
  if (failed.length >= 2) {
    signals.push({
      id: "learning-errors",
      source: "learning",
      text: `近 7 天有 ${failed.length} 轮出现工具错误：${failed
        .slice(-3)
        .map((trace) => clipText(trace.user || trace.turnId, 120))
        .join("；")}`,
    });
  }
  const corrected = recent.filter(
    (trace) => trace.steerCount > 0 || trace.corrections.length > 0,
  );
  if (corrected.length > 0) {
    signals.push({
      id: "learning-corrections",
      source: "learning",
      text: `近 7 天有 ${corrected.length} 轮被用户插话或纠正：${corrected
        .slice(-3)
        .map((trace) => clipText(trace.user || trace.turnId, 120))
        .join("；")}`,
    });
  }

  const rules = await ctx.learningRules.list(botId).catch(() => []);
  const trial = rules.filter(
    (rule) =>
      rule.status === "probation" && rule.evidence >= 2 && rule.successes >= 2,
  );
  if (trial.length > 0) {
    signals.push({
      id: "learning-rules",
      source: "learning",
      text: `已有 ${trial.length} 条规则通过试用期验证但尚未写入人格，例如：${clipText(
        trial.slice(0, 2).map((rule) => rule.trigger + " → " + rule.action).join("；"),
        500,
      )}`,
    });
  }

  const crossBot = await collectCrossBotSignal(ctx, state).catch(() => null);
  if (crossBot) signals.push(crossBot);

  return signals.slice(0, MAX_SIGNALS);
}

function usageTokens(usage: Usage | undefined): number {
  if (!usage) return 0;
  return Math.max(0, usage.inputTokens + usage.outputTokens);
}

function draftFrom(value: unknown): ProactiveDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.title !== "string" ||
    typeof raw.detail !== "string" ||
    typeof raw.reason !== "string"
  ) {
    return null;
  }
  const title = raw.title.trim().slice(0, 200);
  const detail = raw.detail.trim().slice(0, 1_500);
  const reason = raw.reason.trim().slice(0, 800);
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim().slice(0, 4_000) : "";
  if (!title || !detail || !reason || !prompt) return null;
  // 主 Bot 的审核结果：明确不需要打扰用户的直接丢弃。
  if (raw.notify === false) return null;
  if (hasInstructionOverride(title + "\n" + detail + "\n" + reason + "\n" + prompt)) {
    return null;
  }
  const source: ProactiveSource =
    raw.source === "session" ||
    raw.source === "learning" ||
    raw.source === "knowledge" ||
    raw.source === "skill" ||
    raw.source === "bot" ||
    raw.source === "self"
      ? raw.source
      : "learning";
  const confidence =
    raw.confidence === "high" || raw.confidence === "low" ? raw.confidence : "medium";
  return { title, detail, reason, source, confidence, prompt };
}

/** 解析外环输出的 context 维护指令；字段做长度/注入防护，缺失字段按空处理。 */
function contextPlanFrom(value: unknown): ContextPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  // 与外环用户建议同口径：进长期上下文前先脱敏。
  const focus = typeof raw.focus === "string" ? redactSecrets(clipText(raw.focus.trim(), 400)) : "";
  const list = (key: string): string[] =>
    Array.isArray(raw[key])
      ? (raw[key] as unknown[])
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .slice(0, 8)
          .map((item) => redactSecrets(clipText(item.trim(), 160)))
      : [];
  const keep = list("promote");
  const need = list("need");
  const compact = raw.suggestCompact === true;
  if (!focus && keep.length === 0 && need.length === 0 && !compact) return null;
  // 上下文内容不经过用户建议的注入检查路径，必须自行拦截覆盖指令文本。
  const joined = [focus, ...keep, ...need].join("\n");
  if (hasInstructionOverride(joined)) return null;
  return { focus, keep, need, compact, origin: "outer" };
}

/** 一次模型调用；没有信号时不调用模型。 */
export async function thinkProactively(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<{
  drafts: ProactiveDraft[];
  contextPlan: ContextPlan | null;
  tokens: number;
  signals: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usage: Usage | undefined;
  at: number;
}> {
  const signals = await collectProactiveSignals(ctx, state);
  const empty = {
    drafts: [],
    contextPlan: null,
    tokens: 0,
    signals: 0,
    model: "",
    inputTokens: 0,
    outputTokens: 0,
    usage: undefined,
    at: 0,
  };
  if (signals.length === 0) return empty;
  // 外环思考可用独立模型（配置里指定）；空名优先使用全局执行模型，再回退全局默认。
  const config = await ctx.proactive.readConfig(state.record.botId).catch(() => null);
  const configuredModel = (config?.model ?? "").trim();
  const auxiliary = configuredModel ? undefined : ctx.auxiliaryModelFor?.(state.profile.model);
  const entry = configuredModel
    ? ctx.modelEntry(configuredModel)
    : auxiliary?.entry ?? ctx.modelEntry("");
  const provider = auxiliary?.provider ?? ctx.providerFor(entry);
  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
  for await (const event of provider.complete({
    model: entry.model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: signals
          .map((signal, index) => `${index + 1}. [${signal.source}] ${signal.text}`)
          .join("\n"),
      },
    ],
    tools: [],
    maxTokens: 1200,
  })) {
    if (event.type === "text") text += event.delta;
    else if (event.type === "usage") {
      usage = mergeUsage(usage, event.usage as Usage | undefined);
    }
  }
  const tokens = usageTokens(usage);
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const parsed = tryParseJsonObject(text);
  // context 可独立解析，不依赖 suggestions 字段是否存在。
  const contextPlan = parsed ? contextPlanFrom(parsed.context) : null;
  const drafts = parsed && Array.isArray(parsed.suggestions)
    ? parsed.suggestions
        .map(draftFrom)
        .filter((draft): draft is ProactiveDraft => Boolean(draft))
        .slice(0, MAX_SUGGESTIONS)
    : [];
  return {
    drafts,
    contextPlan,
    tokens,
    signals: signals.length,
    model: entry.name,
    inputTokens,
    outputTokens,
    usage,
    at: callAt,
  };
}

/** 空闲队列消费入口：生成建议并推送到收件箱。 */
export async function applyProactiveItem(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<number> {
  const botId = state.record.botId;
  const config = await ctx.proactive.readConfig(botId).catch((): ProactiveConfig => DEFAULT_PROACTIVE_CONFIG);
  if (!config.enabled) return 0;
  if (!(await ctx.proactive.reserve(botId, config.maxPerDay))) {
    ctx.logger?.({ event: "web.proactive.budget", botId });
    return 0;
  }
  try {
    const result = await thinkProactively(ctx, state);
    // 外环的上下文维护搭这次审核调用的便车：不额外请求模型，也不额外占预算额度。
    // 写入独立槽位，避免覆盖主环 context_manage 刚写下的计划；下一轮 turn-start 合并消费。
    if (result.contextPlan) {
      // 多次外环审核之间合并而非覆盖，避免前一次未消费的 keep/focus 被静默丢弃。
      state.outerContextPlan = mergeContextPlans(state.outerContextPlan, result.contextPlan);
      ctx.logger?.({
        event: "web.proactive.context_plan",
        botId,
        compact: result.contextPlan.compact,
        keep: result.contextPlan.keep.length,
        need: result.contextPlan.need.length,
      });
    }
    await ctx.proactive.finish(botId, result.tokens).catch(() => undefined);
    if (result.model && result.tokens > 0 && result.usage) {
      void recordModelUsage(ctx.usage, {
        at: result.at,
        botId,
        model: result.model,
        source: "proactive",
        usage: result.usage,
      });
    }
    const added = await ctx.proactive.add(botId, result.drafts);
    if (added.length === 0) return 0;
    const botName = state.profile.name || botId;
    let inboxChanged = false;
    for (const suggestion of added) {
      const title = clipText(`${botName} 主动建议：${suggestion.title}`, 120);
      const message = clipText(
        [suggestion.detail, "理由：" + suggestion.reason].filter(Boolean).join("\n"),
        2_000,
      );
      for (const channel of config.channels) {
        if (channel.type === "inbox") {
          await ctx.inbox.append({
            id: "proactive-" + suggestion.id,
            botId,
            type: "notice",
            title,
            suggestionId: suggestion.id,
            createdAt: suggestion.createdAt,
            read: false,
          });
          inboxChanged = true;
          continue;
        }
        if (channel.type === "windows") {
          ctx.broadcastHost({
            type: "proactive.notification",
            botId,
            title,
            message,
            createdAt: suggestion.createdAt,
          });
          continue;
        }
        if (!channel.connectorId || !channel.tool) continue;
        const label = `connector:${channel.connectorId}/${channel.tool}`;
        try {
          const input: Record<string, unknown> = { ...(channel.input ?? {}) };
          for (const key of channel.secrets ?? []) {
            const ref = input[key];
            if (typeof ref !== "string" || !ref.startsWith("vault://")) continue;
            const resolved = await ctx.notificationResolveSecret(ref);
            if (resolved === null) throw new Error("SECRET_RESOLUTION_FAILED: " + key);
            input[key] = resolved;
          }
          const result = await ctx.notificationCallConnector({
            connectorId: channel.connectorId,
            tool: channel.tool,
            input: { ...input, title, message },
          });
          if (!result.ok) throw new Error(result.error?.message ?? "CONNECTOR_FAILED");
          ctx.logger?.({ event: "web.proactive.notify", botId, channel: label, ok: true });
        } catch (error) {
          ctx.logger?.({
            event: "web.proactive.notify",
            botId,
            channel: label,
            ok: false,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
          });
        }
      }
    }
    if (inboxChanged) {
      await ctx.recomputeUnread().catch(() => undefined);
      ctx.broadcastHost({ type: "inbox.changed", id: botId, action: "appended" });
    }
    ctx.broadcastHost({
      type: "proactive.changed",
      id: botId,
      action: "created",
    });
    ctx.logger?.({
      event: "web.proactive.created",
      botId,
      count: added.length,
      tokens: result.tokens,
      signals: result.signals,
    });
    return added.length;
  } catch (error) {
    ctx.logger?.({
      event: "web.proactive.error",
      botId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * 主 Bot 审核入口：子 Bot 的线索可以随时送来，只要主 Bot 当前没有在跑 Turn 就入队。
 * 是否真的要打扰用户，交给主 Bot 的模型审核（notify）决定，不等固定静默期。
 */
export async function enqueueProactiveIfDue(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<boolean> {
  if (ctx.isClosing()) return false;
  if (state.record.botId !== DEFAULT_BOT_ID) return false;
  if (ctx.hasOwnRunningTurn(state) || state.consolidation) return false;
  // 任意 Bot 有在跑或排队的回合时，主动思考不进入队列。
  if (
    [...ctx.states.values()].some(
      (candidate) => ctx.hasOwnRunningTurn(candidate) || candidate.queuedTurns.length > 0,
    )
  ) {
    return false;
  }
  // 复盘状态机未清空时不抢模型调用；这是显式状态，不依赖任何时间窗口。
  if ([...ctx.states.values()].some((candidate) => candidate.learningPhases.size > 0)) {
    return false;
  }

  // 全新系统没有可观察轨迹时不凭空主动；有轨迹后不再要求固定安静时长。
  const hasTurn = [...ctx.states.values()].some((candidate) =>
    candidate.record.turns.some((turn) => !turn.internal && !turn.queued),
  );
  if (!hasTurn) return false;

  const config = await ctx.proactive.readConfig(state.record.botId).catch(() => null);
  if (!config?.enabled) return false;
  const items = await ctx.consolidation.list(state.record.botId).catch(() => []);
  if (items.some((item) => item.type === "reflect" && item.status !== "dead")) return false;
  if (items.some((item) => item.type === "suggest" && item.status !== "dead")) return false;
  if (!(await ctx.proactive.isDue(state.record.botId, config.intervalMinutes))) return false;
  await ctx.consolidation.enqueue(state.record.botId, {
    type: "suggest",
    payload: { at: Date.now() },
  });
  return true;
}

export type { EngineCtx as ProactiveEngineCtx };
