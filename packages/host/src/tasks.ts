import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isValidFactKey } from "./facts.ts";
import { keyInScope } from "./memory-scope.ts";
import { assertNoSecret } from "./secrets.ts";
import type {
  FactProposal,
  Material,
  MemoryScope,
  TaskBrief,
  TaskPriority,
  TaskResult,
  TaskStatus,
  TaskView,
} from "@hl/protocol";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_ID = 128;
const MAX_GOAL = 2_000;
const MAX_ACCEPTANCE = 20;
const MAX_ACCEPTANCE_ITEM = 500;
const MAX_MATERIALS = 20;
const MAX_MATERIAL_CONTENT = 8_000;
const MAX_MATERIAL_REF = 2_000;
const MAX_CONSTRAINTS = 20;
const MAX_CONSTRAINT_ITEM = 300;
const MAX_DO_NOT = 20;
const MAX_DO_NOT_ITEM = 300;
const MAX_SUMMARY = 4_000;
const MAX_CAVEATS = 20;
const MAX_CAVEAT = 500;
const MAX_DECISIONS = 20;
const MAX_DECISION = 500;
const MAX_FACTS = 20;
const MAX_FACT_KEY = 128;
const MAX_FACT_VALUE = 1_000;
const MAX_FACT_EVIDENCE = 1_000;
const MAX_NEXT = 1_000;
const MAX_SCOPE_KEYS = 100;
const MAX_SCOPE_KEY = 128;

/** 专助手不可绕过的通信边界；无论调用方传什么都会补齐 */
const DEFAULT_DO_NOT = [
  "不要直接联系用户；结果只回报主助手",
  "不要联络其他子 Bot；跨领域需求回报主助手",
];

export class TaskError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TaskError";
    this.code = code;
  }
}

export interface TaskBriefInput {
  taskId?: string;
  assigneeId: string;
  domain: string;
  goal: string;
  acceptance: string[];
  materials?: Material[];
  constraints?: string[];
  doNot?: string[];
  deadline?: string;
  priority?: TaskPriority;
  memoryScope?: Partial<MemoryScope>;
  followUpOf?: string;
}

/** 续跑时追加到原简报的内容；不改 goal 与 taskId */
export interface TaskBriefPatch {
  materials?: Material[];
  constraints?: string[];
  /** 用户决定，作为一条 text material 追加，label 固定为「用户决定」 */
  note?: string;
}

export interface TaskResultInput {
  taskId: string;
  status: TaskResult["status"];
  summary: string;
  deliverables?: Material[];
  caveats?: string[];
  factsToRemember?: FactProposal[];
  userDecisionsNeeded?: string[];
  nextSuggested?: string;
}

/** 历史影子 Turn → TaskRecord 的只读迁移输入 */
export interface LegacyTaskInput {
  taskId: string;
  assigneeId: string;
  domain: string;
  goal: string;
  acceptance: string[];
  memoryScope?: Partial<MemoryScope>;
  status: "succeeded" | "failed";
  summary: string;
  caveats?: string[];
  turnId: string;
  startedAt: string;
  endedAt: string;
  createdAt: string;
}

export interface TaskRecord {
  schemaVersion: 1;
  brief: TaskBrief;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  attempts: Array<{
    turnId: string;
    startedAt: string;
    endedAt?: string;
    status: "running" | "done" | "failed" | "interrupted";
    errorCode?: string;
  }>;
  transitions: Array<{ at: string; from: TaskStatus; to: TaskStatus; reason?: string }>;
  /** 执行中收到的补充材料；下一次 attempt 或结果回报时消费 */
  pendingFollowUp?: { at: string; note?: string };
  result?: TaskResult;
  /** 由历史影子 Turn 迁移；只读，不参与新的派发 */
  legacy?: { turnId: string; migratedAt: string };
}

const ALLOWED_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  draft: ["assigned", "cancelled"],
  assigned: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "needs_user", "cancelled"],
  needs_user: ["running", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

function fail(code: string, message: string): never {
  throw new TaskError(code, message);
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    fail("TASK_INVALID", label + " must be a non-empty string");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    fail("TASK_INVALID", label + " must be at most " + max + " characters");
  }
  return assertNoSecret(trimmed, label);
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail("TASK_INVALID", label + " must be a string");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max) {
    fail("TASK_INVALID", label + " must be at most " + max + " characters");
  }
  return assertNoSecret(trimmed, label);
}

