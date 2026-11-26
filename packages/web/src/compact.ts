import type { Message, Provider } from "@hl/ai";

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
      if (content) lines.push("User: " + clip(content, 1200));
      continue;
    }
    if (message.role === "assistant") {
      if (content) lines.push("Assistant: " + clip(content, 1200));
      for (const call of message.toolCalls ?? []) {
        lines.push("Tool call: " + call.name + " " + clip(call.arguments, 300));
      }
      continue;
    }
    if (message.role === "tool" && content) {
      lines.push("Tool result: " + clip(content, 400));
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
): Promise<string> {
  const history = formatForSummary(head);
  if (!history.trim()) return existingSummary;

  const prompt = [
    existingSummary ? "Existing summary:\n" + existingSummary : "",
    "New history to merge:\n" + history,
    "Return the complete updated summary. Do not mention that this is a summary.",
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
          "You maintain the long-term summary of an ongoing assistant conversation. " +
          "Preserve user goals, preferences, decisions, constraints, file paths, important facts, " +
          "completed work and unresolved questions. Drop small talk and raw tool output. " +
          "Write in the language the user mostly uses. Keep it under 800 words.",
      },
      { role: "user", content: prompt },
    ],
    tools: [],
    maxTokens: 1200,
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
