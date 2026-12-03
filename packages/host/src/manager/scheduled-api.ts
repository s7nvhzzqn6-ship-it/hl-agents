import { randomUUID, timingSafeEqual } from "node:crypto";
import type { ConnectorCallInput } from "../connector-library.ts";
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
import {
  hashWebhookToken,
  nextRunAfter,
  ScheduledTaskError,
  ScheduledTaskStore,
  type ScheduledTaskRecord,
} from "../scheduled-tasks.ts";
import { FileTriggerWatcher } from "../triggers/file-watcher.ts";
import { detectSecret } from "../secrets.ts";
import { NotificationDispatcher } from "../notifications.ts";
import { workflowOwnerId, type WorkflowStore } from "../workflows.ts";
import type { BotRegistry } from "../bots.ts";
import type { TaskStore } from "../tasks.ts";
import { HttpError } from "./errors.ts";

/** 定时执行等待 Turn / 内部任务终态的上限 */
const SCHEDULED_TIMEOUT_MS = 10 * 60 * 1000;
const TRIGGER_DEDUPE_MS = 5 * 60 * 1000;
const TRIGGER_MIN_INTERVAL_MS = 2_000;
const MAX_TRIGGER_PAYLOAD = 4_096;
const notificationDispatcher = new NotificationDispatcher();

export interface TriggerEvent {
  kind: "file" | "webhook";
  /** 发送方提供的稳定事件 id；重复事件不重复执行 */
  id?: string;
  path?: string;
  event?: string;
  payload?: unknown;
  at: number;
}

function triggerSummary(event: TriggerEvent): string {
  if (event.kind === "file") return `${event.event ?? "change"} ${event.path ?? ""}`.trim();
  const text =
    typeof event.payload === "string" ? event.payload : JSON.stringify(event.payload ?? {});
  return text.slice(0, 200);
}

function renderTriggerPrompt(prompt: string, event: TriggerEvent): string {
  const raw =
    typeof event.payload === "string" ? event.payload : JSON.stringify(event.payload ?? {});
  const safe = detectSecret(raw) ? "[REDACTED_SENSITIVE_PAYLOAD]" : raw;
  const payload = safe.slice(0, MAX_TRIGGER_PAYLOAD);
  const rendered = prompt
    .replaceAll("{{event.type}}", event.kind)
    .replaceAll("{{event.path}}", (event.path ?? "").slice(0, 500))
    .replaceAll("{{event.payload}}", payload);
  if (rendered !== prompt) return rendered;
  return `${prompt}\n\n[触发事件] ${event.kind}: ${triggerSummary(event).slice(0, MAX_TRIGGER_PAYLOAD)}`;
}

