import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import type {
  NotificationChannel,
  WorkflowDefinition,
  WorkflowRunView,
  WorkflowStep,
  WorkflowsView,
} from "@hl/contracts";

interface Persisted {
  schemaVersion: number;
  workflows: WorkflowDefinition[];
  runs: WorkflowRunView[];
}

const SCHEMA_VERSION = 1;
const MAX_RUNS = 100;
const MAX_WORKFLOWS = 100;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;

export class WorkflowError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 422) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    this.status = status;
  }
}

function fail(code: string, message: string, status = 422): never {
  throw new WorkflowError(code, message, status);
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, content, { mode: 0o600 });
  await renameWithRetry(temp, file);
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) fail("WORKFLOW_INVALID", label + " must be a non-empty string");
  const trimmed = value.trim();
  if (trimmed.length > max) fail("WORKFLOW_INVALID", label + " must be at most " + max + " chars");
  return trimmed;
}

/** 工作流归属：新定义用 botId；旧定义退回第一个 Bot 步骤。 */
export function workflowOwnerId(workflow: WorkflowDefinition): string | undefined {
  if (workflow.botId) return workflow.botId;
  const agent = workflow.steps.find(
    (step): step is Extract<WorkflowStep, { type: "agent" }> => step.type === "agent",
  );
  return agent?.botId;
}

/** 归一化工作流定义；步骤 id 唯一，条件目标必须指向存在的步骤。 */
export function normalizeWorkflowDefinition(raw: unknown, now = Date.now()): WorkflowDefinition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("WORKFLOW_INVALID", "workflow must be an object");
  }
  const item = raw as Record<string, unknown>;
  const name = text(item.name, "name", 60);
  if (!Array.isArray(item.steps) || item.steps.length === 0 || item.steps.length > 50) {
    fail("WORKFLOW_INVALID", "steps must contain 1..50 entries");
  }
  const ids = new Set<string>();
  const steps = item.steps.map((rawStep) => {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      fail("WORKFLOW_INVALID", "step must be an object");
    }
    const step = rawStep as Record<string, unknown>;
    const id = text(step.id, "step.id", 80);
    if (!SAFE_ID.test(id) || ids.has(id)) fail("WORKFLOW_INVALID", "duplicate or invalid step id: " + id);
    ids.add(id);
    const label = typeof step.label === "string" ? step.label.slice(0, 80) : id;
    if (step.type === "agent") {
      if (
        typeof step.botId !== "string" ||
        !SAFE_ID.test(step.botId) ||
        typeof step.prompt !== "string" ||
        !step.prompt.trim()
      ) {
        fail("WORKFLOW_INVALID", "agent step needs botId and prompt");
      }
      return {
        id,
        label,
        type: "agent" as const,
        botId: step.botId,
        prompt: step.prompt.slice(0, 2_000),
        ...(typeof step.outputKey === "string" ? { outputKey: step.outputKey.slice(0, 40) } : {}),
      };
    }
    if (step.type === "condition") {
      if (
        typeof step.expression !== "string" ||
        !step.expression.trim() ||
        typeof step.onTrue !== "string" ||
        typeof step.onFalse !== "string"
      ) {
        fail("WORKFLOW_INVALID", "condition step needs expression, onTrue and onFalse");
      }
      return {
        id,
        label,
        type: "condition" as const,
        expression: step.expression.slice(0, 2_000),
        onTrue: step.onTrue,
        onFalse: step.onFalse,
      };
    }
    if (step.type === "approval") {
      if (typeof step.title !== "string" || !step.title.trim()) {
        fail("WORKFLOW_INVALID", "approval step needs title");
      }
      if (step.timeoutMs !== undefined && (typeof step.timeoutMs !== "number" || step.timeoutMs < 1_000)) {
        fail("WORKFLOW_INVALID", "timeoutMs must be at least 1000");
      }
      return {
        id,
        label,
        type: "approval" as const,
        title: step.title.slice(0, 120),
        ...(typeof step.timeoutMs === "number" ? { timeoutMs: step.timeoutMs } : {}),
        onReject: step.onReject === "abort" ? "abort" : String(step.onReject ?? "abort"),
      };
    }
    if (step.type === "notify") {
      if (typeof step.message !== "string" || !Array.isArray(step.channels)) {
        fail("WORKFLOW_INVALID", "notify step needs message and channels");
      }
      return {
        id,
        label,
        type: "notify" as const,
        message: step.message.slice(0, 2_000),
        channels: step.channels as NotificationChannel[],
      };
    }
    if (step.type === "wait") {
      if (typeof step.durationMs !== "number" && typeof step.untilCron !== "string") {
        fail("WORKFLOW_INVALID", "wait step needs durationMs or untilCron");
      }
      return {
        id,
        label,
        type: "wait" as const,
        ...(typeof step.durationMs === "number" ? { durationMs: step.durationMs } : {}),
        ...(typeof step.untilCron === "string" ? { untilCron: step.untilCron } : {}),
      };
    }
    fail("WORKFLOW_INVALID", "unknown step type: " + String(step.type));
  });
  for (const step of steps) {
    if (step.type === "condition") {
      if (!ids.has(step.onTrue) || !ids.has(step.onFalse)) {
        fail("WORKFLOW_INVALID", "condition targets must reference existing steps");
      }
      if (step.onTrue === step.id || step.onFalse === step.id) {
        fail("WORKFLOW_INVALID", "condition must not jump to itself");
      }
    }
    if (step.type === "approval" && step.onReject !== "abort") {
      if (!ids.has(step.onReject)) {
        fail("WORKFLOW_INVALID", "onReject must be abort or an existing step");
      }
      if (step.onReject === step.id) {
        fail("WORKFLOW_INVALID", "approval must not reject to itself");
      }
    }
  }
  return {
    id: typeof item.id === "string" && SAFE_ID.test(item.id) ? item.id : "wf-" + randomUUID(),
    name,
    ...(typeof item.botId === "string" && SAFE_ID.test(item.botId) ? { botId: item.botId } : {}),
    steps,
    enabled: item.enabled !== false,
    draft: item.draft !== false,
    ...(Array.isArray(item.notifications)
      ? { notifications: item.notifications as WorkflowDefinition["notifications"] }
      : {}),
    createdAt: typeof item.createdAt === "number" ? item.createdAt : now,
    updatedAt: now,
  };
}

