/**
 * 持久化审批中心（工作流人工卡点）：
 * - 审批记录落盘到 approvals.json，重启后仍可裁决；
 * - 工作流运行自身在 context.approvals[approvalId] 保存裁决结果，断点恢复不会重复执行已完成步骤；
 * - 超时由宿主重新挂定时器（重启后按剩余时间恢复），超时按拒绝处理并让工作流走 onReject/abort。
 */
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";

export interface DurableApprovalRecord {
  id: string;
  kind: "workflow" | "tool";
  botId: string;
  tool: string;
  risk: string;
  input?: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "rejected" | "expired";
  decidedAt?: number;
  source?: "workflow";
  title?: string;
  context?: string;
  workflowRunId?: string;
  stepId?: string;
}

interface ApprovalFileState {
  approvals: DurableApprovalRecord[];
}

const MAX_RECORDS = 500;

function normalize(raw: unknown): DurableApprovalRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Partial<DurableApprovalRecord>;
  if (typeof entry.id !== "string" || typeof entry.botId !== "string" || typeof entry.tool !== "string") return null;
  const status = entry.status;
  return {
    id: entry.id,
    kind: entry.kind === "tool" ? "tool" : "workflow",
    botId: entry.botId,
    tool: entry.tool,
    risk: typeof entry.risk === "string" ? entry.risk : "workflow",
    ...(typeof entry.input === "string" ? { input: entry.input } : {}),
    createdAt: typeof entry.createdAt === "number" ? entry.createdAt : Date.now(),
    expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : Date.now() + 24 * 60 * 60 * 1000,
    status: status === "approved" || status === "rejected" || status === "expired" ? status : "pending",
    ...(typeof entry.decidedAt === "number" ? { decidedAt: entry.decidedAt } : {}),
    ...(entry.source === "workflow" ? { source: "workflow" } : {}),
    ...(typeof entry.title === "string" ? { title: entry.title } : {}),
    ...(typeof entry.context === "string" ? { context: entry.context } : {}),
    ...(typeof entry.workflowRunId === "string" ? { workflowRunId: entry.workflowRunId } : {}),
    ...(typeof entry.stepId === "string" ? { stepId: entry.stepId } : {}),
  };
}

export class ApprovalCenterStore {
  private readonly file: string;
  private approvals: DurableApprovalRecord[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "approvals.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<ApprovalFileState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ApprovalFileState>) : null),
    );
    this.approvals = Array.isArray(loaded.data?.approvals)
      ? loaded.data!.approvals.map(normalize).filter((entry): entry is DurableApprovalRecord => Boolean(entry))
      : [];
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, { approvals: this.approvals.slice(0, MAX_RECORDS) });
  }

  get(id: string): DurableApprovalRecord | null {
    const record = this.approvals.find((entry) => entry.id === id);
    return record ? { ...record } : null;
  }

  /** 待处理审批（未过期）；同步读内存，供 Today 等同步视图使用。 */
  listPending(now = Date.now(), filter: { botIds?: string[] } = {}): DurableApprovalRecord[] {
    const allowed = filter.botIds ? new Set(filter.botIds) : null;
    return this.approvals
      .filter((entry) => entry.status === "pending" && entry.expiresAt > now && (!allowed || allowed.has(entry.botId)))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => ({ ...entry }));
  }

  listAll(): DurableApprovalRecord[] {
    return this.approvals.slice().sort((a, b) => b.createdAt - a.createdAt).map((entry) => ({ ...entry }));
  }

  async expireDue(now = Date.now()): Promise<DurableApprovalRecord[]> {
    await this.load();
    return await this.enqueue(async () => {
      const expired: DurableApprovalRecord[] = [];
      for (const approval of this.approvals) {
        if (approval.status === "pending" && approval.expiresAt <= now) {
          approval.status = "expired";
          approval.decidedAt = now;
          expired.push({ ...approval });
        }
      }
      if (expired.length > 0) await this.persist();
      return expired;
    });
  }

  async ensureWorkflow(input: {
    id: string;
    runId: string;
    stepId: string;
    botId: string;
    title: string;
    context: string;
    timeoutMs: number;
  }): Promise<DurableApprovalRecord> {
    await this.load();
    return await this.enqueue(async () => {
      const now = Date.now();
      const existing = this.approvals.find((entry) => entry.id === input.id);
      if (existing) {
        if (existing.status === "pending" && existing.expiresAt <= now) {
          existing.status = "expired";
          existing.decidedAt = now;
          await this.persist();
        }
        return { ...existing };
      }
      const timeout = Math.min(Math.max(input.timeoutMs, 1_000), 31 * 24 * 60 * 60 * 1000);
      const record: DurableApprovalRecord = {
        id: input.id,
        kind: "workflow",
        botId: input.botId,
        tool: input.title,
        risk: "workflow",
        input: input.context,
        createdAt: now,
        expiresAt: now + timeout,
        status: "pending",
        source: "workflow",
        title: input.title,
        context: input.context,
        workflowRunId: input.runId,
        stepId: input.stepId,
      };
      this.approvals.unshift(record);
      if (this.approvals.length > MAX_RECORDS) this.approvals.length = MAX_RECORDS;
      await this.persist();
      return { ...record };
    });
  }

  async decide(id: string, approved: boolean, options: { expired?: boolean } = {}): Promise<DurableApprovalRecord> {
    await this.load();
    return await this.enqueue(async () => {
      const record = this.approvals.find((entry) => entry.id === id);
      if (!record) throw new HttpError(404, "APPROVAL_NOT_FOUND", "approval not found");
      if (record.status !== "pending") {
        if (record.status === (approved ? "approved" : "rejected")) return { ...record };
        return { ...record };
      }
      record.status = options.expired ? "expired" : approved ? "approved" : "rejected";
      record.decidedAt = Date.now();
      await this.persist();
      return { ...record };
    });
  }
}
