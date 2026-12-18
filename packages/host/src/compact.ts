import { ProviderError, rewriteForContentGuard } from "@hl/ai";
import type { Message, Provider } from "@hl/ai";
import { redactKeyword } from "@hl/harness";
import { contextKeepInstruction } from "./context-plan.ts";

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

/** 压缩后保留的原文比例（相对上下文预算） */
export const COMPACT_KEEP_RATIO = 0.1;

/**
 * 计算保留多少原文。自动压缩按预算比例；手动压缩还要按当前实际对话长度收窄，
 * 否则大预算 Bot 的 10% 可能比整段对话还长，找不到切分点而误报“太短”。
 */
export function compactKeepChars(
  contextChars: number,
  totalChars: number,
  force = false,
): number {
  const target = Math.floor(contextChars * COMPACT_KEEP_RATIO);
  if (!force) return target;
  return Math.max(2000, Math.min(target, Math.floor(totalChars * 0.25)));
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
  if (cutoff <= 0) return null;

  const head = body.slice(0, cutoff);
  const tail = body.slice(cutoff);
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
      lines.push("Tool result: " + clip(content, 240));
    }
  }
  const text = lines.join("\n");
  return text.length > 60_000 ? text.slice(-60_000) : text;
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
    "Return only the complete summary, with these exact sections:\n" +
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
            "Preserve exact file paths, function names, error messages, dates and user wording. " +
            "Drop small talk and raw tool output. Write in the language the user mostly uses. " +
            "Keep it under 800 words. Do not mention that this is a summary.",
        },
        { role: "user", content: prompt },
      ],
      tools: [],
      maxTokens: 1400,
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
  return summary;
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
  return parts.join("\n\n");
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}
