import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import { Cron } from "croner";
import type {
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTaskView,
  ScheduleRepeat,
  TaskTrigger,
  NotificationChannel,
} from "@hl/contracts";

export interface ScheduledTaskRecord extends ScheduledTaskView {
  runs: ScheduledTaskRunView[];
}

interface Persisted {
  schemaVersion: number;
  tasks: ScheduledTaskRecord[];
}

const SCHEMA_VERSION = 2;
const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2]);
const MAX_RUNS = 100;
/** 错过的触发点在这段时间内补跑一次；更早的只记 missed，不补跑，避免开机风暴 */
export const SCHEDULED_CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_NAME = 40;
const MAX_PROMPT = 2_000;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_WATCH_PATHS = 20;
const MAX_DEBOUNCE_MS = 60_000;
const MAX_TRIGGER_DESCRIPTION = 120;

/** webhook token 只以哈希落盘；校验时比较同样哈希后的值 */
export function hashWebhookToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class ScheduledTaskError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 422) {
    super(message);
    this.name = "ScheduledTaskError";
    this.code = code;
    this.status = status;
  }
}

function fail(code: string, message: string, status = 422): never {
  throw new ScheduledTaskError(code, message, status);
}

function dateKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    String(date.getFullYear()) +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate())
  );
}

/** 按宿主本地时区计算下一次触发；没有未来时刻时返回 null。weekday: 0=周日 … 6=周六 */
export function nextRunAfter(
  schedule: Pick<ScheduledTaskInput, "repeat" | "time" | "weekday" | "endDate" | "cron">,
  now: Date | number = Date.now(),
): number | null {
  const base = now instanceof Date ? now : new Date(now);
  if (schedule.repeat === "cron") {
    if (typeof schedule.cron !== "string" || !schedule.cron.trim()) return null;
    try {
      const job = new Cron(schedule.cron.trim(), { paused: true });
      const candidate = job.nextRun(base);
      if (!candidate) return null;
      if (schedule.endDate && dateKey(candidate) > schedule.endDate) return null;
      return candidate.getTime();
    } catch {
      return null;
    }
  }
  if (typeof schedule.time !== "string") return null;
  const match = TIME_PATTERN.exec(schedule.time);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const at = (day: Date): Date =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);

  const today = at(base);
  let candidate: Date;
  if (schedule.repeat === "once") {
    candidate = today;
  } else if (schedule.repeat === "daily") {
    candidate = today.getTime() > base.getTime()
      ? today
      : new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, hour, minute, 0, 0);
  } else {
    const target = schedule.weekday ?? 1;
    const delta = (target - base.getDay() + 7) % 7;
    const thisWeek = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + delta,
      hour,
      minute,
      0,
      0,
    );
    candidate =
      thisWeek.getTime() > base.getTime()
        ? thisWeek
        : new Date(
            base.getFullYear(),
            base.getMonth(),
            base.getDate() + delta + 7,
            hour,
            minute,
            0,
            0,
          );
  }
  if (candidate.getTime() <= base.getTime() && schedule.repeat === "once") return null;
  if (schedule.endDate && dateKey(candidate) > schedule.endDate) return null;
  return candidate.getTime();
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    fail("SCHEDULE_INVALID", label + " must be a non-empty string");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) fail("SCHEDULE_INVALID", label + " must be at most " + max + " chars");
  return trimmed;
}