function textList(
  value: unknown,
  label: string,
  maxItems: number,
  maxItem: number,
  required: boolean,
): string[] {
  if (value === undefined || value === null) {
    if (required) fail("TASK_INVALID", label + " is required");
    return [];
  }
  if (!Array.isArray(value)) fail("TASK_INVALID", label + " must be an array");
  const items: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !raw.trim()) {
      fail("TASK_INVALID", label + " must contain non-empty strings");
    }
    const item = raw.trim();
    if (item.length > maxItem) {
      fail("TASK_INVALID", label + " items must be at most " + maxItem + " characters");
    }
    items.push(assertNoSecret(item, label));
  }
  if (items.length > maxItems) {
    fail("TASK_INVALID", label + " must contain at most " + maxItems + " items");
  }
  if (required && items.length === 0) {
    fail("TASK_INVALID", label + " must contain at least one item");
  }
  return items;
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== "string") fail("TASK_INVALID", label + " is required");
  const id = value.trim();
  if (!SAFE_ID.test(id) || id === "." || id === ".." || id.length > MAX_ID) {
    fail("TASK_INVALID", "invalid " + label + ": " + id);
  }
  return id;
}

function normalizeMaterial(raw: unknown, index: number): Material {
  if (!raw || typeof raw !== "object") {
    fail("TASK_INVALID", "materials[" + index + "] must be an object");
  }
  const material = raw as Partial<Material>;
  const kind = material.kind;
  if (kind !== "text" && kind !== "file" && kind !== "link" && kind !== "record_ref") {
    fail("TASK_INVALID", "materials[" + index + "].kind is invalid");
  }
  const label = text(material.label, "materials[" + index + "].label", 200);
  const content = optionalText(material.content, "materials[" + index + "].content", MAX_MATERIAL_CONTENT);
  const ref = optionalText(material.ref, "materials[" + index + "].ref", MAX_MATERIAL_REF);
  if (kind === "text" && !content) {
    fail("TASK_INVALID", "materials[" + index + "].content is required for text");
  }
  if (kind !== "text" && !ref) {
    fail("TASK_INVALID", "materials[" + index + "].ref is required for " + kind);
  }
  return { kind, label, ...(content ? { content } : {}), ...(ref ? { ref } : {}) };
}

function normalizeMaterials(value: unknown, label: string): Material[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("TASK_INVALID", label + " must be an array");
  if (value.length > MAX_MATERIALS) {
    fail("TASK_INVALID", label + " must contain at most " + MAX_MATERIALS + " items");
  }
  return value.map((item, index) => normalizeMaterial(item, index));
}

function normalizeScopeKeys(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("TASK_INVALID", label + " must be an array");
  const keys: string[] = [];
  for (const raw of value) {
    const key = safeId(raw, label + " item");
    if (key.length > MAX_SCOPE_KEY) {
      fail("TASK_INVALID", label + " keys must be at most " + MAX_SCOPE_KEY + " characters");
    }
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length > MAX_SCOPE_KEYS) {
    fail("TASK_INVALID", label + " must contain at most " + MAX_SCOPE_KEYS + " keys");
  }
  return keys;
}

function normalizeMemoryScope(value: unknown): MemoryScope {
  const raw = (value ?? {}) as Partial<MemoryScope>;
  const readKeys = normalizeScopeKeys(raw.readKeys, "memoryScope.readKeys");
  const writeKeys = normalizeScopeKeys(raw.writeKeys, "memoryScope.writeKeys");
  for (const key of writeKeys) {
    if (!readKeys.includes(key)) {
      fail("TASK_INVALID", "memoryScope.writeKeys must be a subset of readKeys: " + key);
    }
  }
  return { readKeys, writeKeys, privateNotes: raw.privateNotes !== false };
}

function normalizePriority(value: unknown): TaskPriority {
  if (value === undefined || value === null) return "normal";
  if (value !== "low" && value !== "normal" && value !== "high" && value !== "urgent") {
    fail("TASK_INVALID", "priority is invalid");
  }
  return value;
}

