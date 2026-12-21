// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  SESSION_STATE_SCHEMA_VERSION,
  emptySessionState,
  normalizeSessionState,
  isEmptySessionState,
  formatSessionState,
  SessionStateStore,
} from "@hl/domain-bots";
export type {
  Commitment,
  Correction,
  SessionState,
} from "@hl/domain-bots";
