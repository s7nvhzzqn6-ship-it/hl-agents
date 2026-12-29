/**
 * 持久化审批门面：工作流人工卡点的创建/裁决/超时/重启恢复。
 * 工作流 run.context.approvals[approvalId] 记录裁决结果，恢复时不会重复执行已完成步骤。
 */
import type { HostEvent, WorkflowRunView } from "@hl/contracts";
import type { ApprovalCenterStore, DurableApprovalRecord } from "../approval-center.ts";
import type { WorkflowStore } from "@hl/domain-automation";

type ApprovalRequestedEvent = Extract<HostEvent, { type: "approval.requested" }>;

interface DurableApprovalCtx {
  approvalCenter: ApprovalCenterStore;
  approvalTimers: Map<string, NodeJS.Timeout>;
  workflows: WorkflowStore;
  closing?: boolean;
  isClosing?(): boolean;
  broadcastHost(event: HostEvent): void;
  continueWorkflowRun(runId: string): Promise<WorkflowRunView | null>;
  logger?: (event: Record<string, unknown>) => void;
  clearApprovalTimer(id: string): void;
  armApprovalTimer(record: DurableApprovalRecord): void;
  isApprovalActive(): boolean;
  expireDurableApproval(id: string): Promise<void>;
}

function toApprovalEvent(record: DurableApprovalRecord): ApprovalRequestedEvent {
  return {
    type: "approval.requested",
    id: record.id,
    botId: record.botId,
    tool: record.tool,
    risk: record.risk,
    input: record.input ?? "",
    createdAt: record.createdAt,
    ...(record.source ? { source: record.source } : {}),
    ...(record.title ? { title: record.title } : {}),
    ...(record.workflowRunId ? { workflowRunId: record.workflowRunId } : {}),
    ...(record.stepId ? { stepId: record.stepId } : {}),
    ...(record.context ? { context: record.context } : {}),
  };
}

async function writeRunDecision(
  ctx: DurableApprovalCtx,
  record: DurableApprovalRecord,
  decision: "approved" | "rejected",
  expired = false,
): Promise<WorkflowRunView | null> {
  if (record.kind !== "workflow" || !record.workflowRunId) return null;
  const run = await ctx.workflows.getRun(record.workflowRunId);
  if (!run) return null;
  const approvals = {
    ...((run.context.approvals as Record<string, unknown> | undefined) ?? {}),
  };
  approvals[record.id] = {
    decision,
    ...(expired ? { expired: true } : {}),
    decidedAt: record.decidedAt ?? Date.now(),
  };
  return await ctx.workflows.patchRun(run.id, {
    context: { ...run.context, approvals },
  });
}

