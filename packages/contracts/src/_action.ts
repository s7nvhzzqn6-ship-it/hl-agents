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
  /** 人类可读摘要（旧字段，保留兼容） */
  preview: string;
  /** 人类可读的动作标题，例如“发送邮件《周末行程》给 friend@example.com” */
  displayTitle?: string;
  /** 人类可读的补充说明（正文、命令、文件等） */
  displayDetail?: string;
  status: ActionRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  executedAt?: number;
  resultSummary?: string;
}
