import { randomUUID } from "node:crypto";
import type {
  BotOptionView,
  HostEvent,
  MemoryScope,
  ScheduledTaskRunView,
  ScheduledTasksView,
  ScheduledTaskView,
  StartTurnResult,
  TaskBrief,
} from "@hl/protocol";
import { nextRunAfter, ScheduledTaskError, ScheduledTaskStore, type ScheduledTaskRecord } from "../scheduled-tasks.ts";
import type { BotRegistry } from "../bots.ts";
import type { TaskStore } from "../tasks.ts";
import { HttpError } from "./errors.ts";

/** 定时执行等待 Turn / 内部任务终态的上限 */
const SCHEDULED_TIMEOUT_MS = 10 * 60 * 1000;

interface Ctx {
  scheduledTasks: ScheduledTaskStore;
  schedulerTimer: NodeJS.Timeout | null;
  scheduledCompletionCleanups: Set<() => void>;
  registry: BotRegistry;
  tasks: TaskStore;
  /** 运行时状态：只读取对话记录，用于判断忙碌与回填终态 */
  states: Map<string, {
    group?: string;
    profile: { name: string; model: string };
    record: {
      turns: Array<{
        id: string;
        status: string;
        assistant?: { content?: string } | null;
        errorCode?: string;
      }>;
    };
  }>;
  model: string;
  logger?: (event: Record<string, unknown>) => void;
  broadcastHost(event: HostEvent): void;
  subscribeHostEvents(send: (event: HostEvent) => void): () => void;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: { forwardedBy?: string; attachments?: unknown; taskId?: string; internal?: boolean },
  ): Promise<StartTurnResult>;
  taskMemoryScope(profile: MemoryScope, requested?: Partial<MemoryScope>): MemoryScope;
  renderTaskPrompt(brief: TaskBrief, resumed?: boolean): string;
  executeScheduledTask(task: ScheduledTaskRecord, scheduledAt: number): Promise<ScheduledTaskRunView>;
  runSchedulerTick(now?: number): Promise<void>;
  scheduledTaskBots(): Promise<BotOptionView[]>;
  scheduledHttpError(error: unknown): never;
}

