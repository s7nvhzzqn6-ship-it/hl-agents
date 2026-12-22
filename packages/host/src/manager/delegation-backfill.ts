// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  delegationDetailLine,
  createDelegationBackfill,
} from "@hl/domain-bots";
export type {
  DelegationBackfill,
  BackfillState,
  BackfillCtx,
  DelegationBackfillBook,
} from "@hl/domain-bots";
export { DelegationLedger } from "@hl/domain-bots";
export type { DelegationRecord, DelegationStatus } from "@hl/domain-bots";
