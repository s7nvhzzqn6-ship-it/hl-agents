import { randomUUID, timingSafeEqual } from "node:crypto";
import type { ConnectorCallInput } from "@hl/domain-bots";
import type {
  BotOptionView,
  HostEvent,
  ScheduledTaskRunView,
  ScheduledTasksView,
  ScheduledTaskView,
  StartTurnResult,
} from "@hl/contracts";
import {
  hashWebhookToken,
  nextRunAfter,
  SCHEDULED_CATCH_UP_WINDOW_MS,
  ScheduledTaskError,
  ScheduledTaskStore,
  type ScheduledTaskRecord,
} from "./scheduled-tasks.ts";
import { FileTriggerWatcher } from "./file-watcher.ts";
import { detectSecret } from "@hl/domain-security";
import { NotificationDispatcher } from "./notifications.ts";
import { workflowOwnerId, type WorkflowStore } from "./workflows.ts";
import type { BotRegistry } from "@hl/domain-bots";
import { HttpError } from "@hl/contracts";

/** 定时执行等待 Turn / 内部任务终态的上限 */
const SCHEDULED_TIMEOUT_MS = 10 * 60 * 1000;
const TRIGGER_DEDUPE_MS = 5 * 60 * 1000;
const TRIGGER_MIN_INTERVAL_MS = 2_000;
const MAX_TRIGGER_PAYLOAD = 4_096;
const notificationDispatcher = new NotificationDispatcher();

/** 按 botId 稳定错开自动化任务分钟数（0–8），避免所有 Bot 在整点同时开跑压垮 Host */
export function automationStaggerMinute(botId: string): number {
  let hash = 0;
  for (let index = 0; index < botId.length; index += 1) {
    hash = (hash * 33 + botId.charCodeAt(index)) >>> 0;
  }
  return hash % 9;
}

function staggeredSeedCron(cron: string, botId: string): string {
  if (!cron.startsWith("0 ")) return cron;
  const minute = automationStaggerMinute(botId);
  return minute === 0 ? cron : minute + cron.slice(1);
}

/** Bot 出场时绑定的两个默认自动化（只读巡视 + 夜间记忆维护） */
export const BOT_AUTOMATION_SEEDS = [
  {
    name: "巡视",
    cron: "0 8,12,16,20 * * 1-5",
    prompt:
      "巡视（只读，不要执行实际任务、不要改动文件/配置、不要对外发消息、不要委派新任务）。" +
      "快速检查你职责范围内可读取的工作区、知识库和已知线索，找出 0–2 件真正值得用户现在知道或下一步推进的事项。" +
      "不要重复已经汇报过或已经完成的事项；没有值得提醒的，只回复「无新事项」。" +
      "有值得提醒的：调用 bot_notify_main（title 简短，detail 1–3 句，dedupeKey 稳定）写入收件箱；" +
      "不要在主对话里汇报，也不要代替用户做决定，更不要在本轮顺手修复问题。整个巡视控制在一轮内完成，不做大规模扫描。",
  },
  {
    name: "记忆维护",
    cron: "0 3 * * *",
    prompt:
      "记忆维护（夜间整理，静默）：回顾今天（本地时间 00:00 至今）发生的事，把值得长期留下的内容吸收好。" +
      "1) 今天有值得保留的经历、进展、决定或待跟进：用 daily_record 写 1–3 条简短每日记录，没有就跳过；" +
      "2) 今天有验证过的可复用经验或踩坑：用 knowledge_write 沉淀，宁缺毋滥，不写一次性细节与密钥；" +
      "3) 不执行新的用户任务，不改代码或工作区文件，不对外发消息，不修改人格或规则。" +
      "完成后只回一句整理结果（如「已整理：1 条记录」或「无补充」）。",
  },
] as const;