export const approvalCenterApi = {
  isApprovalActive(this: DurableApprovalCtx): boolean {
    return this.isClosing ? !this.isClosing() : !this.closing;
  },

  clearApprovalTimer(this: DurableApprovalCtx, id: string): void {
    const timer = this.approvalTimers.get(id);
    if (timer) clearTimeout(timer);
    this.approvalTimers.delete(id);
  },

  armApprovalTimer(this: DurableApprovalCtx, record: DurableApprovalRecord): void {
    this.clearApprovalTimer(record.id);
    if (record.status !== "pending" || !this.isApprovalActive()) return;
    const delay = record.expiresAt - Date.now();
    if (delay <= 0) {
      void this.expireDurableApproval(record.id).catch(() => undefined);
      return;
    }
    // setTimeout 最大约 24.8 天；更长的审批分段重挂。
    const wait = Math.min(delay, 2_147_000_000);
    const timer = setTimeout(() => {
      this.approvalTimers.delete(record.id);
      const latest = this.approvalCenter.get(record.id);
      if (!latest || latest.status !== "pending") return;
      if (latest.expiresAt > Date.now()) {
        this.armApprovalTimer(latest);
        return;
      }
      void this.expireDurableApproval(record.id).catch(() => undefined);
    }, wait);
    timer.unref?.();
    this.approvalTimers.set(record.id, timer);
  },

  /** 启动流程所需的持久化审批：存在则复用；未决挂定时器；已裁决写回运行上下文。 */
  async ensureWorkflowApproval(
    this: DurableApprovalCtx,
    input: {
      id: string;
      runId: string;
      stepId: string;
      botId: string;
      title: string;
      context: string;
      timeoutMs: number;
    },
  ): Promise<"pending" | "approved" | "rejected" | "expired"> {
    await this.approvalCenter.expireDue().catch(() => undefined);
    const existed = this.approvalCenter.get(input.id);
    let record = await this.approvalCenter.ensureWorkflow(input);
    if (record.status === "pending" && !existed) {
      this.broadcastHost(toApprovalEvent(record));
    }
    if (record.status === "pending") {
      this.armApprovalTimer(record);
      return "pending";
    }
    // 重启/竞态恢复：审批已裁决但运行上下文里还没写入 → 补写后再让工作流继续。
    const decision = record.status === "approved" ? "approved" : "rejected";
    await writeRunDecision(this, record, decision, record.status === "expired");
    return record.status;
  },

  durableApprovalViews(this: DurableApprovalCtx, now = Date.now()): ApprovalRequestedEvent[] {
    return this.approvalCenter.listPending(now).map(toApprovalEvent);
  },

  durableApprovalBotId(this: DurableApprovalCtx, id: string): string | undefined {
    return this.approvalCenter.get(id)?.botId;
  },

  async durableResolveApproval(
    this: DurableApprovalCtx,
    id: string,
    approved: boolean,
  ): Promise<boolean> {
    const existing = this.approvalCenter.get(id);
    if (!existing) return false;
    if (existing.status !== "pending") {
      // 幂等：重复点击或恢复时补写运行上下文并继续。
      if (existing.kind === "workflow" && existing.workflowRunId) {
        await writeRunDecision(this, existing, existing.status === "approved" ? "approved" : "rejected", existing.status === "expired").catch(() => undefined);
        void this.continueWorkflowRun(existing.workflowRunId).catch(() => undefined);
      }
      return true;
    }
    const record = await this.approvalCenter.decide(id, approved);
    this.clearApprovalTimer(id);
    this.broadcastHost({ type: "approval.resolved", id, approved });
    if (record.kind === "workflow" && record.workflowRunId) {
      await writeRunDecision(this, record, approved ? "approved" : "rejected").catch(() => undefined);
      void this.continueWorkflowRun(record.workflowRunId).catch((error) => {
        this.logger?.({
          event: "web.approval.resume_failed",
          approvalId: id,
          runId: record.workflowRunId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return true;
  },

  /** 审批超时：按拒绝处理，写运行上下文并让工作流走 onReject/abort，然后继续推进。 */
  async expireDurableApproval(this: DurableApprovalCtx, id: string): Promise<void> {
    const existing = this.approvalCenter.get(id);
    if (!existing || existing.status !== "pending" || existing.expiresAt > Date.now() + 500) return;
    const record = await this.approvalCenter.decide(id, false, { expired: true });
    this.clearApprovalTimer(id);
    this.broadcastHost({ type: "approval.resolved", id, approved: false });
    if (record.kind === "workflow" && record.workflowRunId) {
      await writeRunDecision(this, record, "rejected", true).catch(() => undefined);
      void this.continueWorkflowRun(record.workflowRunId).catch(() => undefined);
    }
  },

  /** 启动时为尚未到期的待审批重新挂定时器（工作流恢复由 recoverWorkflowRuns 触发）。 */
  resumeApprovalTimers(this: DurableApprovalCtx): void {
    const now = Date.now();
    for (const record of this.approvalCenter.listPending(now)) {
      if (record.expiresAt > now) this.armApprovalTimer(record);
    }
  },
};

export type ApprovalCenterApi = {
  [K in keyof typeof approvalCenterApi]: (...args: Parameters<(typeof approvalCenterApi)[K]>) => ReturnType<(typeof approvalCenterApi)[K]>;
};