/** 定时任务：存储、定时器、手动触发与执行结果回填。 */
export const scheduledApi = {
  scheduledHttpError(this: Ctx, error: unknown): never {
    if (error instanceof ScheduledTaskError) {
      throw new HttpError(error.status, error.code, error.message);
    }
    throw error;
  },

  async startScheduler(this: Ctx, ): Promise<void> {
    await this.scheduledTasks.list();
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTick().catch((error) => {
        this.logger?.({
          event: "web.scheduled.tick.error",
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, 15_000);
    this.schedulerTimer.unref?.();
  },

  /** 公开给测试确定性触发；生产由 15s timer 调用 */
  async runSchedulerTick(this: Ctx, now = Date.now()): Promise<void> {
    const tasks = await this.scheduledTasks.list();
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt <= 0 || task.nextRunAt > now) continue;
      const scheduledAt = task.nextRunAt;
      const next = nextRunAfter(task, scheduledAt + 1);
      await this.scheduledTasks.advance(task.id, scheduledAt, next, now);
      await this.executeScheduledTask(task, scheduledAt).catch((error) => {
        this.logger?.({
          event: "web.scheduled.execute.error",
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  },

  async scheduledTaskBots(this: Ctx, ): Promise<BotOptionView[]> {
    const bots = await this.registry.list();
    return bots.map((definition) => {
      const state = this.states.get(definition.id);
      return {
        id: definition.id,
        name: state?.profile.name ?? definition.name,
        kind: definition.kind,
        ...(definition.group || state?.group ? { group: definition.group ?? state?.group } : {}),
        ...(definition.specialist ? { domain: definition.specialist.domain } : {}),
        status: definition.status,
        model: state?.profile.model ?? this.model,
      };
    });
  },

  async scheduledTasksView(this: Ctx, ): Promise<ScheduledTasksView> {
    const view = await this.scheduledTasks.view();
    return { ...view, bots: await this.scheduledTaskBots() };
  },

  async createScheduledTask(this: Ctx, raw: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.create(raw);
      this.broadcastHost({ type: "scheduled.changed", id: view.id, action: "created" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async updateScheduledTask(this: Ctx, id: string, patch: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.update(id, patch);
      this.broadcastHost({ type: "scheduled.changed", id, action: "updated" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async setScheduledTaskEnabled(this: Ctx, id: string, enabled: boolean): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.setEnabled(id, enabled);
      this.broadcastHost({ type: "scheduled.changed", id, action: "toggled" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async deleteScheduledTask(this: Ctx, id: string): Promise<void> {
    try {
      if (!(await this.scheduledTasks.remove(id))) {
        throw new HttpError(404, "SCHEDULE_NOT_FOUND", "scheduled task not found");
      }
      this.broadcastHost({ type: "scheduled.changed", id, action: "deleted" });
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async runScheduledTaskNow(this: Ctx, id: string): Promise<ScheduledTaskRunView> {
    const task = await this.scheduledTasks.get(id);
    if (!task) throw new HttpError(404, "SCHEDULE_NOT_FOUND", "scheduled task not found");
    return await this.executeScheduledTask(task, Date.now());
  },

  async executeScheduledTask(this: Ctx, 
    task: ScheduledTaskRecord,
    scheduledAt: number,
  ): Promise<ScheduledTaskRunView> {
    const run: ScheduledTaskRunView = {
      id: randomUUID(),
      taskId: task.id,
      taskName: task.name,
      botId: task.botId,
      scheduledAt,
      startedAt: Date.now(),
      status: "running",
    };
    let finalRun = run;
    await this.scheduledTasks.addRun(task.id, run);
    this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.started" });

    const finish = async (patch: Partial<ScheduledTaskRunView>): Promise<void> => {
      const patched = await this.scheduledTasks.patchRun(task.id, run.id, {
        ...patch,
        endedAt: Date.now(),
      });
      if (patched) finalRun = patched;
      this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.finished" });
    };

    let definition = null;
    try {
      definition = await this.registry.get(task.botId);
    } catch {
      definition = null;
    }
    if (!definition || definition.status !== "active") {
      await finish({ status: "failed", error: "BOT_UNAVAILABLE" });
      return finalRun;
    }
    const state = this.states.get(task.botId);
    if (state?.record.turns.some((turn) => turn.status === "running")) {
      await finish({ status: "failed", error: "BOT_BUSY" });
      return finalRun;
    }

    let cleanup: () => void = () => undefined;
    if (definition.kind === "main") {
      let turnId = "";
      let endedEarly = false;
      let done = false;
      let unsubscribe: () => void = () => undefined;
      let timer: NodeJS.Timeout | null = null;
      cleanup = () => {
        unsubscribe();
        if (timer) clearTimeout(timer);
        this.scheduledCompletionCleanups.delete(cleanup);
      };
      const finalize = async (): Promise<void> => {
        if (done || !turnId) return;
        const target = this.states.get(task.botId);
        const turn = target?.record.turns.find((entry) => entry.id === turnId);
        if (!turn || turn.status === "running") return;
        done = true;
        const succeeded = turn.status === "done";
        await finish({
          status: succeeded ? "succeeded" : "failed",
          turnId,
          summary: (turn.assistant?.content ?? "").slice(0, 1_000) || undefined,
          ...(succeeded
            ? {}
            : { error: turn.errorCode ?? "TURN_FAILED" }),
        });
        cleanup();
      };
      unsubscribe = this.subscribeHostEvents((event) => {
        if (
          event.type === "bot.changed" &&
          event.id === task.botId &&
          event.action === "turn.ended"
        ) {
          if (!turnId) {
            endedEarly = true;
            return;
          }
          void finalize();
        }
      });
      this.scheduledCompletionCleanups.add(cleanup);
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        void finish({ status: "failed", error: "TIMEOUT" }).finally(cleanup);
      }, SCHEDULED_TIMEOUT_MS);
      timer.unref?.();
      try {
        const started = await this.startTurn(task.botId, task.prompt, "sched-" + randomUUID());
        turnId = started.turnId;
        if (endedEarly) await finalize();
      } catch (error) {
        cleanup();
        await finish({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return finalRun;
    }

    if (!definition.specialist) {
      await finish({ status: "failed", error: "SPECIALIST_PROFILE_MISSING" });
      return finalRun;
    }
    let taskRecordId = "";
    try {
      const specialistTask = await this.tasks.create({
        assigneeId: definition.id,
        domain: definition.specialist.domain,
        goal: task.prompt,
        acceptance: ["按指令完成任务并通过 task_report 回报结果"],
        memoryScope: this.taskMemoryScope(definition.specialist.memoryScope, undefined),
      });
      taskRecordId = specialistTask.brief.taskId;
      let done = false;
      let unsubscribe: () => void = () => undefined;
      let timer: NodeJS.Timeout | null = null;
      cleanup = () => {
        unsubscribe();
        if (timer) clearTimeout(timer);
        this.scheduledCompletionCleanups.delete(cleanup);
      };
      const finalize = async (): Promise<void> => {
        if (done) return;
        const record = await this.tasks.get(taskRecordId);
        const result = record?.result;
        if (!result) return;
        done = true;
        const needsUser = result.status === "needs_user";
        await finish({
          status: result.status === "succeeded" ? "succeeded" : "failed",
          taskRecordId,
          summary: result.summary.slice(0, 1_000) || undefined,
          ...(needsUser
            ? { error: "NEEDS_USER: " + (result.userDecisionsNeeded ?? []).join("; ") }
            : {}),
        });
        cleanup();
      };
      unsubscribe = this.subscribeHostEvents((event) => {
        if (
          event.type === "task.changed" &&
          event.id === taskRecordId &&
          event.action === "result"
        ) {
          void finalize();
        }
      });
      this.scheduledCompletionCleanups.add(cleanup);
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        void finish({ status: "failed", error: "TIMEOUT" }).finally(cleanup);
      }, SCHEDULED_TIMEOUT_MS);
      timer.unref?.();
      await this.startTurn(
        definition.id,
        this.renderTaskPrompt(specialistTask.brief),
        "sched-" + randomUUID(),
        { taskId: taskRecordId, internal: true },
      );
    } catch (error) {
      cleanup();
      if (taskRecordId) {
        await this.tasks.cancel(taskRecordId, "SCHEDULED_DISPATCH_FAILED").catch(() => undefined);
      }
      await finish({
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return finalRun;
  },
};

export type ScheduledApi = {
  [K in keyof typeof scheduledApi]: (...args: Parameters<(typeof scheduledApi)[K]>) => ReturnType<(typeof scheduledApi)[K]>;
};
