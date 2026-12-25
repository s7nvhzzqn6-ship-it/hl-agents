import { mergeUsage, ProviderError, rewriteForContentGuard } from "@hl/ai";
import type { Message, Provider, Usage } from "@hl/ai";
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
 * 自动压缩触发策略（对齐 OpenCode）：只在接近模型窗口上限时压缩，不再按消息条数、
 * 工具爆发或轮次数提前触发——那些条件会让长任务在只用了 20%~30% 窗口时就反复压缩，
 * 摘要还没积累出价值就被重写，旧任务重新执行时只能重新探索。
 * - hard_ceiling：到达窗口预留线，必须压；
 * - soft_ceiling：到达预留线约 90% 处提前压（近似 OpenCode 在阈值前约 60k tokens
 *   预生成摘要的余量），避免恰好在硬线处同步摘要导致卡顿；
 * 非 hard 触发仍保留冷却轮次，避免刚压完又连续压。
 */
export const DEFAULT_COMPACTION_POLICY = {
  softRatio: 0.9,
  softMinTurns: 2,
  cooldownTurns: 3,
  // 兼容旧调用方保留的字段，当前策略不再使用。
  softAbsChars: 320_000,
  staleTurns: 20,
  staleMinRatio: 0.25,
  toolBurstCalls: 8,
  toolBurstMinRatio: 0.3,
  toolBurstMinTurns: 1,
  manyMessages: 60,
  manyMessagesMinRatio: 0.2,
  minSoftChars: 50_000,
} as const;

export function compactionTriggerReason(
  input: CompactionTriggerInput,
  policy = DEFAULT_COMPACTION_POLICY,
): CompactionTriggerReason | null {
  const ceiling = Math.max(1, input.ceilingChars);
  if (input.usedChars >= ceiling) return "hard_ceiling";
  if (input.turnsSinceLastCompact < policy.cooldownTurns) return null;
  const softCeiling = Math.max(1, Math.floor(ceiling * policy.softRatio));
  if (input.usedChars >= softCeiling && input.turnsSinceLastCompact >= policy.softMinTurns) {
    return "soft_ceiling";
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

/** 摘要转录里单条用户/助手正文、工具参数/结果保留字符上限；超出时保留首尾关键片段。 */
const TRANSCRIPT_CLIP = 2_000;
/** 压缩到下一步时，较早轮次逐级缩短：先截工具回显，再省工具回显/截参数，再只留对话正文，最后省略。 */
const TRANSCRIPT_CLIP_SHORT = 600;

function clipEnds(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(2, max - 3);
  const head = Math.ceil(room * 0.58);
  const tail = Math.max(0, room - head);
  return text.slice(0, head) + " … " + (tail > 0 ? text.slice(-tail) : "");
}

function formatSummaryMessage(message: Message, level: number): string {
  if (level >= 4) return "";
  const content = message.content.trim();
  if (message.role === "user") {
    if (!content) return "";
    return "User: " + clip(content, level >= 3 ? TRANSCRIPT_CLIP_SHORT : TRANSCRIPT_CLIP);
  }
  if (message.role === "assistant") {
    const parts: string[] = [];
    if (content) {
      parts.push(
        "Assistant: " + clip(content, level >= 3 ? TRANSCRIPT_CLIP_SHORT : TRANSCRIPT_CLIP),
      );
    }
    if (level < 3) {
      for (const call of message.toolCalls ?? []) {
        const args =
          level < 2
            ? clipEnds(call.arguments, TRANSCRIPT_CLIP)
            : clipEnds(call.arguments, TRANSCRIPT_CLIP_SHORT);
        parts.push("Tool call: " + call.name + " " + args);
      }
    }
    return parts.join("\n");
  }
  if (message.role === "tool" && content) {
    if (level >= 3) return "";
    if (level >= 2) return "Tool result: [omitted]";
    return (
      "Tool result: " +
      clipEnds(content, level === 1 ? TRANSCRIPT_CLIP_SHORT : TRANSCRIPT_CLIP)
    );
  }
  return "";
}

/**
 * 供摘要模型阅读的对话转录：默认保留每条最多 2,000 字符（工具结果/参数保留首尾）；
 * 超出总预算时按 OpenCode 式逐级缩短较早轮次，而不是固定把所有内容砍成几百字。
 */
export function formatForSummary(messages: readonly Message[]): string {
  const exchanges: Message[][] = [];
  for (const message of messages) {
    if (message.role !== "user" && exchanges.length > 0) {
      exchanges[exchanges.length - 1]!.push(message);
    } else {
      exchanges.push([message]);
    }
  }
  if (exchanges.length === 0) return "";
  const levels = [0, 1, 2, 3, 4];
  const rendered = exchanges.map((group) =>
    levels.map((level) =>
      group
        .map((message) => formatSummaryMessage(message, level))
        .filter(Boolean)
        .join("\n"),
    ),
  );
  const chosen = exchanges.map(() => 0);
  let total = rendered.reduce((sum, versions) => sum + versions[0]!.length, 0);
  const budget = 60_000;
  for (const level of levels.slice(1)) {
    for (let index = 0; index < rendered.length && total > budget; index += 1) {
      const next = rendered[index]![level]!;
      // 最新一轮即使超长也保留其文字内容（只缩短，不整体省略）
      if (index === rendered.length - 1 && !next) continue;
      total += next.length - rendered[index]![chosen[index]!]!.length;
      chosen[index] = level;
    }
  }
  let text = rendered
    .map((versions, index) => versions[chosen[index]!] ?? "")
    .filter(Boolean)
    .join("\n");
  if (text.length <= 60_000) return text;
  // 单轮自身超长：保留首尾，避免只看到开头而丢掉最新状态。
  text =
    text.slice(0, 8_000) +
    "\n…[中间较早历史已省略]…\n" +
    text.slice(-52_000);
  return text;
}

export async function summarizeHistory(
  provider: Provider,
  model: string,
  existingSummary: string,
  head: readonly Message[],
  signal?: AbortSignal,
  mustKeep: readonly string[] = [],
  /** 摘要模型调用的 usage 回调（含命中/未命中与调用时间），供宿主记账 */
  onUsage?: (usage: Usage, at: number) => void,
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
      ? "Update the existing checkpoint in the conversation above into one consolidated summary. " +
        "PRESERVE previous information unless newer history contradicts, supersedes, resolves, or makes it stale, " +
        "ADD new progress/decisions, UPDATE Work State (move completed work from In Progress to Done) and Next Steps, " +
        "and remove items that are no longer relevant."
      : "Create the complete summary from the history above.",
    "Rules: Keep each section concise with single-line bullets. Preserve exact file paths, commands, symbols, " +
      "error strings, URLs, IDs, timestamps and user wording. Prefer short references over restating long tool output; " +
      "do not omit reusable commands, paths, state, or open issues just to shorten the summary. " +
      "Do not mention the summary process or that context was compacted.",
    contextKeepInstruction(safeKeep),
    "Return only the complete summary, with these exact sections, no preamble or template tags:\n" +
      "## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
      "## Key Decisions\n## Relevant Files\n## Next Steps\n## Critical Context",
  ]
    .filter(Boolean)
    .join("\n\n");

  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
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
            "Keep it concise but do not drop reusable commands, paths, state, or open issues to hit a word limit. " +
            "Do not mention that this is a summary. " +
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
      if (event.type === "usage") usage = mergeUsage(usage, event.usage);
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
  if (usage) onUsage?.(usage, callAt);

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
    "## Relevant Files",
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
