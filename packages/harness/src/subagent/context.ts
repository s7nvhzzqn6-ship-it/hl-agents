import type { Message } from "@hl/ai";

/**
 * Worker 本地上下文压缩：
 * - 只在对话字符数超过预算 70% 时触发，正常短任务完全不动历史；
 * - 保留第一条任务说明与最近一段原文，把较早的大工具输出/脚本参数折叠成短摘要；
 * - 不改消息角色与 toolCall/tool 配对，避免破坏 Provider 协议；
 * - 纯本地裁剪，不调用模型，不影响主模型的前缀缓存。
 */
export const WORKER_CONTEXT_COMPACT_TRIGGER_RATIO = 0.7;
export const WORKER_CONTEXT_KEEP_RATIO = 0.45;

export interface WorkerContextCompaction {
  messages: Message[];
  beforeChars: number;
  afterChars: number;
  compressedMessages: number;
}

function messageChars(message: Message): number {
  let total = typeof message.content === "string" ? message.content.length : 0;
  if (message.toolCalls) {
    for (const call of message.toolCalls) {
      total += call.name.length + call.id.length + (call.arguments?.length ?? 0);
    }
  }
  if (message.toolCallId) total += message.toolCallId.length;
  return total;
}

function truncateText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const marker = `\n…[已压缩，原文 ${text.length} 字符]`;
  const head = Math.max(0, cap - marker.length);
  return text.slice(0, head) + marker;
}

function compactArguments(args: string, cap: number): string {
  if (args.length <= cap) return args;
  const preview = args.slice(0, Math.max(0, cap - 64));
  return JSON.stringify({ _compacted: true, preview });
}

export function compactWorkerContextMessages(
  messages: readonly Message[],
  budgetChars: number,
): WorkerContextCompaction | null {
  const nonSystem = messages.filter((message) => message.role !== "system");
  if (nonSystem.length === 0) return null;
  const budget = Math.max(4_000, Math.floor(budgetChars));
  const beforeChars = nonSystem.reduce((sum, message) => sum + messageChars(message), 0);
  if (beforeChars <= budget * WORKER_CONTEXT_COMPACT_TRIGGER_RATIO) return null;

  const firstUserIndex = nonSystem.findIndex((message) => message.role === "user");
  const keepBudget = Math.max(400, Math.floor(budget * WORKER_CONTEXT_KEEP_RATIO));
  const tailIndices = new Set<number>();
  let tailChars = 0;

  // 保留最近的原文直到 keep 预算；第一条任务说明单独保留，不参与 tail 淘汰。
  for (let index = nonSystem.length - 1; index >= 0; index -= 1) {
    if (index === firstUserIndex) continue;
    const chars = messageChars(nonSystem[index]!);
    if (tailIndices.size > 0 && tailChars + chars > keepBudget) break;
    if (tailIndices.size === 0 && chars > keepBudget) break;
    tailIndices.add(index);
    tailChars += chars;
  }

  const firstMessage =
    firstUserIndex >= 0 ? nonSystem[firstUserIndex]! : undefined;
  const firstCap = Math.max(1_500, Math.floor(budget * 0.35));
  const firstOriginalChars = firstMessage ? messageChars(firstMessage) : 0;
  const firstKeptChars = Math.min(firstOriginalChars, firstCap);
  const oldIndices: number[] = [];
  for (let index = 0; index < nonSystem.length; index += 1) {
    if (index === firstUserIndex || tailIndices.has(index)) continue;
    oldIndices.push(index);
  }
  if (oldIndices.length === 0 && firstOriginalChars <= firstCap) return null;

  const remainingBudget = Math.max(0, budget - firstKeptChars - tailChars);
  const oldCount = Math.max(1, oldIndices.length);
  let cap = Math.max(120, Math.min(800, Math.floor(remainingBudget / oldCount)));
  let afterChars = firstKeptChars + tailChars;

  const compacted: Message[] = nonSystem.map((message, index) => {
    if (index === firstUserIndex) {
      if (messageChars(message) <= firstCap) {
        afterChars += messageChars(message);
        return message;
      }
      const next = { ...message, content: truncateText(message.content, firstCap) };
      afterChars += messageChars(next);
      return next;
    }
    if (tailIndices.has(index)) {
      afterChars += messageChars(message);
      return message;
    }
    // 较早消息：折叠正文与 toolCalls 参数，保证所有角色与配对保持不变。
    const next: Message = {
      ...message,
      content: truncateText(message.content, cap),
      ...(message.toolCalls?.length
        ? {
            toolCalls: message.toolCalls.map((call) => ({
              ...call,
              arguments: compactArguments(call.arguments ?? "", cap),
            })),
          }
        : {}),
    };
    // 旧消息不再需要保留原生多模态大对象。
    delete next.images;
    delete next.videos;
    afterChars += messageChars(next);
    return next;
  });

  // 极端多消息情况下仍超预算时逐级收紧旧消息上限。
  if (afterChars > budget && oldIndices.length > 0) {
    cap = Math.max(60, Math.floor(cap / 2));
    return compactWorkerContextMessagesWithCap(
      nonSystem,
      firstUserIndex,
      firstCap,
      tailIndices,
      oldIndices,
      cap,
    );
  }

  const compressedMessages =
    oldIndices.length + (firstMessage && firstOriginalChars > firstCap ? 1 : 0);
  if (compressedMessages === 0) return null;
  return { messages: compacted, beforeChars, afterChars, compressedMessages };
}

function compactWorkerContextMessagesWithCap(
  nonSystem: readonly Message[],
  firstUserIndex: number,
  firstCap: number,
  tailIndices: ReadonlySet<number>,
  oldIndices: readonly number[],
  cap: number,
): WorkerContextCompaction | null {
  const oldSet = new Set(oldIndices);
  const messages = nonSystem.map((message, index): Message => {
    if (index === firstUserIndex) {
      return messageChars(message) <= firstCap
        ? message
        : { ...message, content: truncateText(message.content, firstCap) };
    }
    if (tailIndices.has(index)) return message;
    if (!oldSet.has(index)) return message;
    const next: Message = {
      ...message,
      content: truncateText(message.content, cap),
      ...(message.toolCalls?.length
        ? {
            toolCalls: message.toolCalls.map((call) => ({
              ...call,
              arguments: compactArguments(call.arguments ?? "", cap),
            })),
          }
        : {}),
    };
    delete next.images;
    delete next.videos;
    return next;
  });
  const beforeChars = nonSystem.reduce((sum, message) => sum + messageChars(message), 0);
  const afterChars = messages.reduce((sum, message) => sum + messageChars(message), 0);
  if (afterChars >= beforeChars) return null;
  return {
    messages,
    beforeChars,
    afterChars: Math.max(0, afterChars),
    compressedMessages: Math.max(1, oldIndices.length),
  };
}
