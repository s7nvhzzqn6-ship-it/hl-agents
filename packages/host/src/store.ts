// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  DEFAULT_TURN_RETENTION,
  turnRetention,
  trimConversationTurns,
  isLegacyInboxReply,
  normalizeArtifactPath,
  isArtifactTarget,
  ConversationStore,
  InboxStore,
  HostLock,
  pathExists,
} from "@hl/domain-bots";
export type {
  ConversationRecord,
  ConversationLogEntry,
  InboxEntry,
} from "@hl/domain-bots";
