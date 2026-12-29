/** 动作门禁与待确认动作的共享契约。 */
export type ToolRiskClass = "L0" | "L1" | "L2" | "L3";
export type ActionGateMode = "open" | "standard";
export type ActionRequestStatus = "pending" | "approved" | "denied" | "expired" | "executed" | "failed";

export interface ActionRequestView {
  id: string;
  botId: string;
  botName?: string;
  turnId: string;
  matterId?: string;
  toolName: string;
  riskClass: ToolRiskClass;
  riskLabel: string;
  preview: string;
  status: ActionRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  executedAt?: number;
  resultSummary?: string;
}
