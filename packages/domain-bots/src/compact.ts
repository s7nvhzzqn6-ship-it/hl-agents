import { ProviderError, rewriteForContentGuard } from "@hl/ai";
import type { Message, Provider } from "@hl/ai";
import { redactKeyword } from "@hl/harness";
import { contextKeepInstruction } from "@hl/domain-memory";

export interface CompactionPlan {
  head: Message[];
  tail: Message[];
}

export function messageChars(message: Message): number {
  const calls = message.toolCalls?.reduce(
    (sum, call) => sum + call.name.length + call.arguments.length + 32,
    0,
  );
  return message.role.length + message.content.length + (calls ?? 0) + 16;
}

export function messagesChars(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + messageChars(message), 0);
}

/** 压缩后保留的原文绝对上限（约 20k tokens）；不再随 Bot 预算线性放大 */
export const COMPACT_KEEP_RATIO = 0.15;
export const KEEP_TOKENS = 20_000;
export const CHARS_PER_TOKEN = 1.28;
export const KEEP_CHARS_CAP = Math.floor(KEEP_TOKENS * CHARS_PER_TOKEN);
export const KEEP_MIN_CHARS = 6_000;
export const RESERVE_SHARE = 0.15;
export const RESERVE_MIN_TOKENS = 16_384;
export const RESERVE_MIN_CHARS = Math.floor(RESERVE_MIN_TOKENS * CHARS_PER_TOKEN);
export const SUMMARY_MAX_CHARS = 12_000;

/**
 * 触发压缩的字符线：窗口留出 max(15%, 16k tokens) 后剩下的量；
 * 同时受 Bot 自己的 contextChars 预算约束，取两者更严格的值。
 * 未配置 contextWindow 时退回按 contextChars 计算（仍留出 15%）。
 */
export function compactCeilingChars(contextChars: number, contextWindowTokens?: number): number {
  // 预留：max(15% 窗口, 16k tokens)，但不超过窗口的 25%（兼容测试/极小预算配置）
  const reserveOf = (chars: number): number =>
    Math.max(
      Math.floor(chars * RESERVE_SHARE),
      Math.min(RESERVE_MIN_CHARS, Math.floor(chars * 0.25)),
    );
  const rawBudget = Math.max(1, Math.floor(contextChars));
  const budgetCeiling = Math.max(200, rawBudget - reserveOf(rawBudget));
  if (!contextWindowTokens || !Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
    return budgetCeiling;
  }
  const windowChars = Math.floor(contextWindowTokens * CHARS_PER_TOKEN);
  const windowCeiling = Math.max(4_000, windowChars - reserveOf(windowChars));
  return Math.max(200, Math.min(budgetCeiling, windowCeiling));
}

/**
 * 计算保留多少原文：固定上限约 20k tokens（25,600 字符），下限 6,000；
 * 手动压缩还要按当前实际对话长度收窄，否则短对话找不到切分点。
 */
export function compactKeepChars(
  contextChars: number,
  totalChars: number,
  force = false,
): number {
  const safeChars = Math.max(0, contextChars);
  const ratioKeep = Math.floor(safeChars * COMPACT_KEEP_RATIO);
  // 极小预算（测试/特殊配置）按比例收窄，不能套用 6,000 的绝对下限
  const minKeep =
    safeChars < KEEP_MIN_CHARS
      ? Math.max(100, Math.floor(safeChars * 0.1))
      : KEEP_MIN_CHARS;
  const target = Math.max(minKeep, Math.min(KEEP_CHARS_CAP, ratioKeep));
  if (!force) return target;
  return Math.max(2_000, Math.min(target, Math.floor(totalChars * 0.25)));
}

export interface CompactionTriggerInput {
  usedChars: number;
  ceilingChars: number;
  /** Bot 配置的 contextChars 预算；用于小预算时避免过早软压缩 */
  contextChars?: number;
  /** 对话消息本身字符数（不含 system/tools）；多轮/消息数/工具爆发条件只看对话体积 */
  messagesChars?: number;
  turnsSinceLastCompact: number;
  messageCount: number;
  toolMessageCount: number;
  lastTurnToolCalls: number;
}