export function normalizeScheduledTaskInput(raw: unknown, now = Date.now()): ScheduledTaskInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("SCHEDULE_INVALID", "task input must be an object");
  }
  const item = raw as Record<string, unknown>;
  const name = text(item.name, "name", MAX_NAME);
  let workflowId: string | undefined;
  if (item.workflowId !== undefined && item.workflowId !== null && item.workflowId !== "") {
    if (typeof item.workflowId !== "string" || !SAFE_ID.test(item.workflowId)) {
      fail("SCHEDULE_INVALID", "invalid workflowId");
    }
    workflowId = item.workflowId;
  }
  let prompt: string | undefined;
  if (item.prompt !== undefined && item.prompt !== null && item.prompt !== "") {
    prompt = text(item.prompt, "prompt", MAX_PROMPT);
  } else if (!workflowId) {
    fail("SCHEDULE_INVALID", "prompt or workflowId is required");
  }
  if (workflowId && prompt) {
    fail("SCHEDULE_INVALID", "prompt and workflowId are mutually exclusive");
  }
  let botId: string | undefined;
  if (item.botId !== undefined && item.botId !== null && item.botId !== "") {
    if (typeof item.botId !== "string" || !SAFE_ID.test(item.botId) || item.botId === "..") {
      fail("SCHEDULE_INVALID", "invalid botId");
    }
    botId = item.botId;
  } else if (!workflowId) {
    fail("SCHEDULE_INVALID", "invalid botId");
  }
  const repeat = item.repeat;
  if (repeat !== "once" && repeat !== "daily" && repeat !== "weekly" && repeat !== "cron") {
    fail("SCHEDULE_INVALID", "repeat must be once, daily, weekly or cron");
  }
  let cron: string | undefined;
  if (repeat === "cron") {
    if (typeof item.cron !== "string" || !item.cron.trim() || item.cron.trim().length > 120) {
      fail("SCHEDULE_INVALID", "cron must be a non-empty expression of at most 120 chars");
    }
    cron = item.cron.trim();
  } else if (typeof item.time !== "string" || !TIME_PATTERN.test(item.time)) {
    fail("SCHEDULE_INVALID", "time must be HH:mm (24h)");
  }
  let weekday: number | undefined;
  if (repeat === "weekly") {
    if (typeof item.weekday !== "number" || !Number.isInteger(item.weekday) || item.weekday < 0 || item.weekday > 6) {
      fail("SCHEDULE_INVALID", "weekday must be 0..6 for weekly tasks");
    }
    weekday = item.weekday;
  }
  let endDate: string | undefined;
  if (item.endDate !== undefined && item.endDate !== null && item.endDate !== "") {
    if (typeof item.endDate !== "string" || !DATE_PATTERN.test(item.endDate) || Number.isNaN(Date.parse(item.endDate))) {
      fail("SCHEDULE_INVALID", "endDate must be YYYY-MM-DD");
    }
    endDate = item.endDate;
  }
  let trigger: TaskTrigger | undefined;
  if (item.trigger !== undefined && item.trigger !== null) {
    if (typeof item.trigger !== "object" || Array.isArray(item.trigger)) {
      fail("SCHEDULE_INVALID", "trigger must be an object");
    }
    const rawTrigger = item.trigger as Record<string, unknown>;
    if (rawTrigger.type === "file") {
      if (
        !Array.isArray(rawTrigger.paths) ||
        rawTrigger.paths.length === 0 ||
        rawTrigger.paths.length > MAX_WATCH_PATHS ||
        rawTrigger.paths.some((value) => typeof value !== "string" || !value.trim() || !path.isAbsolute(value))
      ) {
        fail("SCHEDULE_INVALID", "file trigger needs 1..20 absolute paths");
      }
      if (rawTrigger.events !== undefined) {
        if (
          !Array.isArray(rawTrigger.events) ||
          rawTrigger.events.some(
            (value) => value !== "add" && value !== "change" && value !== "unlink",
          )
        ) {
          fail("SCHEDULE_INVALID", "file trigger events must be add, change or unlink");
        }
      }
      if (
        rawTrigger.debounceMs !== undefined &&
        (typeof rawTrigger.debounceMs !== "number" ||
          !Number.isInteger(rawTrigger.debounceMs) ||
          rawTrigger.debounceMs < 0 ||
          rawTrigger.debounceMs > MAX_DEBOUNCE_MS)
      ) {
        fail("SCHEDULE_INVALID", "debounceMs must be 0..60000");
      }
      trigger = {
        type: "file",
        paths: rawTrigger.paths.map((value) => String(value)),
        ...(rawTrigger.events === undefined
          ? {}
          : { events: rawTrigger.events as Array<"add" | "change" | "unlink"> }),
        ...(typeof rawTrigger.debounceMs === "number" ? { debounceMs: rawTrigger.debounceMs } : {}),
      };
    } else if (rawTrigger.type === "webhook") {
      if (
        rawTrigger.description !== undefined &&
        (typeof rawTrigger.description !== "string" ||
          rawTrigger.description.length > MAX_TRIGGER_DESCRIPTION)
      ) {
        fail("SCHEDULE_INVALID", "webhook description must be at most 120 chars");
      }
      trigger = {
        type: "webhook",
        ...(typeof rawTrigger.description === "string"
          ? { description: rawTrigger.description }
          : {}),
      };
    } else {
      fail("SCHEDULE_INVALID", "trigger type must be file or webhook");
    }
  }
  let notifications: NotificationChannel[] | undefined;
  if (item.notifications !== undefined && item.notifications !== null) {
    if (!Array.isArray(item.notifications) || item.notifications.length > 10) {
      fail("SCHEDULE_INVALID", "notifications must be an array of at most 10 channels");
    }
    notifications = item.notifications.map((rawChannel) => {
      if (!rawChannel || typeof rawChannel !== "object") {
        fail("SCHEDULE_INVALID", "notification channel must be an object");
      }
      const channel = rawChannel as Record<string, unknown>;
      if (channel.type === "desktop") return { type: "desktop" as const };
      if (channel.type === "connector") {
        if (
          typeof channel.connectorId !== "string" ||
          !SAFE_ID.test(channel.connectorId) ||
          typeof channel.tool !== "string" ||
          !channel.tool.trim()
        ) {
          fail("SCHEDULE_INVALID", "connector notification needs connectorId and tool");
        }
        return {
          type: "connector" as const,
          connectorId: channel.connectorId,
          tool: channel.tool.trim(),
          ...(typeof channel.titleTemplate === "string" ? { titleTemplate: channel.titleTemplate } : {}),
          ...(typeof channel.messageTemplate === "string" ? { messageTemplate: channel.messageTemplate } : {}),
          ...(channel.input && typeof channel.input === "object"
            ? { input: channel.input as Record<string, string> }
            : {}),
          ...(Array.isArray(channel.secrets)
            ? { secrets: channel.secrets.filter((value): value is string => typeof value === "string") }
            : {}),
        };
      }
      if (channel.type === "skill") {
        if (
          typeof channel.botId !== "string" ||
          !SAFE_ID.test(channel.botId) ||
          typeof channel.skillName !== "string" ||
          !channel.skillName.trim() ||
          typeof channel.promptTemplate !== "string"
        ) {
          fail("SCHEDULE_INVALID", "skill notification needs botId, skillName and promptTemplate");
        }
        return {
          type: "skill" as const,
          botId: channel.botId,
          skillName: channel.skillName.trim(),
          promptTemplate: channel.promptTemplate,
        };
      }
      fail("SCHEDULE_INVALID", "notification channel type must be desktop, connector or skill");
    });
  }
  if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
    fail("SCHEDULE_INVALID", "enabled must be a boolean");
  }
  if (item.silent !== undefined && typeof item.silent !== "boolean") {
    fail("SCHEDULE_INVALID", "silent must be a boolean");
  }
  const input: ScheduledTaskInput = {
    name,
    ...(prompt ? { prompt } : {}),
    ...(botId ? { botId } : {}),
    ...(workflowId ? { workflowId } : {}),
    repeat: repeat as ScheduleRepeat,
    ...(typeof item.time === "string" ? { time: item.time } : {}),
    ...(cron === undefined ? {} : { cron }),
    ...(weekday === undefined ? {} : { weekday }),
    ...(endDate ? { endDate } : {}),
    ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
    ...(typeof item.silent === "boolean" ? { silent: item.silent } : {}),
    ...(trigger ? { trigger } : {}),
    ...(notifications ? { notifications } : {}),
  };
  if (!trigger && nextRunAfter(input, now) === null) {
    fail("SCHEDULE_INVALID", "schedule has no future occurrence");
  }
  return input;
}

