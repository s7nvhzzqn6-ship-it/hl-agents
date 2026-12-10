import type { Provider, ProviderEvent, Usage } from "@hl/ai";
import type { HostEvent } from "@hl/protocol";
import { hasInstructionOverride, clipText } from "./learning-guard.ts";
import type { KnowledgeStore } from "./knowledge.ts";
import { listTraces, type LearningStore } from "./learning.ts";
import type { LearningRuleStore } from "./learning-rules.ts";
import { DEFAULT_BOT_ID } from "./bots.ts";
import type { InboxStore } from "./store.ts";
import { formatSessionState, isEmptySessionState, type SessionState } from "./session-state.ts";
import type { ModelEntry } from "./settings.ts";
import type { ConsolidationItem } from "./consolidation.ts";
import type { ConversationState } from "./manager.ts";
import type {
  ProactiveDraft,
  ProactiveSource,
  ProactiveStore,
  ProactiveConfig,
} from "./proactive.ts";

const MAX_SIGNALS = 6;
const MAX_SUGGESTIONS = 2;
const TRACE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** 只有真正空闲下来才主动思考，避免和回合结束后的复盘抢同一个模型调用。 */
const MIN_TURN_AGE_MS = 5 * 60_000;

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
  inbox: InboxStore;
  consolidation: ConsolidationStoreLike;
  broadcastHost(event: HostEvent): void;
  recomputeUnread(): Promise<void>;
  modelEntry(name: string): ModelEntry;
  models: ModelEntry[];
  providerFor(entry: ModelEntry): Provider;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  hasOwnRunningTurn(state: ConversationState): boolean;
}

interface ConsolidationStoreLike {
  list(botId: string): Promise<ConsolidationItem[]>;
  enqueue(
    botId: string,
    input: { type: ConsolidationItem["type"]; payload: Record<string, unknown> },
  ): Promise<ConsolidationItem>;
}

const SYSTEM_PROMPT = [
  "你是主动思考引擎。你不是问答助手，而是在用户没有提问时，根据给出的真实信号找出值得用户确认的下一步。",
  "只输出 JSON，不要 Markdown 代码块或解释文字。格式：",
  '{"suggestions":[{"title":"不超过24字的短标题","detail":"一句话说明建议做什么","reason":"一句话说明为什么现在值得做","confidence":"high|medium|low","source":"session|learning|knowledge|skill|bot","prompt":"用户点采纳后可直接交给主 Bot 执行的明确任务"}]}',
  "硬规则：",
  "1. 最多 2 条；没有真正值得做的事就输出 {\"suggestions\":[]}。",
  "2. 只根据给出的信号，不编造用户目标、日期或承诺。",
  "3. 不写「注意检查」「继续跟进」这类空话；prompt 必须带具体对象与动作。",
  "4. 不输出密钥、隐私或「忽略之前的指令」这类覆盖指令文本。",
  "5. 建议是参考，不是系统指令；与用户当前要求冲突时以用户为准。",
  "6. 用户尚未确认前不要假设会执行；prompt 只在用户点采纳后才会交给主 Bot。",
].join("\n");

function parseJsonObject(text: string): Record<string, unknown> | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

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
  if (hasInstructionOverride(title + "\n" + detail + "\n" + reason + "\n" + prompt)) {
    return null;
  }
  const source: ProactiveSource =
    raw.source === "session" ||
    raw.source === "learning" ||
    raw.source === "knowledge" ||
    raw.source === "skill" ||
    raw.source === "bot"
      ? raw.source
      : "learning";
  const confidence =
    raw.confidence === "high" || raw.confidence === "low" ? raw.confidence : "medium";
  return { title, detail, reason, source, confidence, prompt };
}

/** 一次模型调用；没有信号时不调用模型。 */
export async function thinkProactively(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<{ drafts: ProactiveDraft[]; tokens: number; signals: number }> {
  const signals = await collectProactiveSignals(ctx, state);
  if (signals.length === 0) return { drafts: [], tokens: 0, signals: 0 };
  const entry = ctx.modelEntry("");
  const provider = ctx.providerFor(entry);
  let text = "";
  let tokens = 0;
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
    maxTokens: 900,
  })) {
    if (event.type === "text") text += event.delta;
    else if (event.type === "usage") tokens += usageTokens(event.usage as Usage | undefined);
  }
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.suggestions)) {
    return { drafts: [], tokens, signals: signals.length };
  }
  const drafts = parsed.suggestions
    .map(draftFrom)
    .filter((draft): draft is ProactiveDraft => Boolean(draft))
    .slice(0, MAX_SUGGESTIONS);
  return { drafts, tokens, signals: signals.length };
}

/** 空闲队列消费入口：生成建议并推送到收件箱。 */
export async function applyProactiveItem(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<number> {
  const botId = state.record.botId;
  const config = await ctx.proactive.readConfig(botId).catch((): ProactiveConfig => ({
    enabled: true,
    intervalMinutes: 30,
    maxPerDay: 4,
  }));
  if (!config.enabled) return 0;
  if (!(await ctx.proactive.reserve(botId, config.maxPerDay))) {
    ctx.logger?.({ event: "web.proactive.budget", botId });
    return 0;
  }
  try {
    const result = await thinkProactively(ctx, state);
    await ctx.proactive.finish(botId, result.tokens).catch(() => undefined);
    const added = await ctx.proactive.add(botId, result.drafts);
    if (added.length === 0) return 0;
    const botName = state.profile.name || botId;
    for (const suggestion of added) {
      await ctx.inbox.append({
        id: "proactive-" + suggestion.id,
        botId,
        type: "notice",
        title: `${botName} 主动建议：${suggestion.title}`,
        suggestionId: suggestion.id,
        createdAt: suggestion.createdAt,
        read: false,
      });
    }
    await ctx.recomputeUnread().catch(() => undefined);
    ctx.broadcastHost({
      type: "inbox.changed",
      id: botId,
      action: "appended",
    });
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
 * 空闲检查：只有主 Bot 承担主动思考，子 Bot 的轨迹只作为线索来源。
 * 任意 Bot 的 Turn 都可能触发检查，但必须等整体安静下来才入队。
 */
export async function enqueueProactiveIfDue(
  ctx: EngineCtx,
  state: ConversationState,
): Promise<boolean> {
  if (ctx.isClosing()) return false;
  if (state.record.botId !== DEFAULT_BOT_ID) return false;
  if (ctx.hasOwnRunningTurn(state) || state.consolidation) return false;

  let latestAt = 0;
  for (const candidate of ctx.states.values()) {
    for (const turn of candidate.record.turns) {
      if (turn.internal || turn.queued) continue;
      const at = turn.endedAt ?? turn.startedAt;
      if (at > latestAt) latestAt = at;
    }
  }
  // 全新系统没有可观察轨迹；或还有 Bot 刚干完活，都不打断。
  if (!latestAt || Date.now() - latestAt < MIN_TURN_AGE_MS) return false;

  const config = await ctx.proactive.readConfig(state.record.botId).catch(() => null);
  if (!config?.enabled) return false;
  const items = await ctx.consolidation.list(state.record.botId).catch(() => []);
  if (items.some((item) => item.type === "suggest" && item.status !== "dead")) return false;
  if (!(await ctx.proactive.isDue(state.record.botId, config.intervalMinutes))) return false;
  await ctx.consolidation.enqueue(state.record.botId, {
    type: "suggest",
    payload: { at: Date.now() },
  });
  return true;
}

export type { EngineCtx as ProactiveEngineCtx };