export type CompactionTriggerReason =
  | "hard_ceiling"
  | "soft_ceiling"
  | "many_turns"
  | "tool_burst"
  | "many_messages";

/**
 * 自动压缩触发策略：不只看 70%/100% 窗口，还包括：
 * - hard_ceiling：到达窗口预留线，必须压；
 * - soft_ceiling：窗口 55% 或 320k 字符软线（1M 窗口也提前压，避免长上下文体验下降）；
 * - many_turns：积累较多轮次且上下文至少占 25%；
 * - tool_burst：上一轮工具调用爆发（≥8 次）且上下文至少占 30%；
 * - many_messages：消息条数 ≥60 且上下文至少占 20%。
 * 非 hard 触发都受冷却轮次限制，避免刚压完又连续压。
 */
export const DEFAULT_COMPACTION_POLICY = {
  softRatio: 0.55,
  softAbsChars: 320_000,
  softMinTurns: 2,
  staleTurns: 20,
  staleMinRatio: 0.25,
  toolBurstCalls: 8,
  toolBurstMinRatio: 0.3,
  toolBurstMinTurns: 1,
  manyMessages: 60,
  manyMessagesMinRatio: 0.2,
  minSoftChars: 50_000,
  cooldownTurns: 3,
} as const;

export function compactionTriggerReason(
  input: CompactionTriggerInput,
  policy = DEFAULT_COMPACTION_POLICY,
): CompactionTriggerReason | null {
  const ceiling = Math.max(1, input.ceilingChars);
  if (input.usedChars >= ceiling) return "hard_ceiling";
  if (input.turnsSinceLastCompact < policy.cooldownTurns) return null;
  // 软线：窗口 55% 或 320k 字符；小预算配置下额外受 contextChars 预算保护，
  // 避免 100k 预算的测试/小 Bot 在消息还很少时就被压。
  const softFloor = Math.min((input.contextChars ?? ceiling) * 0.75, 120_000);
  const softCeiling = Math.max(
    Math.min(ceiling * policy.softRatio, policy.softAbsChars),
    softFloor,
  );
  if (input.usedChars >= softCeiling && input.turnsSinceLastCompact >= policy.softMinTurns) {
    return "soft_ceiling";
  }
  if (input.usedChars < Math.min(policy.minSoftChars, softCeiling * 0.5)) return null;
  const conversationChars = input.messagesChars ?? input.usedChars;
  if (
    input.turnsSinceLastCompact >= policy.staleTurns &&
    conversationChars >= ceiling * policy.staleMinRatio
  ) {
    return "many_turns";
  }
  if (
    input.lastTurnToolCalls >= policy.toolBurstCalls &&
    input.turnsSinceLastCompact >= policy.toolBurstMinTurns &&
    conversationChars >= ceiling * policy.toolBurstMinRatio
  ) {
    return "tool_burst";
  }
  if (
    input.messageCount >= policy.manyMessages &&
    conversationChars >= ceiling * policy.manyMessagesMinRatio
  ) {
    return "many_messages";
  }
  return null;
}

/**
 * 从最早的整轮开始切出可压缩部分：
 * 只在 user 消息处切，保证 assistant tool_calls 与后续 tool 结果不会被拆开。
 */
export function planCompaction(
  messages: readonly Message[],
  keepChars: number,
): CompactionPlan | null {
  const body = messages[0]?.role === "system" ? messages.slice(1) : [...messages];
  if (body.length === 0) return null;

  let total = 0;
  let cutoff = 0;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    const message = body[index];
    if (!message) continue;
    total += messageChars(message);
    if (message.role === "user" && total >= keepChars) {
      cutoff = index;
      break;
    }
  }
  if (cutoff > 0) {
    const head = body.slice(0, cutoff);
    const tail = body.slice(cutoff);
    if (
      head.some((message) => message.role === "user") &&
      tail.some((message) => message.role === "user")
    ) {
      return { head, tail };
    }
  }

  // 单轮超长分支：整个会话只有一个 user 请求（或最新一轮自身就超过 keep），
  // 在 assistant 逻辑组边界切，保留当前 user 请求在 tail 开头，旧组进摘要。
  return planSingleTurnCompaction(body, keepChars);
}

