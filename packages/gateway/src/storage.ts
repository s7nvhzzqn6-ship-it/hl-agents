/**
 * Gateway JSON 状态文件读写：复用 @hl/harness 的共享实现。
 * - 加载时校验结构；损坏文件先隔离为 `.corrupt-<timestamp>`，再尝试从最近备份恢复；无可用备份则失败退出，避免静默清空数据。
 * - 写入按 Store 串行排队并做原子替换（Windows 下对短暂 EPERM/EBUSY 重试），避免旧快照覆盖新快照。
 */
export {
  atomicWriteJson as writeJsonAtomic,
  CorruptStateError,
  JsonPersistQueue,
  loadJsonState,
  type JsonLoadResult,
} from "@hl/harness";

export type GatewayLogger = (event: Record<string, unknown>) => void;
