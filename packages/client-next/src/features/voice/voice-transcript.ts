import type { VoiceServerMessage } from "@hl/contracts";
import type { VoiceToolItem, VoiceTranscriptItem } from "./voice-types.ts";

export type TranscriptMessage = Extract<VoiceServerMessage, { type: "transcript" }>;
export type ToolMessage = Extract<VoiceServerMessage, { type: "tool" }>;

/**
 * 把服务端 transcript 增量/定稿合并到列表里。
 * 同一 role 的未定稿项会持续追加 delta；收到 final 时回填文本并标记 final。
 * `nextId` 只在需要创建新条目时调用，调用方通常传入自增序列生成器。
 */
export function applyTranscriptMessage(
  previous: VoiceTranscriptItem[],
  message: TranscriptMessage,
  nextId: () => string,
): VoiceTranscriptItem[] {
  const role = message.role;
  const finalText = message.final?.trim();
  const delta = message.delta ?? "";
  const next = [...previous];
  let lastIndex = -1;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i]!.role === role) {
      lastIndex = i;
      break;
    }
  }
  if (message.final !== undefined) {
    const text = finalText ?? "";
    if (lastIndex >= 0 && !next[lastIndex]!.final) {
      next[lastIndex] = {
        ...next[lastIndex]!,
        text: text || next[lastIndex]!.text,
        final: true,
        ...(message.interrupted ? { interrupted: true } : {}),
        ...(message.turnId ? { turnId: message.turnId } : {}),
      };
      return next;
    }
    if (
      lastIndex >= 0 &&
      next[lastIndex]!.final &&
      next[lastIndex]!.text.trim() === text.trim()
    ) {
      next[lastIndex] = {
        ...next[lastIndex]!,
        ...(message.interrupted ? { interrupted: true } : {}),
        ...(message.turnId ? { turnId: message.turnId } : {}),
      };
      return next;
    }
    if (!text && lastIndex >= 0 && next[lastIndex]!.role === role && !next[lastIndex]!.final) {
      next[lastIndex] = { ...next[lastIndex]!, final: true };
      return next;
    }
    if (!text) return previous;
    next.push({
      id: nextId(),
      role,
      text,
      final: true,
      ...(message.interrupted ? { interrupted: true } : {}),
      ...(message.turnId ? { turnId: message.turnId } : {}),
    });
    return next;
  }
  if (!delta) return previous;
  if (lastIndex >= 0 && !next[lastIndex]!.final) {
    next[lastIndex] = {
      ...next[lastIndex]!,
      text: next[lastIndex]!.text + delta,
    };
    return next;
  }
  next.push({
    id: nextId(),
    role,
    text: delta,
    final: false,
  });
  return next;
}

/** 打断时把最后一条未定稿的 assistant 消息标记为已打断。 */
export function markAssistantInterruptedInItems(
  previous: VoiceTranscriptItem[],
): VoiceTranscriptItem[] {
  for (let i = previous.length - 1; i >= 0; i -= 1) {
    const item = previous[i]!;
    if (item.role === "assistant" && !item.final) {
      const next = [...previous];
      next[i] = { ...item, final: true, interrupted: true };
      return next;
    }
  }
  return previous;
}

/** 合并工具执行状态：同名 running 项原地更新，完成/失败时回填最近一条同名项。 */
export function applyToolMessage(
  previous: VoiceToolItem[],
  message: ToolMessage,
  now = Date.now(),
): VoiceToolItem[] {
  const next = [...previous];
  const index = next.findIndex(
    (item) => item.name === message.name && item.status === "running",
  );
  const entry: VoiceToolItem = {
    name: message.name,
    status: message.status,
    ...(message.detail ? { detail: message.detail } : {}),
    updatedAt: now,
  };
  if (index >= 0) {
    next[index] = { ...next[index]!, ...entry };
    return next;
  }
  if (message.status === "done" || message.status === "error") {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      if (next[i]!.name === message.name) {
        next[i] = { ...next[i]!, ...entry };
        return next;
      }
    }
  }
  next.push(entry);
  return next;
}