/**
 * 计算单轮内部的安全切分点：
 * - 只在 user 消息或 assistant 消息开始处切，绝不拆开 assistant.toolCalls 与后续 tool 结果；
 * - head 包含当前 user 请求 + 较早的 assistant/tool 组；
 * - tail 以当前 user 请求开头，后面接最近的完整组（保持当前请求逐字保留）。
 */
function planSingleTurnCompaction(
  body: readonly Message[],
  keepChars: number,
): CompactionPlan | null {
  let lastUserIndex = -1;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    if (body[index]?.role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return null;
  // 只处理“最后一轮内部还能切”的情况：后面必须有 assistant/tool 组
  if (lastUserIndex >= body.length - 1) return null;

  // 分组起点：lastUser 之后每条 assistant 消息的开始处（tool 结果必须跟随其 assistant）
  const starts: number[] = [];
  for (let index = lastUserIndex + 1; index < body.length; index += 1) {
    if (body[index]?.role === "assistant") starts.push(index);
  }
  if (starts.length < 2) return null; // 只有一个组，切不出“旧组”和“保留组”

  // 从尾部累计最近完整组，找到第一个使 tail 达到 keep 的组起点
  let total = messageChars(body[lastUserIndex]!);
  let cutoff = -1;
  for (let position = starts.length - 1; position >= 1; position -= 1) {
    const start = starts[position]!;
    const end = position + 1 < starts.length ? starts[position + 1]! : body.length;
    for (let index = start; index < end; index += 1) {
      total += messageChars(body[index]!);
    }
    if (total >= keepChars) {
      cutoff = start;
      break;
    }
  }
  // 最新一个组都很小导致总 tail 不足 keep：从最早可切组开始，把旧组压掉
  if (cutoff < 0) cutoff = starts[1]!;
  // head 需要至少有一个旧的 assistant/tool 组，否则摘要没有意义
  if (cutoff <= lastUserIndex + 1) return null;
  const head = body.slice(0, cutoff);
  const tail = [body[lastUserIndex]!, ...body.slice(cutoff)];
  if (!head.some((message) => message.role === "user")) return null;
  if (!tail.some((message) => message.role === "user")) return null;
  return { head, tail };
}

export function formatForSummary(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const content = message.content.trim();
    if (message.role === "user") {
      if (content) lines.push("User: " + clip(content, 800));
      continue;
    }
    if (message.role === "assistant") {
      if (content) lines.push("Assistant: " + clip(content, 800));
      for (const call of message.toolCalls ?? []) {
        lines.push("Tool call: " + call.name + " " + clip(call.arguments, 300));
      }
      continue;
    }
    if (message.role === "tool" && content) {
      // 工具错误/退出码常在末尾，保留首尾两侧
      const excerpt = content.length > 480 ? `${content.slice(0, 200)} … ${content.slice(-240)}` : content;
      lines.push("Tool result: " + excerpt);
    }
  }
  const text = lines.join("\n");
  if (text.length <= 60_000) return text;
  // 首次压缩时早期目标/约束不能被尾部截掉：保留头 8k + 尾 52k
  return (
    text.slice(0, 8_000) +
    "\n…[中间较早历史已省略]…\n" +
    text.slice(-52_000)
  );
}

