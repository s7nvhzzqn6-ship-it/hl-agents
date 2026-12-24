import type { ConversationSnapshot } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { readConversationCache, writeConversationCache } from "./conversation-cache.ts";

/**
 * 会话快照请求去重与预取。
 * 悬停/按下侧栏 Bot 时先发请求写入缓存；点击切换时若请求仍在飞行中，
 * resync 会复用同一个 Promise，不会重复请求，也不会多等一轮网络。
 */
const inflight = new Map<string, Promise<ConversationSnapshot>>();
let generation = 0;

function activeTurnsOf(snapshot: ConversationSnapshot) {
  return snapshot.activeTurns ?? (snapshot.activeTurn ? [snapshot.activeTurn] : []);
}

export function fetchConversationSnapshot(botId: string): Promise<ConversationSnapshot> {
  const existing = inflight.get(botId);
  if (existing) return existing;
  const requestGeneration = generation;
  const task = api
    .conversation(botId, 50)
    .then((snapshot) => {
      if (requestGeneration === generation && snapshot.conversation.botId === botId) {
        writeConversationCache(botId, snapshot, activeTurnsOf(snapshot));
      }
      return snapshot;
    })
    .finally(() => {
      if (inflight.get(botId) === task) inflight.delete(botId);
    });
  inflight.set(botId, task);
  return task;
}

/** 预取未缓存 Bot 的会话：已有缓存或请求在飞行中则直接跳过，失败静默。 */
export function prefetchConversation(botId: string): void {
  if (readConversationCache(botId) || inflight.has(botId)) return;
  void fetchConversationSnapshot(botId).catch(() => undefined);
}

/** 与 clearConversationCache 配套调用：丢弃进行中的预取结果，避免登出后又写回缓存。 */
export function clearConversationSync(): void {
  generation += 1;
  inflight.clear();
}
