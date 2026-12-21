// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  messageChars,
  messagesChars,
  COMPACT_KEEP_RATIO,
  compactKeepChars,
  planCompaction,
  formatForSummary,
  summarizeHistory,
} from "@hl/domain-bots";
export type {
  CompactionPlan,
} from "@hl/domain-bots";
