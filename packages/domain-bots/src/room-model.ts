/** 群聊房间的持久模型与纯规则。接口统一叫 room，界面叫群聊。 */
import type { AttachmentView, ToolView } from "@hl/contracts";
import type { Message } from "@hl/ai";

export type StoredReplyMode =
  | { kind: "bot"; botId: string }
  | { kind: "mentions" }
  | { kind: "all" };

export interface StoredAutoHandoff {
  enabled: boolean;
  maxAutoTurns: number | null;
}

export interface RoomMemberRecord {
  botId: string;
  nickname: string;
  sessionId: string;
  state: "active" | "left";
  joinedAt: number;
  joinSeq: number;
  /** 停止边界：该成员在 seq <= stoppedThroughSeq 的根帖上不再被接龙唤醒 */
  stoppedThroughSeq?: number;
}

export interface RoomHandoffRecord {
  botId: string;
  nickname: string;
  outcome: "queued" | "blocked" | "skipped";
  reason?: string;
}

export interface RoomTurnRecord {
  id: string;
  rootPostId: string;
  botId: string;
  nickname: string;
  sessionId: string;
  trigger: "mention" | "default" | "all" | "handoff" | "manual";
  parentTurnId?: string;
  status: "queued" | "running" | "waiting_approval" | "done" | "failed" | "stopped" | "cancelled" | "interrupted";
  attempt: number;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  /** 回复提交后分配的时间线序号，用于未读判断 */
  replySeq?: number;
  queueReason?: string;
  text: string;
  tools: ToolView[];
  errorCode?: string;
  errorMessage?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
  handoffs?: RoomHandoffRecord[];
  canRetry?: boolean;
  partial?: boolean;
  /** 该回合是否已作为自动接龙/手动唤醒计数（同一根帖每成员一次） */
  wakeConsumed?: boolean;
}

export interface RoomRootRecord {
  id: string;
  clientPostId: string;
  seq: number;
  text: string;
  mentions: Array<{ botId: string; nickname: string }>;
  attachments?: AttachmentView[];
  createdAt: number;
  turns: RoomTurnRecord[];
  /** 已提交过的自动接龙目标（每个成员每根帖一次） */
  autoWokenBotIds: string[];
  /** 已消耗的自动接龙预算（仅 bot 触发的 handoff 计数） */
  autoHandoffUsed: number;
}

export interface RoomNoticeRecord {
  id: string;
  seq: number;
  kind: "member_joined" | "member_left" | "handoff_blocked" | "stopped" | "info";
  text: string;
  createdAt: number;
}

export interface RoomRecord {
  id: string;
  name: string;
  ownerUserId?: string;
  revision: number;
  members: RoomMemberRecord[];
  replyMode: StoredReplyMode;
  autoHandoff: StoredAutoHandoff;
  createdAt: number;
  updatedAt: number;
  seq: number;
  lastReadSeq: number;
  roots: RoomRootRecord[];
  notices: RoomNoticeRecord[];
}

export interface RoomSessionRecord {
  id: string;
  roomId: string;
  botId: string;
  messages: Message[];
  /** 成员上次看到/处理到的房间序号，用于构造增量群聊记录 */
  lastSeenSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoomEventBase {
  at: number;
}

export type RoomLogEvent =
  | (RoomEventBase & { type: "meta"; room: RoomRecord })
  | (RoomEventBase & { type: "root"; roomId: string; root: RoomRootRecord; seq: number })
  | (RoomEventBase & { type: "turn"; roomId: string; rootId: string; turn: RoomTurnRecord; seq?: number })
  | (RoomEventBase & { type: "root.auto"; roomId: string; rootId: string; autoWokenBotIds: string[]; autoHandoffUsed: number })
  | (RoomEventBase & { type: "notice"; roomId: string; notice: RoomNoticeRecord; seq: number })
  | (RoomEventBase & { type: "read"; roomId: string; lastReadSeq: number })
  | (RoomEventBase & { type: "delete"; roomId: string });

export type RoomUploadAsset = AttachmentView & { roomId?: string };

export interface RoomMemberInput {
  botId: string;
  nickname?: string;
}

export interface RoomBotInfo {
  id: string;
  name: string;
  purpose?: string;
  avatar?: unknown;
  status?: string;
  primary?: boolean;
  /** 是否可用：Bot 活跃且未暂停 */
  available: boolean;
}
