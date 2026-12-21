// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  MAX_RUNNING_TURNS,
  MAX_QUEUED_TURNS,
  createTurnAdmission,
} from "@hl/domain-bots";
export type {
  TurnAdmission,
} from "@hl/domain-bots";
