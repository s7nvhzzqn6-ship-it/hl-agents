// 已迁至 @hl/domain-intelligence，此处显式重导出保持 host 引用兼容。
export {
  collectProactiveSignals,
  thinkProactively,
  applyProactiveItem,
  enqueueProactiveIfDue,
} from "@hl/domain-intelligence";
export type {
  ProactiveSignal,
} from "@hl/domain-intelligence";
