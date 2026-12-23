// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  messageChars,
  messagesChars,
  COMPACT_KEEP_RATIO,
  KEEP_TOKENS,
  CHARS_PER_TOKEN,
  KEEP_CHARS_CAP,
  KEEP_MIN_CHARS,
  RESERVE_SHARE,
  RESERVE_MIN_TOKENS,
  RESERVE_MIN_CHARS,
  SUMMARY_MAX_CHARS,
  DEFAULT_COMPACTION_POLICY,
  compactCeilingChars,
  compactionTriggerReason,
  compactKeepChars,
  planCompaction,
  formatForSummary,
  summarizeHistory,
} from "@hl/domain-bots";
export type {
  CompactionPlan,
} from "@hl/domain-bots";
