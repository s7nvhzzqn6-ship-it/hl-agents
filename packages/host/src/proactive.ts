// 已迁至 @hl/domain-intelligence，此处显式重导出保持 host 引用兼容。
export {
  DEFAULT_PROACTIVE_CONFIG,
  normalizeProactiveConfig,
  ProactiveStore,
} from "@hl/domain-intelligence";
export type {
  ProactiveChannel,
  ProactiveConfig,
  ProactiveStatus,
  ProactiveSource,
  ProactiveDraft,
  ProactiveSuggestion,
  ProactiveBudget,
} from "@hl/domain-intelligence";
