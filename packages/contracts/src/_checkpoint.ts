/**
 * 检查点契约：会话级「恢复对话 + 工作区文件」的视图与事件。
 * 纯类型，零运行时依赖。
 */

export const CHECKPOINT_SCHEMA_VERSION = 1;

/** 单个检查点的视图（给前端时间线展示） */
export interface CheckpointView {
  id: string;
  botId: string;
  /** 对应对话轮次序号（从 1 起） */
  turnIndex: number;
  createdAt: string;
  /** 快照覆盖的文件数 */
  fileCount: number;
  /** 快照总字节数 */
  bytes: number;
  /** 是否远端工作区 */
  remote: boolean;
  /** 触发来源：manual=用户手动 / turn=每轮自动 */
  source: "manual" | "turn";
}

/** 快照内部记录（落盘，含文件清单；不对外暴露内容） */
export interface CheckpointRecord extends CheckpointView {
  schemaVersion: number;
  /** 相对工作区根的路径 → 快照文件名（实际内容存在同目录的 files/ 下） */
  files: Record<string, string>;
}

/** 列出检查点响应 */
export interface CheckpointListView {
  botId: string;
  checkpoints: CheckpointView[];
}

/** 恢复结果 */
export interface CheckpointRestoreView {
  ok: boolean;
  checkpointId: string;
  /** 恢复到的轮次序号（前端据此截断对话） */
  turnIndex: number;
  /** 实际恢复的文件数 */
  restoredFiles: number;
  /** 被跳过（敏感/过大）的文件数 */
  skippedFiles: number;
}