function normalizeFact(raw: unknown, index: number): FactProposal {
  if (!raw || typeof raw !== "object") {
    fail("TASK_INVALID", "factsToRemember[" + index + "] must be an object");
  }
  const fact = raw as Partial<FactProposal>;
  const confidence = fact.confidence;
  if (confidence !== "high" && confidence !== "medium" && confidence !== "low") {
    fail("TASK_INVALID", "factsToRemember[" + index + "].confidence is invalid");
  }
  const key = safeId(fact.key, "factsToRemember[" + index + "].key");
  if (!isValidFactKey(key)) {
    fail("TASK_INVALID", "factsToRemember[" + index + "].key is not a valid fact key: " + key);
  }
  return {
    key,
    value: text(fact.value, "factsToRemember[" + index + "].value", MAX_FACT_VALUE),
    evidence: text(fact.evidence, "factsToRemember[" + index + "].evidence", MAX_FACT_EVIDENCE),
    confidence,
  };
}

/** 生成并校验 TaskBrief；taskId 缺省由宿主生成，不允许调用方覆盖幂等键 */
export function buildTaskBrief(input: TaskBriefInput, now: Date = new Date()): TaskBrief {
  if (!input || typeof input !== "object") fail("TASK_INVALID", "brief is required");
  const taskId = input.taskId ? safeId(input.taskId, "taskId") : "task-" + randomUUID();
  const deadline = optionalText(input.deadline, "deadline", 64);
  if (deadline && Number.isNaN(Date.parse(deadline))) {
    fail("TASK_INVALID", "deadline must be a valid ISO date");
  }
  // 为两条强制边界预留位置，调用方规则不得把它们挤掉
  const followUpOf = input.followUpOf ? safeId(input.followUpOf, "followUpOf") : undefined;
  const doNot = textList(
    input.doNot,
    "doNot",
    MAX_DO_NOT - DEFAULT_DO_NOT.length,
    MAX_DO_NOT_ITEM,
    false,
  );
  for (const rule of DEFAULT_DO_NOT) {
    if (!doNot.includes(rule)) doNot.push(rule);
  }
  return {
    taskId,
    assigneeId: safeId(input.assigneeId, "assigneeId"),
    domain: text(input.domain, "domain", 64),
    goal: text(input.goal, "goal", MAX_GOAL),
    acceptance: textList(input.acceptance, "acceptance", MAX_ACCEPTANCE, MAX_ACCEPTANCE_ITEM, true),
    materials: normalizeMaterials(input.materials, "materials"),
    constraints: textList(input.constraints, "constraints", MAX_CONSTRAINTS, MAX_CONSTRAINT_ITEM, false),
    doNot,
    ...(deadline ? { deadline } : {}),
    priority: normalizePriority(input.priority),
    memoryScope: normalizeMemoryScope(input.memoryScope),
    ...(followUpOf ? { followUpOf } : {}),
    createdAt: now.toISOString(),
  };
}

/** 校验专助手回报；needs_user 必须给出待用户决定项 */
export function buildTaskResult(input: TaskResultInput, now: Date = new Date()): TaskResult {
  if (!input || typeof input !== "object") fail("TASK_INVALID", "result is required");
  const status = input.status;
  if (status !== "succeeded" && status !== "failed" && status !== "needs_user") {
    fail("TASK_INVALID", "result.status is invalid");
  }
  const userDecisionsNeeded = textList(
    input.userDecisionsNeeded,
    "userDecisionsNeeded",
    MAX_DECISIONS,
    MAX_DECISION,
    false,
  );
  if (status === "needs_user" && userDecisionsNeeded.length === 0) {
    fail("TASK_INVALID", "needs_user requires userDecisionsNeeded");
  }
  const factsToRemember = input.factsToRemember === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(input.factsToRemember)) {
          fail("TASK_INVALID", "factsToRemember must be an array");
        }
        if (input.factsToRemember.length > MAX_FACTS) {
          fail("TASK_INVALID", "factsToRemember must contain at most " + MAX_FACTS + " items");
        }
        return input.factsToRemember.map((fact, index) => normalizeFact(fact, index));
      })();
  const nextSuggested = optionalText(input.nextSuggested, "nextSuggested", MAX_NEXT);
  return {
    taskId: safeId(input.taskId, "taskId"),
    status,
    summary: text(input.summary, "summary", MAX_SUMMARY),
    deliverables: normalizeMaterials(input.deliverables, "deliverables"),
    caveats: textList(input.caveats, "caveats", MAX_CAVEATS, MAX_CAVEAT, false),
    ...(factsToRemember && factsToRemember.length ? { factsToRemember } : {}),
    ...(userDecisionsNeeded.length ? { userDecisionsNeeded } : {}),
    ...(nextSuggested ? { nextSuggested } : {}),
    completedAt: now.toISOString(),
  };
}

