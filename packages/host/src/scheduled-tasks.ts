import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTaskView,
  ScheduleRepeat,
} from "@hl/protocol";

export interface ScheduledTaskRecord extends ScheduledTaskView {
  runs: ScheduledTaskRunView[];
}

interface Persisted {
  schemaVersion: 1;
  tasks: ScheduledTaskRecord[];
}

const SCHEMA_VERSION = 1;
const MAX_RUNS = 100;
const MAX_NAME = 40;
const MAX_PROMPT = 2_000;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
  schedule: Pick<ScheduledTaskInput, "repeat" | "time" | "weekday" | "endDate">,
  now: Date | number = Date.now(),
): number | null {
  const base = now instanceof Date ? now : new Date(now);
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
  const prompt = text(item.prompt, "prompt", MAX_PROMPT);
  if (typeof item.botId !== "string" || !SAFE_ID.test(item.botId) || item.botId === "..") {
    fail("SCHEDULE_INVALID", "invalid botId");
  }
  const repeat = item.repeat;
  if (repeat !== "once" && repeat !== "daily" && repeat !== "weekly") {
    fail("SCHEDULE_INVALID", "repeat must be once, daily or weekly");
  }
  if (typeof item.time !== "string" || !TIME_PATTERN.test(item.time)) {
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
  if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
    fail("SCHEDULE_INVALID", "enabled must be a boolean");
  }
  const input: ScheduledTaskInput = {
    name,
    prompt,
    botId: item.botId,
    repeat: repeat as ScheduleRepeat,
    time: item.time,
    ...(weekday === undefined ? {} : { weekday }),
    ...(endDate ? { endDate } : {}),
    ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
  };
  if (nextRunAfter(input, now) === null) {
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
  await rename(temp, file);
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
      if (raw?.schemaVersion === SCHEMA_VERSION && Array.isArray(raw.tasks)) parsed = raw;
    } catch {
      // 文件不存在或损坏：从空列表开始
    }
    const tasks = (parsed?.tasks ?? []).filter(
      (task): task is ScheduledTaskRecord =>
        !!task && typeof task === "object" && typeof task.id === "string" && !!task.botId,
    );
    let changed = !parsed;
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
      if (task.enabled) {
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
    const next = nextRunAfter(input, now);
    if (next === null) fail("SCHEDULE_INVALID", "schedule has no future occurrence");
    const record: ScheduledTaskRecord = {
      ...input,
      id: "sched-" + randomUUID(),
      enabled: input.enabled ?? true,
      nextRunAt: next,
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    await this.commit([...tasks, record]);
    return scheduledTaskView(record);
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
      input.weekday !== existing.weekday ||
      input.endDate !== existing.endDate;
    const next = scheduleChanged || existing.nextRunAt <= 0
      ? nextRunAfter(input, now)
      : existing.nextRunAt;
    const updated: ScheduledTaskRecord = {
      ...existing,
      ...input,
      enabled: input.enabled ?? existing.enabled,
      nextRunAt: next ?? 0,
      updatedAt: now,
    };
    if (next === null) updated.enabled = false;
    const nextTasks = [...tasks];
    nextTasks[index] = updated;
    await this.commit(nextTasks);
    return scheduledTaskView(updated);
  }

  async setEnabled(id: string, enabled: boolean, now = Date.now()): Promise<ScheduledTaskView> {
    return this.update(id, { enabled }, now);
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
