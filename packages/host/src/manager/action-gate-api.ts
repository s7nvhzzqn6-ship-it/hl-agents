/**
 * 动作门禁门面：给 runtime 注入 toolGate、提供待确认动作列表/裁决与模式切换。
 */
import { randomUUID } from "node:crypto";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { HttpError } from "@hl/contracts";
import type {
  ActionGateMode,
  ActionRequestView,
  BotCapabilityPack,
  HostEvent,
} from "@hl/contracts";
import type { BotRegistry, ConversationState } from "@hl/domain-bots";
import type { ActionGateStore } from "../action-requests.ts";

interface ActionGateCtx {
  actionGate: ActionGateStore;
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  botProfileOf?(botId: string): { capability?: BotCapabilityPack } | undefined;
  requireToolApproval?: boolean;
  broadcastHost(event: HostEvent): void;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: {
      forceNew?: boolean;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      displayInput?: string;
    },
  ): Promise<{ turnId: string }>;
  matterActionEvent?(
    matterId: string,
    event: { phase: "requested" | "approved" | "denied"; actionId: string; toolName: string; riskLabel?: string },
  ): Promise<unknown>;
  matterAttachTurn?(matterId: string, botId: string, turnId: string): Promise<unknown>;
}

function toView(ctx: ActionGateCtx, record: ReturnType<ActionGateStore["get"]> & object): ActionRequestView {
  const botName = ctx.states.get(record.botId)?.profile.name;
  return {
    id: record.id,
    botId: record.botId,
    ...(botName ? { botName } : {}),
    turnId: record.turnId,
    ...(record.matterId ? { matterId: record.matterId } : {}),
    toolName: record.toolName,
    riskClass: record.riskClass,
    riskLabel: record.riskLabel,
    preview: record.preview,
    ...(record.displayTitle ? { displayTitle: record.displayTitle } : {}),
    ...(record.displayDetail ? { displayDetail: record.displayDetail } : {}),
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
    ...(record.executedAt ? { executedAt: record.executedAt } : {}),
    ...(record.resultSummary ? { resultSummary: record.resultSummary } : {}),
  };
}

