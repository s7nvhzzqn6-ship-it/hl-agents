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
export type ConversationStatus = "idle" | "running" | "interrupted" | "failed";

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

export interface AttachmentView {
  id: string;
  /** 原始文件名（仅展示） */
  name: string;
  mime: string;
  size: number;
  /** workspace 相对路径，落在 .hl/uploads/ 下 */
  path: string;
}

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  attachments?: AttachmentView[];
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
  /** 该 Turn 由 @ 提及转发给其他 Bot 执行；值为目标 Bot id */
  forwardedTo?: string;
  /** 该 Turn 来自其他 Bot 的 @ 委托；值为来源 Bot id */
  forwardedBy?: string;
  user: MessageView;
  assistant?: MessageView;
  tools: ToolView[];
}

/** Bot 的唯一持续线程；没有会话 id，也不存在多会话 */
export interface ConversationMeta {
  botId: string;
  status: ConversationStatus;
  createdAt: string;
  updatedAt: string;
  usage: Usage;
}

export interface ConversationSnapshot {
  conversation: ConversationMeta;
  turns: TurnView[];
  activeTurn: TurnView | null;
  lastSeq: number;
  epoch: string;
  hasMore: boolean;
  nextBefore?: string;
}

/** 全局设置（左下角入口）：模型池 + 默认模型 + 基本信息 */
export interface ModelEntryView {
  name: string;
  provider: "deepseek" | "openai";
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
}

export interface SettingsView {
  models: ModelEntryView[];
  /** 默认模型名 */
  model: string;
  /** 默认模型供应商 */
  provider: string;
  /** 新 Bot 默认每轮步数 */
  maxSteps: number;
  /** 新 Bot 默认工具上限 */
  maxToolCalls: number;
  defaultWorkspace: string;
  hostName: string;
  context: "auto-summary";
}

/** 每 Bot 设置（右键 Bot 卡片）：名字、工作目录、选用模型、人格 */
export interface BotSettingsView {
  botId: string;
  name: string;
  workspace: string;
  model: string;
  models: string[];
  maxSteps: number;
  maxToolCalls: number;
  context: "auto-summary";
  /** SOUL.md 人格内容 */
  soul: string;
  /** 该 Bot 可用的工具 */
  availableTools: Array<{ name: string; risk: string; description: string }>;
  /** 已启用工具名 */
  enabledTools: string[];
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
      type: "conversation";
      conversation: ConversationMeta;
      activeTurn: TurnView | null;
      lastSeq: number;
      epoch: string;
    }
  | {
      type: "turn.start";
      turnId: string;
      clientTurnId: string;
      userContent: string;
      userAttachments?: AttachmentView[];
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
  /** 消息里 @ 了其他 Bot 时，实际接收消息的 Bot id */
  deliveredTo?: string;
}

/** host 级事件（/api/events，W2a）：多标签页同步，不传 transcript */
export type HostEvent =
  | { type: "bot.changed"; id: string; action: "created" | "updated" | "turn.started" | "turn.ended" }
  | { type: "inbox.changed"; id: string; action: "appended" | "read" }
  | { type: "work.changed"; id: string; action: string };

/** 远程访问信息（配对二维码/链接） */
export interface RemoteInfo {
  enabled: boolean;
  urls: string[];
  pairingUrls: string[];
  expiresAt: number | null;
}

export interface InboxView {
  entries: InboxEntryView[];
  unread: Record<string, number>;
  unreadTotal: number;
}

export interface InboxEntryView {
  id: string;
  botId: string;
  botName?: string;
  type: "reply" | "question" | "failure" | "notice";
  title: string;
  turnId?: string;
  createdAt: number;
  read: boolean;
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

/** 长期记忆：按键事实（当前状态，可撤销） */
export interface FactView {
  id: string;
  key: string;
  body: string;
  status: "active" | "superseded";
  supersedesId?: string;
  volatility: "persistent" | "evolving";
  source: "user_explicit" | "repeated" | "inferred";
  evidenceIds: string[];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
}

/** 长期记忆：带时间戳的情景事件 */
export interface EpisodeView {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  createdAt: string;
}

export interface MemoryFactsView {
  facts: FactView[];
  pendingCount: number;
}

export interface MemoryEpisodesView {
  episodes: EpisodeView[];
}
