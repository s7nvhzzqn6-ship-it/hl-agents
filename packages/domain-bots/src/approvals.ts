import { randomUUID } from "node:crypto";
import type { HostEvent } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

type ApprovalRequestedEvent = Extract<HostEvent, { type: "approval.requested" }>;

type PendingToolApproval = {
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
  botId: string;
  event: ApprovalRequestedEvent;
};

type PendingWorkflowApproval = {
  runId: string;
  stepId: string;
  botId: string;
  event: ApprovalRequestedEvent;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
};

/** 工具审批与工作流人工卡点共用的状态。 */
interface Ctx {
  hostSubscribers: { size: number };
  pendingApprovals: Map<string, PendingToolApproval>;
  workflowApprovals: Map<string, PendingWorkflowApproval>;
  toolApprovalHandlerFor?: (botId: string) => ((tool: string, risk: string, input: unknown) => Promise<boolean>) | undefined;
  broadcastHost(event: HostEvent): void;
  /** 持久化审批中心（工作流卡点等）；宿主未注入时退回旧的纯内存行为。 */
  durableApprovalViews?(): ApprovalRequestedEvent[];
  durableApprovalBotId?(id: string): string | undefined;
  durableResolveApproval?(id: string, approved: boolean): Promise<boolean>;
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
    // 群聊成员回合有独立的审批作用域与事件，优先交给活跃的房间回合处理。
    const delegated = this.toolApprovalHandlerFor?.(botId);
    if (delegated) return await delegated(tool, risk, input);
    // 无 SSE 订阅不再立即拒绝：客户端可通过 /api/approvals 补偿；超时仍会安全拒绝。
    const id = "approval-" + randomUUID();
    const preview = JSON.stringify(input).slice(0, 4_000);
    const event: ApprovalRequestedEvent = {
      type: "approval.requested", id, botId, tool, risk, input: preview, createdAt: Date.now(),
    };
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(id);
        this.broadcastHost({ type: "approval.resolved", id, approved: false });
        resolve(false);
      }, 120_000);
      timer.unref?.();
      this.pendingApprovals.set(id, { resolve, timer, botId, event });
      this.broadcastHost(event);
    });
  },

  /** 待审批列表：刷新/重连后补偿错过的瞬时事件。 */
  pendingApprovalViews(this: Ctx): ApprovalRequestedEvent[] {
    const byId = new Map<string, ApprovalRequestedEvent>();
    for (const entry of this.pendingApprovals.values()) byId.set(entry.event.id, entry.event);
    for (const entry of this.workflowApprovals.values()) byId.set(entry.event.id, entry.event);
    for (const event of this.durableApprovalViews?.() ?? []) byId.set(event.id, event);
    return [...byId.values()];
  },

  /** 审批归属：用于路由层的多租户可见性校验。 */
  approvalBotId(this: Ctx, id: string): string | undefined {
    const workflow = this.workflowApprovals.get(id);
    if (workflow) return workflow.botId;
    return this.pendingApprovals.get(id)?.botId ?? this.durableApprovalBotId?.(id);
  },

  async resolveApproval(this: Ctx, id: string, approved: boolean): Promise<void> {
    const workflow = this.workflowApprovals.get(id);
    if (workflow) {
      clearTimeout(workflow.timer);
      this.workflowApprovals.delete(id);
      workflow.resolve(approved);
      this.broadcastHost({ type: "approval.resolved", id, approved });
      return;
    }
    const pending = this.pendingApprovals.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingApprovals.delete(id);
      pending.resolve(approved);
      this.broadcastHost({ type: "approval.resolved", id, approved });
      return;
    }
    if (await this.durableResolveApproval?.(id, approved)) return;
    throw new HttpError(404, "APPROVAL_NOT_FOUND", "approval not found");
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
      const event: ApprovalRequestedEvent = {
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
      };
      this.workflowApprovals.set(input.id, {
        runId: input.runId,
        stepId: input.stepId,
        botId: input.botId,
        event,
        resolve,
        timer,
      });
      this.broadcastHost(event);
    });
  },
};

export type Approvals = {
  [K in keyof typeof approvals]: (
    ...args: Parameters<(typeof approvals)[K]>
  ) => ReturnType<(typeof approvals)[K]>;
};
