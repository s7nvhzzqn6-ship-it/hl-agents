// 已迁至 @hl/domain-memory，此处显式重导出保持 host 引用兼容。
export {
  dueConsolidationItems,
  pendingReflectTurnIds,
  consolidationRunner,
} from "@hl/domain-memory";
export type {
  ConsolidationRunner,
} from "@hl/domain-memory";
