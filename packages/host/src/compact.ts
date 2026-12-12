import type { Message, Provider } from "@hl/ai";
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
  const history = formatForSummary(head);
  if (!history.trim()) return existingSummary;

  const updating = existingSummary.trim().length > 0;
  const prompt = [
    updating ? "Existing summary:\n" + existingSummary.trim() : "",
    (updating ? "New history to merge:\n" : "Conversation history:\n") + history,
    updating
      ? "Update the summary: PRESERVE existing information, ADD new progress and decisions, " +
        "UPDATE Progress (move completed items from In Progress to Done) and Next Steps. " +
        "Remove items that are no longer relevant."
      : "Create the complete summary from the history above.",
    contextKeepInstruction(mustKeep),
    "Return only the complete summary, with these exact sections:\n" +
      "## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
      "## Key Decisions\n## Next Steps\n## Critical Context",
  ]
    .filter(Boolean)
    .join("\n\n");

  let text = "";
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

  const summary = text.trim();
  if (!summary) throw new Error("summarizer returned no text");
  return summary;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}
