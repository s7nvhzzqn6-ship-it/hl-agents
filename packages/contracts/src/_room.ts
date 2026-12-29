/** 群聊房间（Room）：独立于 Bot 私聊的多 Bot 协作空间。代码统一叫 room，界面叫群聊。 */
import type { AttachmentView, ToolView } from "./_conversation.ts";

export type RoomReplyMode =
  | { kind: "bot"; botId: string }
  | { kind: "mentions" }
  | { kind: "all" };

export interface RoomAutoHandoff {
  enabled: boolean;
  /** 每条用户根帖最多自动唤醒次数；null = 不限（仍受每成员最多自动唤醒一次约束） */
  maxAutoTurns: number | null;
}

export type RoomTurnStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "done"
  | "failed"
  | "stopped"
  | "cancelled"
  | "interrupted";

export type RoomTurnTrigger = "mention" | "default" | "all" | "handoff" | "manual";

export interface RoomMemberView {
  botId: string;
  nickname: string;
  sessionId: string;
  state: "active" | "left";
  joinedAt: number;
  joinSeq: number;
  /** 成员 Bot 当前展示信息（可能不存在/已归档） */
  bot?: {
    name: string;
    purpose?: string;
    avatar?: unknown;
    status?: string;
    primary?: boolean;
    /** 当前是否处于可被唤醒状态（活跃且未暂停） */
    available: boolean;
  };
}

export interface RoomView {
  id: string;
  name: string;
  ownerUserId?: string;
  revision: number;
  members: RoomMemberView[];
  replyMode: RoomReplyMode;
  autoHandoff: RoomAutoHandoff;
  createdAt: number;
  updatedAt: number;
  lastReadSeq: number;
}

export interface RoomApprovalView {
  id: string;
  roomId: string;
  turnId: string;
  botId: string;
  nickname: string;
  tool: string;
  risk: string;
  input: string;
  createdAt: number;
  expiresAt: number;
}

export interface RoomHandoffView {
  botId: string;
  nickname: string;
  /** blocked = 达到自动接龙上限，被拦下，可手动唤醒 */
  outcome: "queued" | "blocked" | "skipped";
  reason?: string;
}

export interface RoomTurnView {
  id: string;
  rootPostId: string;
  botId: string;
  nickname: string;
  sessionId: string;
  trigger: RoomTurnTrigger;
  parentTurnId?: string;
  status: RoomTurnStatus;
  attempt: number;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  /** 当前等待原因（排队时展示，例如等 Scout 完成当前任务） */
  queueReason?: string;
  /** 最终回复正文；运行中可带临时流式内容，完成/停止后为持久正文 */
  text: string;
  tools: ToolView[];
  errorCode?: string;
  errorMessage?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
  approval?: RoomApprovalView;
  handingOff?: boolean;
  handoffs?: RoomHandoffView[];
  /** 允许用户手动重试（失败/中断） */
  canRetry?: boolean;
  /** 是否由用户手动停止 */
  partial?: boolean;
}

export interface RoomPostView {
  id: string;
  seq: number;
  author: { kind: "user" } | { kind: "bot"; botId: string; nickname: string };
  text: string;
  mentions: Array<{ botId: string; nickname: string }>;
  attachments?: AttachmentView[];
  createdAt: number;
  /** 根帖上的成员回合；对 bot 回复消息，turns 为空 */
  turns: RoomTurnView[];
}

export interface RoomRootView {
  root: RoomPostView;
  replies: RoomPostView[];
}

export interface RoomNoticeView {
  id: string;
  seq: number;
  kind: "member_joined" | "member_left" | "handoff_blocked" | "stopped" | "info";
  text: string;
  createdAt: number;
}

export interface RoomTimelineItemView {
  kind: "root" | "notice";
  seq: number;
  root?: RoomRootView;
  notice?: RoomNoticeView;
}

export interface RoomTimelineView {
  room: RoomView;
  items: RoomTimelineItemView[];
  hasMore: boolean;
  oldestSeq?: number;
  lastSeq: number;
  pendingApprovals: RoomApprovalView[];
  /** 当前服务端时间，用于前端展示计时 */
  now: number;
}

export interface RoomSummary {
  id: string;
  name: string;
  revision: number;
  members: Array<{
    botId: string;
    nickname: string;
    avatar?: unknown;
    available: boolean;
  }>;
  replyMode: RoomReplyMode;
  autoHandoff: RoomAutoHandoff;
  runningCount: number;
  queuedCount: number;
  /** 等待批准 + 执行失败等需要用户处理的事项数 */
  needsYouCount: number;
  unreadCount: number;
  /** 最高优先级主状态：approval / error / working / idle */
  primaryStatus: "approval" | "error" | "working" | "idle";
  statusText?: string;
  lastReply?: { botId: string; nickname: string; snippet: string; at: number };
  lastActivityAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoomCreateInput {
  name: string;
  members: Array<{ botId: string; nickname?: string }>;
  replyMode?: RoomReplyMode;
  autoHandoff?: Partial<RoomAutoHandoff>;
}

export interface RoomUpdateInput {
  revision: number;
  name?: string;
  members?: Array<{ botId: string; nickname: string }>;
  replyMode?: RoomReplyMode;
  autoHandoff?: RoomAutoHandoff;
}

export interface RoomPostCreateInput {
  clientPostId: string;
  text: string;
  attachments?: AttachmentView[];
  /** 输入法/候选选中的成员 id；用于消歧，文本中仍保留 @称呼 */
  mentionIds?: string[];
}

export interface RoomPostCreateResult {
  room: RoomView;
  root: RoomPostView;
  reused?: boolean;
}

export interface RoomStopResult {
  stoppedTurnIds: string[];
  room: RoomView;
}

export interface RoomCandidateBot {
  id: string;
  name: string;
  purpose?: string;
  avatar?: unknown;
  group?: string;
  status?: string;
  primary?: boolean;
  available: boolean;
}