interface Ctx {
  scheduledTasks: ScheduledTaskStore;
  workflows: WorkflowStore;
  schedulerTimer: NodeJS.Timeout | null;
  fileWatcher: FileTriggerWatcher | null;
  triggerSeen: Map<string, number>;
  workspace: string;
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
  executeScheduledTask(
    task: ScheduledTaskRecord,
    scheduledAt: number,
    trigger?: ScheduledTaskRunView["trigger"],
    options?: { internal?: boolean; idPrefix?: string },
  ): Promise<ScheduledTaskRunView>;
  runWorkflowForTrigger(
    workflowId: string,
    trigger?: ScheduledTaskRunView["trigger"],
    source?: { taskId: string; runId: string },
  ): Promise<string>;
  recoverWorkflowRuns(): Promise<void>;
  notificationCallConnector(input: ConnectorCallInput): Promise<{ ok: boolean; error?: { message: string } }>;
  notificationResolveSecret(ref: string): Promise<string | null>;
  notificationStartSkill(botId: string, prompt: string): Promise<unknown>;
  runSchedulerTick(now?: number): Promise<void>;
  syncFileTriggers(): Promise<void>;
  handleTrigger(taskId: string, event: TriggerEvent): Promise<ScheduledTaskRunView | null>;
  verifyWebhookToken(taskId: string, token: string): Promise<boolean>;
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
    const tasks = await this.scheduledTasks.list();
    if (!this.fileWatcher) {
      this.fileWatcher = new FileTriggerWatcher({
        roots: [this.workspace],
        onTrigger: (taskId, event) => {
          void this.handleTrigger(taskId, { kind: "file", ...event, at: Date.now() }).catch((error) => {
            this.logger?.({
              event: "web.trigger.file.error",
              taskId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        },
        logger: this.logger,
      });
    }
    this.fileWatcher.sync(tasks);
    void this.recoverWorkflowRuns().catch(() => undefined);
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

  async syncFileTriggers(this: Ctx): Promise<void> {
    if (!this.fileWatcher) return;
    this.fileWatcher.sync(await this.scheduledTasks.list());
  },

  /** 事件触发统一入口：去重、脱敏、写触发记录，再走与定时任务相同的执行路径。 */
  async handleTrigger(this: Ctx, taskId: string, event: TriggerEvent): Promise<ScheduledTaskRunView | null> {
    const task = await this.scheduledTasks.get(taskId);
    if (!task || !task.enabled || !task.trigger) return null;
    if (event.kind === "file" && task.trigger.type !== "file") return null;
    if (event.kind === "webhook" && task.trigger.type !== "webhook") return null;
    const now = event.at || Date.now();
    if (event.id) {
      const key = taskId + ":" + event.id;
      const seen = this.triggerSeen.get(key);
      if (seen !== undefined && now - seen < TRIGGER_DEDUPE_MS) return null;
      this.triggerSeen.set(key, now);
      if (this.triggerSeen.size > 1_000) {
        for (const [staleKey, staleAt] of this.triggerSeen) {
          if (now - staleAt > TRIGGER_DEDUPE_MS) this.triggerSeen.delete(staleKey);
        }
      }
    }
    if (task.lastTriggeredAt && now - task.lastTriggeredAt < TRIGGER_MIN_INTERVAL_MS) return null;
    await this.scheduledTasks.markTriggered(taskId, now);
    this.broadcastHost({ type: "scheduled.changed", id: taskId, action: "triggered" });
    const prompt = renderTriggerPrompt(task.prompt ?? task.name, event);
    const run = await this.executeScheduledTask(
      { ...task, prompt },
      now,
      { kind: event.kind, summary: triggerSummary(event), at: now },
    );
    return run;
  },

  async verifyWebhookToken(this: Ctx, taskId: string, token: string): Promise<boolean> {
    const task = await this.scheduledTasks.get(taskId);
    if (!task || task.trigger?.type !== "webhook" || !task.webhookTokenHash) return false;
    const provided = Buffer.from(hashWebhookToken(token), "hex");
    const expected = Buffer.from(task.webhookTokenHash, "hex");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  },

  async rotateScheduledWebhookToken(this: Ctx, taskId: string): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.rotateWebhookToken(taskId);
      this.broadcastHost({ type: "scheduled.changed", id: taskId, action: "updated" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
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

  async scheduledTasksView(this: Ctx, botId?: string): Promise<ScheduledTasksView> {
    const [view, bots] = await Promise.all([this.scheduledTasks.view(), this.scheduledTaskBots()]);
    if (!botId) return { ...view, bots };
    const workflows = await this.workflows.listWorkflows();
    const ownerOf = (task: ScheduledTaskView): string | undefined => {
      if (task.botId) return task.botId;
      if (!task.workflowId) return undefined;
      const workflow = workflows.find((entry) => entry.id === task.workflowId);
      return workflow ? workflowOwnerId(workflow) : undefined;
    };
    const tasks = view.tasks.filter((task) => ownerOf(task) === botId);
    const ownedIds = new Set(tasks.map((task) => task.id));
    return { tasks, runs: view.runs.filter((run) => ownedIds.has(run.taskId)), bots };
  },

  async createScheduledTask(this: Ctx, raw: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.create(raw);
      await this.syncFileTriggers();
      this.broadcastHost({ type: "scheduled.changed", id: view.id, action: "created" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async updateScheduledTask(this: Ctx, id: string, patch: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.update(id, patch);
      await this.syncFileTriggers();
      this.broadcastHost({ type: "scheduled.changed", id, action: "updated" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  },

  async setScheduledTaskEnabled(this: Ctx, id: string, enabled: boolean): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.setEnabled(id, enabled);
      await this.syncFileTriggers();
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
      await this.syncFileTriggers();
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
    trigger?: ScheduledTaskRunView["trigger"],
    options?: { internal?: boolean; idPrefix?: string },
  ): Promise<ScheduledTaskRunView> {
    const internal = options?.internal === true;
    const botId = task.botId ?? "";
    const prompt = task.prompt ?? "";
    if (task.workflowId) {
      const dispatched: ScheduledTaskRunView = {
        id: randomUUID(),
        taskId: task.id,
        taskName: task.name,
        botId,
        scheduledAt,
        startedAt: Date.now(),
        status: "running",
        ...(trigger ? { trigger } : {}),
      };
      if (!internal) {
        await this.scheduledTasks.addRun(task.id, dispatched);
        this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.started" });
      }
      const workflowRunId = await this.runWorkflowForTrigger(task.workflowId, trigger, {
        taskId: task.id,
        runId: dispatched.id,
      });
      const result = { ...dispatched, workflowRunId, summary: "已启动工作流：" + workflowRunId };
      if (!internal) {
        await this.scheduledTasks.patchRun(task.id, dispatched.id, { workflowRunId });
      }
      return result;
    }
    const run: ScheduledTaskRunView = {
      id: randomUUID(),
      taskId: task.id,
      taskName: task.name,
      botId,
      scheduledAt,
      startedAt: Date.now(),
      status: "running",
      ...(trigger ? { trigger } : {}),
    };
    let finalRun = run;
    let resolveCompletion: (() => void) | null = null;
    const completion = internal
      ? new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        })
      : null;
    if (!internal) {
      await this.scheduledTasks.addRun(task.id, run);
      this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.started" });
    }

    const finish = async (patch: Partial<ScheduledTaskRunView>): Promise<void> => {
      const patched = internal
        ? { ...finalRun, ...patch, endedAt: Date.now() }
        : await this.scheduledTasks.patchRun(task.id, run.id, {
            ...patch,
            endedAt: Date.now(),
          });
      if (patched) finalRun = patched;
      if (!internal) {
        this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.finished" });
      }
      if (!internal && patched && patch.status && patch.status !== "running") {
        void notificationDispatcher
          .dispatch(
            {
              kind: "run.finished",
              title: `${task.name} ${patch.status === "succeeded" ? "完成" : "失败"}`,
              message: patched.summary || patched.error || "定时任务已结束",
              status: patched.status,
              taskName: task.name,
              summary: patched.summary,
              error: patched.error,
              createdAt: patched.endedAt ?? Date.now(),
            },
            task.notifications,
            {
              callConnector: (input) => this.notificationCallConnector(input),
              resolveSecret: (ref) => this.notificationResolveSecret(ref),
              startSkill: (botId, prompt) => this.notificationStartSkill(botId, prompt),
              logger: this.logger,
            },
          )
          .then((deliveries) =>
            this.scheduledTasks.patchRun(task.id, run.id, { notifications: deliveries }),
          )
          .catch(() => undefined);
      }
      resolveCompletion?.();
    };

    let definition = null;
    try {
      definition = await this.registry.get(botId);
    } catch {
      definition = null;
    }
    if (!definition || definition.status !== "active") {
      await finish({ status: "failed", error: "BOT_UNAVAILABLE" });
      return finalRun;
    }
    const state = this.states.get(botId);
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
        const target = this.states.get(botId);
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
          event.id === botId &&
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
        const started = await this.startTurn(
          botId,
          prompt,
          (options?.idPrefix ?? "sched") + "-" + randomUUID(),
        );
        turnId = started.turnId;
        if (endedEarly) await finalize();
      } catch (error) {
        cleanup();
        await finish({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (completion) await completion;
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
        goal: prompt,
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
        (options?.idPrefix ?? "sched") + "-" + randomUUID(),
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
    if (completion) await completion;
    return finalRun;
  },
};

export type ScheduledApi = {
  [K in keyof typeof scheduledApi]: (...args: Parameters<(typeof scheduledApi)[K]>) => ReturnType<(typeof scheduledApi)[K]>;
};