export function scheduledTaskView(record: ScheduledTaskRecord): ScheduledTaskView {
  const { runs: _runs, ...view } = record;
  return view;
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, content, { mode: 0o600 });
  await renameWithRetry(temp, file);
}

/** 定时任务与其运行记录：单文件、串行写、加载时做崩溃恢复 */
export class ScheduledTaskStore {
  private readonly file: string;
  private chain: Promise<ScheduledTaskRecord[]> = Promise.resolve([]);
  private loaded = false;

  constructor(root: string) {
    this.file = path.join(root, "scheduled-tasks.json");
  }

  private async load(now: number): Promise<ScheduledTaskRecord[]> {
    let parsed: Persisted | null = null;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Persisted;
      if (
        raw &&
        SUPPORTED_SCHEMA_VERSIONS.has(raw.schemaVersion) &&
        Array.isArray(raw.tasks)
      ) {
        parsed = raw;
      }
    } catch {
      // 文件不存在或损坏：从空列表开始
    }
    const tasks = (parsed?.tasks ?? []).filter(
      (task): task is ScheduledTaskRecord =>
        !!task &&
          typeof task === "object" &&
          typeof task.id === "string" &&
          (!!task.botId || !!task.workflowId),
    );
    let changed = !parsed || parsed.schemaVersion !== SCHEMA_VERSION;
    for (const task of tasks) {
      task.runs = Array.isArray(task.runs) ? task.runs : [];
      for (const run of task.runs) {
        if (run.status === "running") {
          run.status = "interrupted";
          run.endedAt = now;
          run.error = "HOST_RESTARTED";
          changed = true;
        }
      }
      if (task.enabled && !task.trigger) {
        const dueAt = task.nextRunAt;
        // 窗口内的错过保留原 nextRunAt，交给 tick 补跑一次。
        const waitingCatchUp =
          dueAt > 0 && dueAt <= now && now - dueAt <= SCHEDULED_CATCH_UP_WINDOW_MS;
        if (!waitingCatchUp) {
          if (dueAt > 0 && dueAt < now - SCHEDULED_CATCH_UP_WINDOW_MS) {
            const missedRun: ScheduledTaskRunView = {
              id: "missed-" + randomUUID(),
              taskId: task.id,
              taskName: task.name,
              botId: task.botId ?? "",
              scheduledAt: dueAt,
              startedAt: now,
              endedAt: now,
              status: "missed",
              error: "MISSED_WINDOW",
            };
            task.runs = [missedRun, ...task.runs].slice(0, MAX_RUNS);
            changed = true;
          }
          const next = nextRunAfter(task, now);
          if (next === null) {
            task.enabled = false;
            task.nextRunAt = 0;
            changed = true;
          } else if (next !== task.nextRunAt) {
            task.nextRunAt = next;
            changed = true;
          }
        }
      }
    }
    if (changed) await this.persist(tasks);
    return tasks;
  }

  private async persist(tasks: ScheduledTaskRecord[]): Promise<void> {
    await atomicWrite(this.file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, tasks }, null, 2));
  }

  private read(now = Date.now()): Promise<ScheduledTaskRecord[]> {
    if (!this.loaded) {
      this.loaded = true;
      this.chain = this.load(now);
    }
    return this.chain;
  }

  private commit(tasks: ScheduledTaskRecord[]): Promise<ScheduledTaskRecord[]> {
    this.chain = this.chain
      .then(async () => {
        await this.persist(tasks);
        return tasks;
      })
      .catch(() => tasks);
    return this.chain;
  }

  async list(): Promise<ScheduledTaskRecord[]> {
    return [...(await this.read())];
  }

  async get(id: string): Promise<ScheduledTaskRecord | null> {
    return (await this.read()).find((task) => task.id === id) ?? null;
  }

  async view(): Promise<{ tasks: ScheduledTaskView[]; runs: ScheduledTaskRunView[] }> {
    const tasks = await this.read();
    const runs = tasks
      .flatMap((task) => task.runs)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_RUNS);
    return { tasks: tasks.map(scheduledTaskView), runs };
  }

  async create(raw: unknown, now = Date.now()): Promise<ScheduledTaskView> {
    const input = normalizeScheduledTaskInput(raw, now);
    const tasks = await this.read(now);
    const next = input.trigger ? 0 : nextRunAfter(input, now);
    if (next === null) fail("SCHEDULE_INVALID", "schedule has no future occurrence");
    const token = input.trigger?.type === "webhook" ? randomBytes(24).toString("base64url") : undefined;
    const record: ScheduledTaskRecord = {
      ...input,
      id: "sched-" + randomUUID(),
      enabled: input.enabled ?? true,
      nextRunAt: next,
      createdAt: now,
      updatedAt: now,
      runs: [],
      ...(token ? { webhookTokenHash: hashWebhookToken(token) } : {}),
    };
    await this.commit([...tasks, record]);
    const view = scheduledTaskView(record);
    if (token) view.webhookToken = token;
    return view;
  }

  async update(id: string, patch: unknown, now = Date.now()): Promise<ScheduledTaskView> {
    const tasks = await this.read(now);
    const index = tasks.findIndex((task) => task.id === id);
    if (index < 0) fail("SCHEDULE_NOT_FOUND", "scheduled task not found", 404);
    const existing = tasks[index]!;
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      fail("SCHEDULE_INVALID", "patch must be an object");
    }
    const merged = { ...existing, ...(patch as Record<string, unknown>) };
    const input = normalizeScheduledTaskInput(merged, now);
    const scheduleChanged =
      input.repeat !== existing.repeat ||
      input.time !== existing.time ||
      input.cron !== existing.cron ||
      input.weekday !== existing.weekday ||
      input.endDate !== existing.endDate ||
      JSON.stringify(input.trigger) !== JSON.stringify(existing.trigger);
    const next = input.trigger
      ? 0
      : scheduleChanged || existing.nextRunAt <= 0
        ? nextRunAfter(input, now)
        : existing.nextRunAt;
    const rotatedToken =
      input.trigger?.type === "webhook" &&
      (JSON.stringify(input.trigger) !== JSON.stringify(existing.trigger) ||
        !existing.webhookTokenHash)
        ? randomBytes(24).toString("base64url")
        : undefined;
    const updated: ScheduledTaskRecord = {
      ...existing,
      ...input,
      enabled: input.enabled ?? existing.enabled,
      nextRunAt: next ?? 0,
      updatedAt: now,
      webhookTokenHash: rotatedToken
        ? hashWebhookToken(rotatedToken)
        : input.trigger?.type === "webhook"
          ? existing.webhookTokenHash
          : undefined,
    };
    if (next === null) updated.enabled = false;
    if ((patch as Record<string, unknown>).trigger === null) delete updated.trigger;
    const nextTasks = [...tasks];
    nextTasks[index] = updated;
    await this.commit(nextTasks);
    const view = scheduledTaskView(updated);
    if (rotatedToken) view.webhookToken = rotatedToken;
    return view;
  }

  async setEnabled(id: string, enabled: boolean, now = Date.now()): Promise<ScheduledTaskView> {
    return this.update(id, { enabled }, now);
  }

  /** 轮换 webhook token；明文只在本次响应返回 */
  async rotateWebhookToken(id: string, now = Date.now()): Promise<ScheduledTaskView> {
    const tasks = await this.read(now);
    const index = tasks.findIndex((task) => task.id === id);
    if (index < 0) fail("SCHEDULE_NOT_FOUND", "scheduled task not found", 404);
    const existing = tasks[index]!;
    if (existing.trigger?.type !== "webhook") {
      fail("SCHEDULE_INVALID", "task is not a webhook trigger");
    }
    const token = randomBytes(24).toString("base64url");
    const updated: ScheduledTaskRecord = {
      ...existing,
      webhookTokenHash: hashWebhookToken(token),
      updatedAt: now,
    };
    const nextTasks = [...tasks];
    nextTasks[index] = updated;
    await this.commit(nextTasks);
    const view = scheduledTaskView(updated);
    view.webhookToken = token;
    return view;
  }

  async markTriggered(id: string, at = Date.now()): Promise<void> {
    const tasks = await this.read(at);
    const index = tasks.findIndex((task) => task.id === id);
    if (index < 0) return;
    const nextTasks = [...tasks];
    nextTasks[index] = { ...tasks[index]!, lastTriggeredAt: at, updatedAt: at };
    await this.commit(nextTasks);
  }

  /** 调度器领取一次触发后推进计划；先持久化再执行，避免重复触发 */
  async advance(
    id: string,
    scheduledAt: number,
    next: number | null,
    now = Date.now(),
  ): Promise<ScheduledTaskView | null> {
    const tasks = await this.read(now);
    const index = tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    const updated: ScheduledTaskRecord = {
      ...tasks[index]!,
      nextRunAt: next ?? 0,
      enabled: next === null ? false : tasks[index]!.enabled,
      lastRunAt: scheduledAt,
      updatedAt: now,
    };
    const nextTasks = [...tasks];
    nextTasks[index] = updated;
    await this.commit(nextTasks);
    return scheduledTaskView(updated);
  }

  async remove(id: string): Promise<boolean> {
    const tasks = await this.read();
    const existing = tasks.find((task) => task.id === id);
    if (!existing) return false;
    if (existing.runs.some((run) => run.status === "running")) {
      fail("SCHEDULE_RUNNING", "task has a running execution; wait before deleting", 409);
    }
    await this.commit(tasks.filter((task) => task.id !== id));
    return true;
  }

  async addRun(
    taskId: string,
    run: ScheduledTaskRunView,
  ): Promise<ScheduledTaskRunView | null> {
    const tasks = await this.read();
    const index = tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return null;
    const updated = { ...tasks[index]!, runs: [run, ...tasks[index]!.runs].slice(0, MAX_RUNS) };
    const nextTasks = [...tasks];
    nextTasks[index] = updated;
    await this.commit(nextTasks);
    return run;
  }

  async patchRun(
    taskId: string,
    runId: string,
    patch: Partial<ScheduledTaskRunView>,
  ): Promise<ScheduledTaskRunView | null> {
    const tasks = await this.read();
    const index = tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return null;
    const task = tasks[index]!;
    const runIndex = task.runs.findIndex((run) => run.id === runId);
    if (runIndex < 0) return null;
    const run = { ...task.runs[runIndex]!, ...patch };
    const runs = [...task.runs];
    runs[runIndex] = run;
    const nextTasks = [...tasks];
    nextTasks[index] = { ...task, runs };
    await this.commit(nextTasks);
    return run;
  }
}
