import type { ConversationSnapshot, TurnView } from "@hl/contracts";

/**
 * 已访问 Bot 的会话快照缓存（仅进程内存，不落盘）。
 * 切换 Bot 时先用它立即显示上一次的对话，再在后台拉最新快照对齐，
 * 避免每次都经历「显示旧 Bot 一帧 → 空状态欢迎页 → 等待网络 → 整页挂载」。
 */
export interface CachedConversation {
  snapshot: ConversationSnapshot;
  activeTurns: TurnView[];
  at: number;
}

/** 内存里最多保留几个 Bot 的对话，防止长时间使用后常驻占用过大 */
const MAX_CACHED_BOTS = 8;
/** 会话缓存有效期：过期后重新进入等网络快照，不展示过旧内容 */
const CACHE_TTL_MS = 15 * 60 * 1000;

const cache = new Map<string, CachedConversation>();

export function readConversationCache(botId: string): CachedConversation | null {
  const entry = cache.get(botId);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(botId);
    return null;
  }
  return entry;
}

export function writeConversationCache(
  botId: string,
  snapshot: ConversationSnapshot,
  activeTurns: TurnView[],
): void {
  if (snapshot.conversation.botId !== botId) return;
  // 重新插入以刷新 LRU 顺序
  cache.delete(botId);
  cache.set(botId, { snapshot, activeTurns, at: Date.now() });
  while (cache.size > MAX_CACHED_BOTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 登出 / 登录失效 / 换用户时清空，避免下一个账号看到上一个账号的会话 */
export function clearConversationCache(): void {
  cache.clear();
}

/**
 * 服务端快照每次都是全新 JSON 对象；把内容未变的 Turn 复用旧引用，
 * 让 memo(TurnBlock) / MarkdownBody 能直接跳过重渲染。
 * 切换 Bot 时先展示缓存快照，随后后台对齐新快照也不会把整页对话再渲染一遍。
 */
export function reconcileConversationSnapshot(
  previous: ConversationSnapshot | null | undefined,
  next: ConversationSnapshot,
): ConversationSnapshot {
  if (!previous || previous.conversation.botId !== next.conversation.botId) return next;
  if (previous.turns.length === 0 || next.turns.length === 0) return next;
  const previousById = new Map(previous.turns.map((turn) => [turn.id, turn]));
  let reused = 0;
  const turns = next.turns.map((turn) => {
    const prior = previousById.get(turn.id);
    if (!prior) return turn;
    if (prior === turn) {
      reused += 1;
      return prior;
    }
    if (JSON.stringify(prior) === JSON.stringify(turn)) {
      reused += 1;
      return prior;
    }
    return turn;
  });
  if (reused === 0) return next;
  return { ...next, turns };
}
