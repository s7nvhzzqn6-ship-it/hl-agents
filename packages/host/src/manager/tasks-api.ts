/**
 * 统一任务视图门面（阶段 4）：从会话状态派生 TaskView，提供查询/取消/重试。
 * 任务事实源仍是 Turn/队列/委派账本；这里只做投影，不另存副本。
 */
import type {
  HostEvent,
  StartTurnResult,
  TaskView,
  TasksActiveView,
  TurnView,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { ConversationState } from "@hl/domain-bots";

interface Ctx {
  states: Map<string, ConversationState>;
  epoch: string;
  broadcastHost(event: HostEvent): void;
  cancelTurn(botId: string, turnId?: string): Promise<string>;
  tasksGet(taskId: string, botIds?: string[]): TaskView | null;
  replayTurn(
    botId: string,
    turnId: string,
    input: string,
    clientTurnId: string,
    attachments?: unknown,
  ): Promise<StartTurnResult>;
}

function statusOf(turn: TurnView): TaskView["status"] {
  if (turn.status === "running") return turn.queued ? "queued" : "running";
  if (turn.status === "done") return "done";
  if (turn.status === "failed") return "failed";
  if (turn.status === "interrupted" || turn.status === "aborted") return "interrupted";
  return "waiting";
}

function kindOf(turn: TurnView): TaskView["kind"] {
  if (turn.forwardedBy || turn.forwardedTo) return "delegation";
  if (turn.kind === "scheduled") return "schedule";
  // 历史个人微信任务兼容展示（功能已移除，不再产生新的 wx- 前缀任务）
  if (turn.clientTurnId?.startsWith("wx-")) return "wechat";
  if (turn.clientTurnId?.startsWith("wf-")) return "workflow";
  return "chat";
}

function toTaskView(turn: TurnView, queuePosition = 0): TaskView {
  const status = statusOf(turn);
  const ended = status === "done" || status === "failed" || status === "interrupted" || status === "cancelled";
  return {
    id: turn.id,
    botId: turn.botId,
    kind: kindOf(turn),
    title: (turn.displayInput || turn.forwardedTask || turn.user.content || turn.taskName || "任务").slice(0, 80),
    status,
    queuePosition,
    startedAt: turn.startedAt ?? 0,
    updatedAt: turn.endedAt ?? turn.startedAt ?? 0,
    ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
    ...(turn.plan ? {
      planDone: turn.plan.steps.filter((s) => s.status === "done").length,
      planTotal: turn.plan.steps.length,
    } : {}),
    toolCount: turn.tools?.length ?? 0,
    ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
    cancelable: status === "running" || status === "queued" || status === "waiting",
    retryable: Boolean(turn.retryable) && ended,
    ...(turn.id ? { turnId: turn.id } : {}),
  };
}

/** 从某 Bot 的会话里提取活动任务（运行/排队/等待审批 + 最近失败）。 */
function tasksOfState(state: ConversationState): TaskView[] {
  const tasks: TaskView[] = [];
  const queued = state.queuedTurns ?? [];
  for (let i = 0; i < queued.length; i += 1) {
    tasks.push(toTaskView(queued[i].turn, i + 1));
  }
  const recent: TurnView[] = [];
  for (const turn of state.record.turns) {
    const status = statusOf(turn);
    if (turn.status === "running" || status === "done") {
      // 运行中只取非排队（排队已在上面），完成态只保留最近少量供任务中心显示
      if (turn.status === "running" && !turn.queued) tasks.push(toTaskView(turn));
      if (status === "done" && recent.length < 5) recent.push(turn);
      continue;
    }
    // 失败/中断/等待审批保留
    tasks.push(toTaskView(turn));
  }
  for (const turn of recent.slice(0, 2)) tasks.push(toTaskView(turn));
  return tasks;
}

export const tasksApi = {
  /** 可见 Bot 的活动任务；botIds 为 null 表示全部（管理员）。 */
  tasksActive(this: Ctx, botIds?: string[]): TasksActiveView {
    const allowed = botIds ? new Set(botIds) : null;
    const tasks: TaskView[] = [];
    for (const state of this.states.values()) {
      if (allowed && !allowed.has(state.record.botId)) continue;
      tasks.push(...tasksOfState(state));
    }
    tasks.sort((a, b) => b.updatedAt - a.updatedAt);
    return { tasks, total: tasks.length };
  },

  tasksGet(this: Ctx, taskId: string, botIds?: string[]): TaskView | null {
    const allowed = botIds ? new Set(botIds) : null;
    for (const state of this.states.values()) {
      if (allowed && !allowed.has(state.record.botId)) continue;
      const turn = state.record.turns.find((t) => t.id === taskId);
      if (turn) return toTaskView(turn);
    }
    return null;
  },

  async tasksCancel(this: Ctx, taskId: string, botIds?: string[]): Promise<TaskView> {
    const task = this.tasksGet(taskId, botIds);
    if (!task) throw new HttpError(404, "TASK_NOT_FOUND", "task not found");
    if (!task.cancelable) throw new HttpError(409, "TASK_NOT_CANCELABLE", "task is not cancelable");
    await this.cancelTurn(task.botId, taskId);
    this.broadcastHost({ type: "task.changed", botId: task.botId, taskId, action: "cancelled", at: Date.now() });
    return { ...task, status: "cancelled", cancelable: false };
  },

  async tasksRetry(this: Ctx, taskId: string, input: string, clientTurnId: string, botIds?: string[]): Promise<StartTurnResult> {
    const task = this.tasksGet(taskId, botIds);
    if (!task) throw new HttpError(404, "TASK_NOT_FOUND", "task not found");
    if (!task.retryable) throw new HttpError(409, "TASK_NOT_RETRYABLE", "task is not retryable");
    const result = await this.replayTurn(task.botId, task.turnId ?? taskId, input, clientTurnId);
    this.broadcastHost({ type: "task.changed", botId: task.botId, taskId: result.turnId, action: "created", at: Date.now() });
    return result;
  },
};

export type TasksApi = {
  [K in keyof typeof tasksApi]: (...args: Parameters<(typeof tasksApi)[K]>) => ReturnType<(typeof tasksApi)[K]>;
};
