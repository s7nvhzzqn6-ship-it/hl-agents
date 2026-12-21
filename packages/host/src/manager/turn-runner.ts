// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  isCompactCommand,
  isOpenUIDemoCommand,
  userFacingError,
  turnChangesLine,
  blockedCategoryLabel,
  completedOpsLine,
  turnRunner,
} from "@hl/domain-bots";
export type {
  TurnRunner,
} from "@hl/domain-bots";
