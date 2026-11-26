import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

export type DeliveryStatus =
  | "streaming"
  | "provisional"
  | "pending"
  | "delivered"
  | "retrying"
  | "failed";

export type BotRuntime = "sleeping" | "running" | "waiting_input" | "error";
export type BotStatus = "active" | "paused" | "retired";

export interface CurrentActivity {
  kind: "turn";
  id: string;
  title?: string;
}

export interface BotSummary {
  id: string;
  name: string;
  alias?: string;
  kind: "main" | "sub";
  parentId?: string;
  roleId: string;
  purpose?: string;
  status: BotStatus;
  runtime: BotRuntime;
  unread: number;
  currentActivity?: CurrentActivity;
  budgetUsage?: Usage;
  lastActiveAt: string;
}

export interface BotDetail extends BotSummary {
  model: string;
  workspace: string;
  configPath?: string | null;
  trust: "owner" | "trusted" | "known" | "external";
  tools: Array<{ name: string; risk: string; description?: string }>;
}

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  deliveryStatus?: DeliveryStatus;
  createdAt: number;
}

export interface ToolView {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
  summary?: string;
  preview?: string;
  contentRef?: string;
  errorCode?: string;
}

export type TurnStatus = "running" | "done" | "interrupted" | "failed" | "aborted";

export interface TurnView {
  id: string;
  botId: string;
  clientTurnId: string;
  status: TurnStatus;
  startedAt: number;
  endedAt?: number;
  usage?: Usage;
  errorCode?: string;
  retryable?: boolean;
  user: MessageView;
  assistant?: MessageView;
  tools: ToolView[];
}

export interface SessionMeta {
  id: string;
  botId: string;
  title: string;
  surface: "web";
  status: "idle" | "running" | "interrupted" | "failed";
  createdAt: string;
  updatedAt: string;
  usage: Usage;
}

export interface SessionSnapshot {
  session: SessionMeta;
  turns: TurnView[];
  activeTurn: TurnView | null;
  lastSeq: number;
  epoch: string;
  hasMore: boolean;
  nextBefore?: string;
}

export interface WebMeta {
  apiVersion: number;
  model: string;
  host: {
    id: string;
    name: string;
    version: string;
    os: string;
    publicUrl?: string;
  };
  tools: Array<{ name: string; risk: string; description?: string }>;
}

export type ServerEvent =
  | {
      type: "session";
      session: SessionMeta;
      activeTurn: TurnView | null;
      lastSeq: number;
      epoch: string;
    }
  | {
      type: "turn.start";
      turnId: string;
      clientTurnId: string;
      userContent: string;
      ts: number;
      seq: number;
    }
  | { type: "run"; turnId: string; event: RunEvent; seq: number }
  | {
      type: "turn.end";
      turnId: string;
      status: TurnStatus;
      usage?: Usage;
      errorCode?: string;
      seq: number;
    };

export interface StartTurnResult {
  turnId: string;
  reused?: boolean;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    retryable?: boolean;
  };
}

export interface AuthBootstrap {
  code: string;
  expiresAt: number;
}