/** 后台任务结果是否值得进收件箱：过滤空回复与“无新事项”这类闲聊式收尾。 */
function isMeaningfulScheduledSummary(text: string): boolean {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length < 2) return false;
  if (/^(无新事项|无补充|无新增|无变化|一切正常|无需处理|没有需要提醒)[。.!！\s]*$/.test(cleaned)) {
    return false;
  }
  return true;
}

/**
 * 后台定时任务的结果不再进入任何 Bot 的聊天窗口，而是作为收件箱通知投递。
 * silent=true 的任务保持“只写运行记录”，除非 Bot 自己调用 bot_notify_main。
 */
async function deliverScheduledInbox(
  ctx: Ctx,
  task: ScheduledTaskRecord,
  botId: string,
  result: { status: string; summary?: string; error?: string; tools?: Array<{ name?: string; state?: string }> },
): Promise<void> {
  if (!ctx.publishNotice) return;
  if (task.silent === true) return;
  try {
    if (result.status === "succeeded") {
      const text = (result.summary ?? "").trim();
      if (!isMeaningfulScheduledSummary(text)) return;
      // 本轮已经调用过 bot_notify_main 时，通知正文已经入箱，不再追加重复摘要。
      const notified = result.tools?.some(
        (tool) => tool.name === "bot_notify_main" && tool.state === "done",
      );
      if (notified) return;
      await ctx.publishNotice({
        fromBotId: botId,
        title: task.name,
        detail: text.slice(0, 20_000),
        sourceType: "scheduled",
        taskName: task.name,
        dedupeKey: "scheduled:" + task.id,
      });
      return;
    }
    if (result.status === "failed") {
      await ctx.publishNotice({
        fromBotId: botId,
        title: `${task.name} 运行失败`,
        detail: result.error ? `错误：${result.error}` : "定时任务未能完成",
        sourceType: "failure",
        taskName: task.name,
        dedupeKey: "scheduled-failed:" + task.id,
      });
    }
  } catch (error) {
    ctx.logger?.({
      event: "web.scheduled.inbox_failed",
      taskId: task.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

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
        tools?: Array<{ name?: string; state?: string }>;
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
    options?: {
      forwardedBy?: string;
      attachments?: unknown;
      internal?: boolean;
      background?: boolean;
      kind?: "notice" | "scheduled";
      taskName?: string;
      silent?: boolean;
    },
  ): Promise<StartTurnResult>;
  executeScheduledTask(
    task: ScheduledTaskRecord,
    scheduledAt: number,
    trigger?: ScheduledTaskRunView["trigger"],
    options?: { internal?: boolean; idPrefix?: string; delayedByMs?: number },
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
  /** 把后台任务结果投递到主 Bot 收件箱（由宿主 inbox 门面提供） */
  publishNotice?(input: {
    fromBotId: string;
    title: string;
    detail?: string;
    dedupeKey?: string;
    sourceName?: string;
    sourceType?: "notice" | "scheduled" | "delegation" | "proactive" | "failure" | "reply" | "question";
    taskName?: string;
  }): Promise<{ id: string; deduped: boolean; muted?: boolean }>;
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

  /** 给 Bot 绑定默认自动化：巡视（工作日 8/12/16/20 点）与记忆维护（每晚 3 点）；已存在同名任务则跳过 */
  async bindBotAutomations(this: Ctx, botId: string): Promise<void> {
    const bot = await this.registry.get(botId);
    if (!bot) return;
    const existing = await this.scheduledTasks.list();
    const names = new Set(existing.filter((task) => task.botId === botId).map((task) => task.name));
    for (const seed of BOT_AUTOMATION_SEEDS) {
      if (names.has(seed.name)) continue;
      await this.scheduledTasks.create({
        name: seed.name,
        prompt: seed.prompt,
        botId,
        repeat: "cron",
        cron: staggeredSeedCron(seed.cron, botId),
        enabled: true,
        silent: true,
        notifications: [],
      });
    }
  },

  async startScheduler(this: Ctx, ): Promise<void> {
    let tasks = await this.scheduledTasks.list();
    // 旧版种子任务都在整点同时触发：迁移成按 botId 错开的分钟，避免多 Bot 同时启动压垮 Host。
    let staggered = false;
    for (const task of tasks) {
      if (!task.enabled || task.repeat !== "cron" || task.silent !== true || !task.botId) continue;
      const seed = BOT_AUTOMATION_SEEDS.find((item) => item.name === task.name);
      if (!seed || task.cron !== seed.cron) continue;
      const nextCron = staggeredSeedCron(seed.cron, task.botId);
      if (nextCron === task.cron) continue;
      await this.scheduledTasks.update(task.id, { cron: nextCron }).catch(() => undefined);
      staggered = true;
    }
    if (staggered) tasks = await this.scheduledTasks.list();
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
      const late = Math.max(0, now - scheduledAt);
      // 从“现在”而不是“上次计划时间”往后排，避免一次补跑多个错过的触发点。
      const next = nextRunAfter(task, now);
      await this.scheduledTasks.advance(task.id, scheduledAt, next, now);
      if (late > SCHEDULED_CATCH_UP_WINDOW_MS) {
        await this.scheduledTasks
          .addRun(task.id, {
            id: randomUUID(),
            taskId: task.id,
            taskName: task.name,
            botId: task.botId ?? "",
            scheduledAt,
            startedAt: now,
            endedAt: now,
            status: "missed",
            error: "MISSED_WINDOW",
          })
          .catch(() => null);
        this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.finished" });
        continue;
      }
      await this.executeScheduledTask(task, scheduledAt, undefined, {
        ...(late > 0 ? { delayedByMs: late } : {}),
      }).catch((error) => {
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
        ...(definition.group || state?.group ? { group: definition.group ?? state?.group } : {}),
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
    options?: { internal?: boolean; idPrefix?: string; delayedByMs?: number },
  ): Promise<ScheduledTaskRunView> {
    const internal = options?.internal === true;
    const delayedByMs = options?.delayedByMs ?? 0;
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
        ...(delayedByMs > 0 ? { delayedByMs } : {}),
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
      ...(delayedByMs > 0 ? { delayedByMs } : {}),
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
      if (!internal) {
        await deliverScheduledInbox(this, task, botId, { status: "failed", error: "BOT_UNAVAILABLE" });
      }
      return finalRun;
    }
    const state = this.states.get(botId);
    if (state?.record.turns.some((turn) => turn.status === "running")) {
      await finish({ status: "failed", error: "BOT_BUSY" });
      if (!internal) {
        await deliverScheduledInbox(this, task, botId, { status: "failed", error: "BOT_BUSY" });
      }
      return finalRun;
    }

    let cleanup: () => void = () => undefined;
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
      const rawSummary = turn.assistant?.content ?? "";
      await finish({
        status: succeeded ? "succeeded" : "failed",
        turnId,
        summary: rawSummary.slice(0, 1_000) || undefined,
        ...(succeeded ? {} : { error: turn.errorCode ?? "TURN_FAILED" }),
      });
      if (!internal) {
        await deliverScheduledInbox(this, task, botId, {
          status: succeeded ? "succeeded" : "failed",
          summary: rawSummary,
          ...(succeeded ? {} : { error: turn.errorCode ?? "TURN_FAILED" }),
          ...(turn.tools ? { tools: turn.tools } : {}),
        });
      }
      cleanup();
    };
    unsubscribe = this.subscribeHostEvents((event) => {
      if (event.type === "bot.changed" && event.id === botId && event.action === "turn.ended") {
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
        {
          // 后台运行永不进入聊天窗口：结果按任务是否静默决定只写运行记录或投递收件箱。
          background: true,
          kind: "scheduled",
          taskName: task.name,
          silent: true,
        },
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
  },
};

export type ScheduledApi = {
  [K in keyof typeof scheduledApi]: (...args: Parameters<(typeof scheduledApi)[K]>) => ReturnType<(typeof scheduledApi)[K]>;
};
