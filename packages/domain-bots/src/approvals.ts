import { randomUUID } from "node:crypto";
import type { HostEvent } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

type PendingToolApproval = {
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
  botId: string;
};

type PendingWorkflowApproval = {
  runId: string;
  stepId: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
};

/** 工具审批与工作流人工卡点共用的状态。 */
interface Ctx {
  hostSubscribers: { size: number };
  pendingApprovals: Map<string, PendingToolApproval>;
  workflowApprovals: Map<string, PendingWorkflowApproval>;
  broadcastHost(event: HostEvent): void;
}

export const approvals = {
  /** 危险工具执行前的用户确认；无 UI 连接时直接拒绝，定时任务不会无限等待。 */
  async requestToolApproval(
    this: Ctx,
    botId: string,
    tool: string,
    risk: string,
    input: unknown,
  ): Promise<boolean> {
    if (this.hostSubscribers.size === 0) return false;
    const id = "approval-" + randomUUID();
    const preview = JSON.stringify(input).slice(0, 4_000);
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(id);
        this.broadcastHost({ type: "approval.resolved", id, approved: false });
        resolve(false);
      }, 120_000);
      timer.unref?.();
      this.pendingApprovals.set(id, { resolve, timer, botId });
      this.broadcastHost({
        type: "approval.requested",
        id,
        botId,
        tool,
        risk,
        input: preview,
        createdAt: Date.now(),
      });
    });
  },

  resolveApproval(this: Ctx, id: string, approved: boolean): void {
    const workflow = this.workflowApprovals.get(id);
    if (workflow) {
      clearTimeout(workflow.timer);
      this.workflowApprovals.delete(id);
      workflow.resolve(approved);
      this.broadcastHost({ type: "approval.resolved", id, approved });
      return;
    }
    const pending = this.pendingApprovals.get(id);
    if (!pending) throw new HttpError(404, "APPROVAL_NOT_FOUND", "approval not found");
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(id);
    pending.resolve(approved);
    this.broadcastHost({ type: "approval.resolved", id, approved });
  },

  /** 人工卡点：复用审批事件与 API，但保留独立 id 与超时。 */
  async requestWorkflowApproval(
    this: Ctx,
    input: {
      id: string;
      runId: string;
      stepId: string;
      botId: string;
      title: string;
      context: string;
      timeoutMs: number;
    },
  ): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.workflowApprovals.delete(input.id);
        this.broadcastHost({ type: "approval.resolved", id: input.id, approved: false });
        resolve(false);
      }, Math.min(Math.max(input.timeoutMs, 1_000), 2_147_000_000));
      timer.unref?.();
      this.workflowApprovals.set(input.id, {
        runId: input.runId,
        stepId: input.stepId,
        resolve,
        timer,
      });
      this.broadcastHost({
        type: "approval.requested",
        id: input.id,
        botId: input.botId,
        tool: input.title,
        risk: "workflow",
        input: input.context,
        createdAt: Date.now(),
        source: "workflow",
        title: input.title,
        workflowRunId: input.runId,
        stepId: input.stepId,
        context: input.context,
      });
    });
  },
};

export type Approvals = {
  [K in keyof typeof approvals]: (
    ...args: Parameters<(typeof approvals)[K]>
  ) => ReturnType<(typeof approvals)[K]>;
};