/** 把用户决定、新材料与约束追加到简报；保留原任务身份 */
function appendToBrief(record: TaskRecord, patch: TaskBriefPatch): void {
  const noteAlreadyPresent =
    patch.note !== undefined &&
    record.brief.materials.some(
      (item) => item.kind === "text" && item.label === "用户决定" && item.content === patch.note,
    );
  const noteMaterial: Material | undefined =
    patch.note && !noteAlreadyPresent
      ? { kind: "text", label: "用户决定", content: patch.note }
      : undefined;
  const materials = [
    ...record.brief.materials,
    ...(patch.materials ?? []),
    ...(noteMaterial ? [noteMaterial] : []),
  ];
  const constraints = [...record.brief.constraints, ...(patch.constraints ?? [])];
  const brief = buildTaskBrief({
    ...record.brief,
    materials,
    constraints,
  });
  brief.createdAt = record.brief.createdAt;
  record.brief = brief;
}

export function taskView(record: TaskRecord): TaskView {
  return {
    taskId: record.brief.taskId,
    assigneeId: record.brief.assigneeId,
    domain: record.brief.domain,
    goal: record.brief.goal,
    status: record.status,
    priority: record.brief.priority ?? "normal",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    brief: record.brief,
    attempts: record.attempts,
    ...(record.pendingFollowUp ? { followUpPending: true } : {}),
    ...(record.result ? { result: record.result } : {}),
    ...(record.legacy ? { legacy: record.legacy } : {}),
  };
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return (
    value === "draft" ||
    value === "assigned" ||
    value === "running" ||
    value === "needs_user" ||
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled"
  );
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

/**
 * 任务库：一件任务一个文件，直属 dataDir/tasks，与 conversation.json 分库。
 * 单进程内所有写操作串行，避免读改写丢更新；跨进程由 host.lock 保证单实例。
 */
export class TaskStore {
  readonly root: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "tasks");
  }

  private file(taskId: string): string {
    return path.join(this.root, safeId(taskId, "taskId") + ".json");
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async create(input: TaskBriefInput, options: { status?: "draft" | "assigned" } = {}): Promise<TaskRecord> {
    const brief = buildTaskBrief(input);
    return this.enqueue(async () => {
      const file = this.file(brief.taskId);
      try {
        await readFile(file, "utf8");
        fail("TASK_EXISTS", "task already exists: " + brief.taskId);
      } catch (error) {
        if (error instanceof TaskError) throw error;
        if (!isMissing(error)) throw error;
      }
      const now = brief.createdAt;
      const status = options.status ?? "assigned";
      const record: TaskRecord = {
        schemaVersion: 1,
        brief,
        status,
        createdAt: now,
        updatedAt: now,
        attempts: [],
        transitions:
          status === "assigned"
            ? [{ at: now, from: "draft", to: "assigned", reason: "created" }]
            : [],
      };
      await atomicWrite(file, JSON.stringify(record, null, 2));
      return record;
    });
  }

  /**
   * 历史迁移：把影子 Turn 写成只读任务记录。
   * taskId 由调用方按 Turn 派生，重复导入会因文件已存在而失败。
   */
  async importLegacy(input: LegacyTaskInput): Promise<TaskRecord> {
    const brief = buildTaskBrief(
      {
        taskId: input.taskId,
        assigneeId: input.assigneeId,
        domain: input.domain,
        goal: input.goal,
        acceptance: input.acceptance,
        constraints: ["历史迁移记录：只读，原文保留在会话记录中"],
        memoryScope: input.memoryScope,
      },
      new Date(input.createdAt),
    );
    const result = buildTaskResult(
      {
        taskId: brief.taskId,
        status: input.status,
        summary: input.summary,
        caveats: input.caveats ?? ["由历史影子 Turn 迁移；不是专助手 TaskResult 原样回报"],
      },
      new Date(input.endedAt),
    );
    const turnId = safeId(input.turnId, "turnId");
    const migratedAt = new Date().toISOString();
    const record: TaskRecord = {
      schemaVersion: 1,
      brief,
      status: input.status,
      createdAt: brief.createdAt,
      updatedAt: input.endedAt,
      attempts: [
        {
          turnId,
          startedAt: input.startedAt,
          endedAt: input.endedAt,
          status: input.status === "failed" ? "failed" : "done",
        },
      ],
      transitions: [
        { at: input.startedAt, from: "assigned", to: "running", reason: "legacy import" },
        { at: input.endedAt, from: "running", to: input.status, reason: "legacy import" },
      ],
      result,
      legacy: { turnId, migratedAt },
    };
    return this.enqueue(async () => {
      const file = this.file(brief.taskId);
      try {
        await readFile(file, "utf8");
        fail("TASK_EXISTS", "task already exists: " + brief.taskId);
      } catch (error) {
        if (error instanceof TaskError) throw error;
        if (!isMissing(error)) throw error;
      }
      await atomicWrite(file, JSON.stringify(record, null, 2));
      return record;
    });
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    const file = this.file(taskId);
    try {
      return parseRecord(await readFile(file, "utf8"));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async list(filter: {
    status?: TaskStatus | TaskStatus[];
    assigneeId?: string;
    limit?: number;
  } = {}): Promise<TaskRecord[]> {
    let names: string[];
    try {
      names = (await readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const statuses = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : null;
    const records: TaskRecord[] = [];
    for (const name of names) {
      const record = parseRecord(await readFile(path.join(this.root, name), "utf8"));
      if (statuses && !statuses.has(record.status)) continue;
      if (filter.assigneeId && record.brief.assigneeId !== filter.assigneeId) continue;
      records.push(record);
    }
    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
    return records.slice(0, limit);
  }

  async listOpen(): Promise<TaskRecord[]> {
    return this.list({ status: ["assigned", "running", "needs_user"], limit: 500 });
  }

  /** assigned / needs_user → running；同一任务已有 running attempt 时拒绝 */
  async startAttempt(taskId: string, turnId: string): Promise<TaskRecord> {
    const safeTurn = safeId(turnId, "turnId");
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (record.status === "running") {
        fail("TASK_BUSY", "task already has a running attempt: " + taskId);
      }
      transition(record, "running", "attempt started");
      delete record.pendingFollowUp;
      record.attempts.push({
        turnId: safeTurn,
        startedAt: new Date().toISOString(),
        status: "running",
      });
      record.updatedAt = new Date().toISOString();
      await this.save(record);
      return record;
    });
  }

  /** needs_user 续跑：把用户决定与新材料追加到原简报，不改变 taskId */
  async appendBrief(taskId: string, patch: TaskBriefPatch): Promise<TaskRecord> {
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (record.status !== "needs_user") {
        fail("TASK_INVALID_STATE", "only needs_user tasks can be resumed: " + record.status);
      }
      appendToBrief(record, patch);
      record.updatedAt = new Date().toISOString();
      await this.save(record);
      return record;
    });
  }

  /** 未结案任务收到补充：立即追加到简报；running 时标记排队，下次 attempt 使用 */
  async queueFollowUp(taskId: string, patch: TaskBriefPatch): Promise<TaskRecord> {
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (
        record.status !== "assigned" &&
        record.status !== "running" &&
        record.status !== "needs_user"
      ) {
        fail("TASK_INVALID_STATE", "task is already terminal: " + record.status);
      }
      appendToBrief(record, patch);
      if (record.status === "running") {
        record.pendingFollowUp = {
          at: new Date().toISOString(),
          ...(patch.note ? { note: patch.note } : {}),
        };
      }
      record.updatedAt = new Date().toISOString();
      await this.save(record);
      return record;
    });
  }

  /** 写入 TaskResult 并结束当前 attempt；只接受 running 状态 */
  async finish(taskId: string, input: TaskResultInput): Promise<TaskRecord> {
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (record.status !== "running") {
        fail("TASK_INVALID_STATE", "task is not running: " + record.status);
      }
      const result = buildTaskResult(input);
      if (result.taskId !== record.brief.taskId) {
        fail("TASK_INVALID", "result.taskId does not match task");
      }
      if (result.factsToRemember?.length) {
        const allowed = record.brief.memoryScope.writeKeys;
        const kept = result.factsToRemember.filter((fact) => keyInScope(fact.key, allowed));
        const dropped = result.factsToRemember.length - kept.length;
        if (dropped > 0) {
          result.caveats.push(
            "有 " + dropped + " 条待记忆事实越出 memoryScope.writeKeys，已丢弃",
          );
        }
        if (kept.length > 0) result.factsToRemember = kept;
        else delete result.factsToRemember;
      }
      const now = new Date().toISOString();
      const attempt = [...record.attempts].reverse().find((entry) => entry.status === "running");
      if (attempt) {
        attempt.endedAt = now;
        attempt.status = result.status === "failed" ? "failed" : "done";
        if (result.status === "failed") attempt.errorCode = "TASK_FAILED";
      }
      if (record.pendingFollowUp) {
        result.caveats.push("执行中收到补充材料，本 attempt 未使用；材料已保留在简报中");
        delete record.pendingFollowUp;
      }
      restatus(record, result.status, "result recorded");
      record.result = result;
      record.updatedAt = now;
      await this.save(record);
      return record;
    });
  }

  async cancel(taskId: string, reason?: string): Promise<TaskRecord> {
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (record.status === "succeeded" || record.status === "failed" || record.status === "cancelled") {
        fail("TASK_INVALID_STATE", "task is already terminal: " + record.status);
      }
      const now = new Date().toISOString();
      const attempt = [...record.attempts].reverse().find((entry) => entry.status === "running");
      if (attempt) {
        attempt.endedAt = now;
        attempt.status = "interrupted";
        attempt.errorCode = "TASK_CANCELLED";
      }
      restatus(record, "cancelled", reason ?? "cancelled");
      delete record.pendingFollowUp;
      record.updatedAt = now;
      await this.save(record);
      return record;
    });
  }

  /** 执行中断：attempt 标记 interrupted，任务进入 failed，保留已完成信息 */
  async interrupt(taskId: string, errorCode: string): Promise<TaskRecord> {
    return this.enqueue(async () => {
      const record = await this.require(taskId);
      if (record.status !== "running") {
        fail("TASK_INVALID_STATE", "task is not running: " + record.status);
      }
      const now = new Date().toISOString();
      const attempt = [...record.attempts].reverse().find((entry) => entry.status === "running");
      if (attempt) {
        attempt.endedAt = now;
        attempt.status = "interrupted";
        attempt.errorCode = errorCode;
      }
      restatus(record, "failed", "attempt interrupted: " + errorCode);
      delete record.pendingFollowUp;
      record.updatedAt = now;
      await this.save(record);
      return record;
    });
  }

  private async require(taskId: string): Promise<TaskRecord> {
    const record = await this.get(taskId);
    if (!record) fail("TASK_NOT_FOUND", "task not found: " + taskId);
    return record;
  }

  private async save(record: TaskRecord): Promise<void> {
    await atomicWrite(this.file(record.brief.taskId), JSON.stringify(record, null, 2));
  }
}

function transition(record: TaskRecord, to: TaskStatus, reason?: string): void {
  const from = record.status;
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    fail("TASK_INVALID_STATE", "illegal transition " + from + " -> " + to);
  }
  const at = new Date().toISOString();
  record.status = to;
  record.transitions.push({ at, from, to, ...(reason ? { reason } : {}) });
  record.updatedAt = at;
}

function restatus(record: TaskRecord, to: TaskStatus, reason?: string): void {
  if (record.status === to) return;
  transition(record, to, reason);
}

function parseRecord(raw: string): TaskRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("TASK_CORRUPT", "task record is not valid JSON");
  }
  const record = parsed as Partial<TaskRecord> | null;
  if (
    !record ||
    record.schemaVersion !== 1 ||
    !record.brief ||
    typeof record.brief.taskId !== "string" ||
    !isTaskStatus(record.status) ||
    !Array.isArray(record.attempts) ||
    !Array.isArray(record.transitions)
  ) {
    fail("TASK_CORRUPT", "task record has an invalid shape");
  }
  return record as TaskRecord;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}