export const actionGateApi = {
  /** 给 createRuntime 注入的门禁：open 模式全部放行；standard 模式 L2/L3 生成待确认动作。 */
  toolGateForBot(
    this: ActionGateCtx,
    botId: string,
  ): (request: { tool: Tool; input: unknown; ctx: ToolContext }) => Promise<ToolResult | null> {
    return async ({ tool, input, ctx }) => {
      const state = this.states.get(botId);
      const turn = state?.record.turns.find((entry) => entry.id === ctx.turnId);
      const matterId = turn?.matterId;
      const autonomy = this.botProfileOf?.(botId)?.capability?.autonomy ?? "standard";
      const decision = await this.actionGate.gate({
        botId,
        turnId: ctx.turnId,
        ...(matterId ? { matterId } : {}),
        toolName: tool.name,
        toolRisk: tool.risk,
        args: input,
        autonomy,
        forceConfirm: this.requireToolApproval === true && tool.risk === "destructive",
      });
      if (decision.decision === "allow") {
        if (decision.request) {
          this.actionGate.markResult(decision.request.id, "已执行（一次性授权已消费）", true).catch(() => undefined);
          this.broadcastHost({ type: "action.changed", id: decision.request.id, action: "executed", botId });
        }
        return null;
      }
      const request = decision.request!;
      if (matterId) {
        await this.matterActionEvent?.(matterId, {
          phase: "requested",
          actionId: request.id,
          toolName: request.toolName,
          riskLabel: request.riskLabel,
        }).catch(() => undefined);
      }
      this.broadcastHost({ type: "action.changed", id: request.id, action: "requested", botId });
      return {
        ok: false,
        content:
          `这个动作需要用户先确认（${request.riskLabel}），已生成待确认动作 ${request.id}。` +
          "请用一句话告诉用户到「今天 → 等你决定」里确认；不要重复调用本工具，也不要换其他工具绕过。",
        error: { code: "ACTION_CONFIRMATION_REQUIRED", message: "等待用户确认", retryable: false },
        meta: { actionRequestId: request.id },
      };
    };
  },

  actionRequestViews(this: ActionGateCtx, botIds?: string[]): ActionRequestView[] {
    return this.actionGate
      .list({ status: "pending", ...(botIds ? { botIds } : {}) })
      .map((record) => toView(this, record));
  },

  actionGateStatus(this: ActionGateCtx): { mode: ActionGateMode; pendingCount: number } {
    return {
      mode: this.actionGate.getMode(),
      pendingCount: this.actionGate.list({ status: "pending" }).length,
    };
  },

  async setActionGateMode(this: ActionGateCtx, mode: ActionGateMode): Promise<{ mode: ActionGateMode; pendingCount: number }> {
    const next = await this.actionGate.setMode(mode === "standard" ? "standard" : "open");
    this.broadcastHost({ type: "action.changed", id: "mode", action: "mode" });
    return { mode: next, pendingCount: this.actionGate.list({ status: "pending" }).length };
  },

  /** 用户裁决待确认动作：同意 → 启动负责助理的新回合（一次性授权供同参数调用消费）；拒绝不再唤醒。 */
  async decideActionRequest(
    this: ActionGateCtx,
    id: string,
    approved: boolean,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<ActionRequestView> {
    const existing = this.actionGate.get(id);
    if (!existing) throw new HttpError(404, "ACTION_REQUEST_NOT_FOUND", "待确认动作不存在");
    if (options.allowedBotIds && !options.allowedBotIds.includes(existing.botId)) {
      throw new HttpError(404, "ACTION_REQUEST_NOT_FOUND", "待确认动作不存在");
    }
    const record = await this.actionGate.decide(id, approved);
    if (record.matterId) {
      await this.matterActionEvent?.(record.matterId, {
        phase: approved ? "approved" : "denied",
        actionId: record.id,
        toolName: record.toolName,
      }).catch(() => undefined);
    }
    if (approved) {
      const def = await this.registry.get(record.botId).catch(() => null);
      if (def && def.status === "active") {
        const matterTitle = record.matterId
          ? (await this.states.get(record.botId)?.record.turns.find((turn) => turn.matterId === record.matterId))?.matterTitle
          : undefined;
        const params = JSON.stringify(record.input ?? {}).slice(0, 2_000);
        const actionTitle = record.displayTitle ?? record.toolName;
        const lines = [
          `[动作确认] 用户已确认执行动作 ${record.id}（工具：${record.toolName}，${record.riskLabel}）。`,
          `确认时的参数：${params}`,
          `请重新调用 ${record.toolName} 并保持参数与确认时一致；一次性授权只能使用一次。`,
          "如果情况已经变化、需要改参数，请先向用户说明并重新请求确认；不要把这个授权用于别的动作。",
          record.matterId ? "完成后把结果简要告诉用户，并更新对应事项。" : "完成后把结果简要告诉用户。",
        ];
        try {
          const started = await this.startTurn(record.botId, lines.join("\n"), "action-approved-" + randomUUID(), {
            forceNew: true,
            ...(record.matterId ? { matterId: record.matterId, matterKind: "wake" as const } : {}),
            ...(matterTitle ? { matterTitle } : {}),
            displayInput: `已确认执行：${actionTitle}`,
          });
          if (record.matterId) await this.matterAttachTurn?.(record.matterId, record.botId, started.turnId).catch(() => undefined);
        } catch {
          // 启动失败不撤销已批准记录；用户可在今天重试或让助理恢复后继续。
        }
      }
    }
    this.broadcastHost({ type: "action.changed", id: record.id, action: "resolved", botId: record.botId });
    return toView(this, record);
  },
};

export type ActionGateApi = {
  [K in keyof typeof actionGateApi]: (...args: Parameters<(typeof actionGateApi)[K]>) => ReturnType<(typeof actionGateApi)[K]>;
};
