// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  ensureState,
  createRecord,
  activeTurnsOf,
  snapshot,
  resetConversation,
  subscribe,
  applyEvent,
  broadcast,
  scheduleSave,
  saveNow,
  workspaceFileUrl,
} from "@hl/domain-bots";
export type {
  ConversationCtx,
} from "@hl/domain-bots";
