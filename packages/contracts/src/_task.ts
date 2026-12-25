/**
 * 统一任务视图（阶段 4）：把回合、委派、定时、工作流、远端节点等运行态归一为单一事实源。
 * 由回合状态机派生并持久化，通过 task.changed 增量推送。
 */
/** wechat/remote 仅保留用于历史任务的只读兼容展示；新任务不再产生这两个来源 */
export type TaskKind = "chat" | "delegation" | "schedule" | "workflow" | "wechat" | "remote";
export type TaskStatus =
  | "waiting"
  | "queued"
  | "running"
  | "waiting_approval"
  | "done"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface TaskView {
  /** 任务 id；chat 类等于 turnId */
  id: string;
  botId: string;
  kind: TaskKind;
  title: string;
  status: TaskStatus;
  /** 队列位置（1 起）；非排队为 0 */
  queuePosition: number;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  /** 计划完成步数 / 总步数 */
  planDone?: number;
  planTotal?: number;
  /** 工具调用次数 */
  toolCount?: number;
  errorCode?: string;
  cancelable: boolean;
  retryable: boolean;
  /** 远端节点 id（远端任务） */
  nodeId?: string;
  /** 关联的 turn id */
  turnId?: string;
}

export interface TasksActiveView {
  tasks: TaskView[];
  total: number;
}
