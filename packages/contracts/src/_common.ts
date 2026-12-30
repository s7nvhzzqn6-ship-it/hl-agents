import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的common 契约（纯类型/运行时值按域分组）。 */

import type { ConversationStatus } from "./_bot.ts";
import type { MessageView, TurnView } from "./_conversation.ts";

export interface CurrentActivity {
  kind: "turn";
  id: string;
  title?: string;
}

/** 头像可选形状；与前端 BotAvatar 渲染层的轮廓键保持一致 */
export interface ConversationMeta {
  botId: string;
  status: ConversationStatus;
  createdAt: string;
  updatedAt: string;
  usage: Usage;
}

/** 上下文用量：字符口径，tools 为工具 schema 的近似开销 */
export interface ContextUsageView {
  used: number;
  limit: number;
  /** 实际压缩触发线（考虑模型窗口与预留）；旧客户端可忽略 */
  ceiling?: number;
  /** 扣除 system/tools 固定占用后留给对话消息的预算；ratio 按 breakdown.messages / conversationBudget 计算 */
  conversationBudget?: number;
  ratio: number;
  breakdown: {
    system: number;
    tools: number;
    messages: number;
  };
  /** 最后一次汇总的供应商 prompt cache 命中 token（可选，旧客户端忽略） */
  cacheReadTokens?: number;
  promptCacheMissTokens?: number;
  cacheHitRatio?: number;
  /** 最近一次压缩记录 / 失败提示（旧客户端忽略） */
  lastCompaction?: {
    at: number;
    before: number;
    after: number;
    summaryChars: number;
    reason: string;
  };
  lastCompactionError?: { at: number; message: string };
}

export interface ConversationSnapshot {
  conversation: ConversationMeta;
  turns: TurnView[];
  activeTurn: TurnView | null;
  /** 同一 Bot 同时可见的多个任务块：运行中的 + 排队中的；旧客户端忽略 */
  activeTurns?: TurnView[];
  lastSeq: number;
  epoch: string;
  /** 仅表示 conversation.json 的保留窗口内还有更早；完整历史走 /history */
  hasMore: boolean;
  nextBefore?: string;
  contextUsage: ContextUsageView;
}

/**
 * 会话记录：来自 append-only 的 log.jsonl。
 * 一个 Bot 只有一条持续会话；上下文压缩不会删除这里的条目。
 */
export interface ConversationHistoryEntry {
  turnId: string;
  startedAt: number;
  user: MessageView;
  /** 未完成的 Turn 没有 turn.end，只有用户消息 */
  turn?: TurnView;
}

export interface ConversationHistoryView {
  entries: ConversationHistoryEntry[];
  hasMore: boolean;
  /** 继续向前翻页的时间戳游标 */
  nextBefore?: number;
}

/** 全局搜索命中的资源类型 */