/** 工作流定义与运行实例：单文件、串行写、崩溃恢复。 */
export class WorkflowStore {
  private readonly file: string;
  private chain: Promise<{ workflows: WorkflowDefinition[]; runs: WorkflowRunView[] }> = Promise.resolve({
    workflows: [],
    runs: [],
  });
  private loaded = false;

  constructor(root: string) {
    this.file = path.join(root, "workflows.json");
  }

  private async load(now: number): Promise<{ workflows: WorkflowDefinition[]; runs: WorkflowRunView[] }> {
    let parsed: Persisted | null = null;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Persisted;
      if (raw?.schemaVersion === SCHEMA_VERSION && Array.isArray(raw.workflows) && Array.isArray(raw.runs)) {
        parsed = raw;
      }
    } catch {
      // 文件不存在或损坏：从空列表开始
    }
    const workflows = (parsed?.workflows ?? []).filter(
      (entry): entry is WorkflowDefinition => !!entry && typeof entry.id === "string",
    );
    const runs = (parsed?.runs ?? []).filter(
      (entry): entry is WorkflowRunView => !!entry && typeof entry.id === "string",
    );
    let changed = !parsed;
    for (const run of runs) {
      if (run.status === "running") {
        run.status = "interrupted";
        run.error = "HOST_RESTARTED";
        run.endedAt = now;
        for (const record of run.stepRecords) {
          if (record.status === "running") record.status = "interrupted";
        }
        changed = true;
      }
      run.stepRecords = Array.isArray(run.stepRecords) ? run.stepRecords : [];
      run.context = run.context && typeof run.context === "object" ? run.context : {};
    }
    const data = { workflows: workflows.slice(0, MAX_WORKFLOWS), runs: runs.slice(0, MAX_RUNS) };
    if (changed) await this.persist(data);
    return data;
  }

  private async persist(data: {
    workflows: WorkflowDefinition[];
    runs: WorkflowRunView[];
  }): Promise<void> {
    await atomicWrite(this.file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...data }, null, 2));
  }

  private read(now = Date.now()): Promise<{ workflows: WorkflowDefinition[]; runs: WorkflowRunView[] }> {
    if (!this.loaded) {
      this.loaded = true;
      this.chain = this.load(now);
    }
    return this.chain;
  }

  private commit(data: {
    workflows: WorkflowDefinition[];
    runs: WorkflowRunView[];
  }): Promise<void> {
    this.chain = this.chain
      .then(async () => {
        await this.persist(data);
        return data;
      })
      .catch(async () => ({ workflows: data.workflows, runs: data.runs }));
    return this.chain.then(() => undefined);
  }

  async listWorkflows(): Promise<WorkflowDefinition[]> {
    return [...(await this.read()).workflows];
  }

  async getWorkflow(id: string): Promise<WorkflowDefinition | null> {
    return (await this.read()).workflows.find((entry) => entry.id === id) ?? null;
  }

  async saveWorkflow(raw: unknown, now = Date.now()): Promise<WorkflowDefinition> {
    const definition = normalizeWorkflowDefinition(raw, now);
    const data = await this.read(now);
    const existing = data.workflows.find((entry) => entry.id === definition.id);
    if (!existing && data.workflows.length >= MAX_WORKFLOWS) {
      fail("WORKFLOW_LIMIT", "workflow limit reached", 409);
    }
    const saved: WorkflowDefinition = {
      ...definition,
      ...(definition.botId === undefined && existing?.botId ? { botId: existing.botId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const workflows = existing
      ? data.workflows.map((entry) => (entry.id === saved.id ? saved : entry))
      : [...data.workflows, saved];
    await this.commit({ ...data, workflows });
    return saved;
  }

  async removeWorkflow(id: string): Promise<boolean> {
    const data = await this.read();
    if (!data.workflows.some((entry) => entry.id === id)) return false;
    await this.commit({ ...data, workflows: data.workflows.filter((entry) => entry.id !== id) });
    return true;
  }

  async setWorkflowEnabled(id: string, enabled: boolean, now = Date.now()): Promise<WorkflowDefinition | null> {
    const data = await this.read(now);
    const existing = data.workflows.find((entry) => entry.id === id);
    if (!existing) return null;
    const updated = { ...existing, enabled, updatedAt: now };
    await this.commit({
      ...data,
      workflows: data.workflows.map((entry) => (entry.id === id ? updated : entry)),
    });
    return updated;
  }

  async listRuns(): Promise<WorkflowRunView[]> {
    return [...(await this.read()).runs];
  }

  async getRun(id: string): Promise<WorkflowRunView | null> {
    return (await this.read()).runs.find((entry) => entry.id === id) ?? null;
  }

  async createRun(run: WorkflowRunView): Promise<WorkflowRunView> {
    const data = await this.read();
    const runs = [run, ...data.runs].slice(0, MAX_RUNS);
    await this.commit({ ...data, runs });
    return run;
  }

  async patchRun(id: string, patch: Partial<WorkflowRunView>): Promise<WorkflowRunView | null> {
    const data = await this.read();
    const existing = data.runs.find((entry) => entry.id === id);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    await this.commit({
      ...data,
      runs: data.runs.map((entry) => (entry.id === id ? updated : entry)),
    });
    return updated;
  }

  /** 取消运行中的工作流：running/waiting 步骤与整轮置为 cancelled（阶段 3）。 */
  async cancelRun(id: string, now = Date.now()): Promise<WorkflowRunView | null> {
    const data = await this.read();
    const existing = data.runs.find((entry) => entry.id === id);
    if (!existing) return null;
    if (existing.status !== "running" && existing.status !== "waiting" && existing.status !== "waiting_approval") return existing;
    const updated: WorkflowRunView = {
      ...existing,
      status: "cancelled",
      endedAt: now,
      stepRecords: existing.stepRecords.map((record) =>
        record.status === "running" || record.status === "waiting" || record.status === "waiting_approval"
          ? { ...record, status: "interrupted", endedAt: now, error: "CANCELLED" }
          : record,
      ),
    };
    await this.commit({
      ...data,
      runs: data.runs.map((entry) => (entry.id === id ? updated : entry)),
    });
    return updated;
  }

  async view(bots: WorkflowsView["bots"]): Promise<WorkflowsView> {
    const data = await this.read();
    return {
      workflows: data.workflows,
      runs: [...data.runs].sort((a, b) => b.startedAt - a.startedAt),
      bots,
    };
  }
}