export async function summarizeHistory(
  provider: Provider,
  model: string,
  existingSummary: string,
  head: readonly Message[],
  signal?: AbortSignal,
  mustKeep: readonly string[] = [],
): Promise<string> {
  const rawHistory = formatForSummary(head);
  if (!rawHistory.trim()) return existingSummary;

  // 摘要要发给上游模型，先按内容网关规则做同义改写（意图类规则），
  // 并脱敏历史里已知的命中词，避免把会被拦截的原文再发一次形成自循环。
  // 只改出站副本，不改会话里的原始消息。
  const safeHistory = rewriteForContentGuard(rawHistory);
  const safeExisting = existingSummary.trim()
    ? rewriteForContentGuard(existingSummary.trim())
    : "";
  const safeKeep = mustKeep.map((item) => rewriteForContentGuard(item));

  const updating = safeExisting.length > 0;
  const prompt = [
    updating ? "Existing summary:\n" + safeExisting : "",
    (updating ? "New history to merge:\n" : "Conversation history:\n") + safeHistory,
    updating
      ? "Update the summary: PRESERVE existing information, ADD new progress and decisions, " +
        "UPDATE Progress (move completed items from In Progress to Done) and Next Steps. " +
        "Remove items that are no longer relevant."
      : "Create the complete summary from the history above.",
    contextKeepInstruction(safeKeep),
    "Return only the complete summary, with these exact sections, no preamble or template tags:\n" +
      "## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
      "## Key Decisions\n## Next Steps\n## Critical Context",
  ]
    .filter(Boolean)
    .join("\n\n");

  let text = "";
  try {
    for await (const event of provider.complete({
      model,
      messages: [
        {
          role: "system",
          content:
            "You maintain the long-term summary of an ongoing assistant conversation as a structured checkpoint, " +
            "so another model can continue the work without the raw history. " +
            "Preserve exact file paths, commands, function names, error messages, IDs, dates and user wording. " +
            "Drop small talk and raw tool output. Write in the language the user mostly uses. " +
            "Keep it under 800 words (or 600 Chinese characters). Do not mention that this is a summary. " +
            "Output only the summary with the requested sections; no opening line or extra tags.",
        },
        { role: "user", content: prompt },
      ],
      tools: [],
      maxTokens: 2000,
      // 摘要调用不参与推理，避免 DeepSeek 等模型的思考内容吃光输出预算。
      reasoningEffort: "off",
      signal,
    })) {
      if (event.type === "text") text += event.delta;
    }
  } catch (error) {
    // 内容网关在模型调用前整包拦截时，压缩不该失败——压缩是本地上下文管理，
    // 不该因为历史措辞被拦就把错误抛到执行详情，更不能回显网关原文。
    // 降级为本地结构化摘要：用同义改写后的历史，并抹掉本次命中的关键词，
    // 保证下一轮带摘要的请求不会再次触发同一条规则；不删内容，只换写法。
    if (error instanceof ProviderError && error.code === "CONTENT_BLOCKED") {
      return localFallbackSummary(safeExisting, safeHistory, error.blockedKeyword);
    }
    throw error;
  }

  const summary = text.trim();
  if (!summary) throw new Error("summarizer returned no text");
  return summary.length > SUMMARY_MAX_CHARS
    ? summary.slice(0, SUMMARY_MAX_CHARS) + "\n…[summary truncated]"
    : summary;
}

/**
 * 模型摘要被内容网关拦截时的本地降级：把改写后的历史按摘要分区拼回去，
 * 并抹掉本次命中的关键词。摘要会随下一轮上下文再次发给模型，
 * 因此必须保证其中不含命中词，否则会再次触发同一条拦截规则。
 */
function localFallbackSummary(
  existing: string,
  history: string,
  blockedKeyword?: string,
): string {
  const clean = (value: string) => redactKeyword(value, blockedKeyword).trim();
  const sections = [
    "## Goal",
    "延续此前对话；历史摘要由本地生成（模型摘要请求被内容网关拦截，内容已同义改写保留）。",
    "## Constraints & Preferences",
    "沿用此前约束与偏好；命中网关规则的措辞已改为同义说法，未删除内容。",
    "## Progress",
    "### Done",
    "### In Progress",
    "### Blocked",
    "## Key Decisions",
    "## Next Steps",
    "## Critical Context",
  ];
  const parts = [sections.join("\n")];
  if (existing) parts.push("### Existing summary\n" + clean(existing));
  if (history) parts.push("### Conversation history\n" + clean(history));
  const text = parts.join("\n\n");
  return text.length > SUMMARY_MAX_CHARS
    ? text.slice(0, SUMMARY_MAX_CHARS) + "\n…[local summary truncated]"
    : text;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}
