/** Gateway 共享群聊（多人 + 各自主人邀请自己的 Bot）。本地群聊继续使用 _room.ts。 */

export type SharedRoomReplyMode =
  | { kind: "bot"; botMemberId: string }
  | { kind: "mentions" }
  | { kind: "all" };

export type SharedBotRespondTo = "mention_only" | "room_rules";
export type SharedBotCapability = "safe" | "full";

export interface SharedRoomUserMemberView {
  id: string;
  kind: "user";
  userId: string;
  nickname: string;
  role: "owner" | "member";
  joinedSeq: number;
  online: boolean;
  isMe: boolean;
}

export interface SharedRoomBotMemberView {
  id: string;
  kind: "bot";
  botId: string;
  ownerUserId: string;
  ownerName: string;
  homeHostId?: string;
  nickname: string;
  joinedSeq: number;
  online: boolean;
  isMine: boolean;
  respondTo: SharedBotRespondTo;
  allowBotHandoff: boolean;
  capabilityProfile: SharedBotCapability;
}

export type SharedRoomMemberView = SharedRoomUserMemberView | SharedRoomBotMemberView;

export interface SharedRoomReadStateView {
  userId: string;
  name: string;
  lastReadSeq: number;
}

export interface SharedRoomView {
  id: string;
  name: string;
  ownerUserId: string;
  ownerName: string;
  revision: number;
  members: SharedRoomMemberView[];
  replyMode: SharedRoomReplyMode;
  autoHandoff: { enabled: boolean; maxAutoTurns: number };
  createdAt: number;
  updatedAt: number;
  myJoinedSeq: number;
  myRole: "owner" | "member";
  lastReadSeq: number;
  lastSeq: number;
  /** 群内用户成员的已读游标，用于消息级已读回执 */
  readStates?: SharedRoomReadStateView[];
}

export interface SharedRoomSummary {
  id: string;
  name: string;
  ownerUserId: string;
  ownerName: string;
  memberCount: number;
  botCount: number;
  unreadCount: number;
  needsYouCount: number;
  primaryStatus: "approval" | "error" | "working" | "idle";
  statusText?: string;
  lastMessage?: { authorName: string; text: string; at: number };
  lastActivityAt: number;
  myRole: "owner" | "member";
}

export type SharedRoomTurnStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "done"
  | "failed"
  | "stopped"
  | "skipped"
  | "interrupted";

export interface SharedRoomTurnView {
  id: string;
  postId: string;
  botMemberId: string;
  botId: string;
  botName: string;
  ownerUserId: string;
  ownerName: string;
  nickname: string;
  isMine: boolean;
  trigger: "mention" | "default" | "all" | "handoff";
  status: SharedRoomTurnStatus;
  text: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  errorMessage?: string;
  skipReason?: "offline" | "owner_left" | "not_allowed";
  approvalWaitingForOwner?: boolean;
  canStop?: boolean;
  canRetry?: boolean;
  handoffStopped?: boolean;
}

export interface SharedRoomAttachmentView {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "image" | "video" | "file";
  width?: number;
  height?: number;
  durationMs?: number;
}

export interface SharedRoomReactionView {
  emoji: string;
  userIds: string[];
  names: string[];
  mine: boolean;
}

export interface SharedRoomReplyPreviewView {
  id: string;
  seq: number;
  authorName: string;
  text: string;
  deleted?: boolean;
}

export interface SharedRoomPostView {
  id: string;
  seq: number;
  author:
    | { kind: "user"; userId: string; name: string; isOwner: boolean; isMe: boolean }
    | { kind: "bot"; botId: string; botName: string; ownerUserId: string; ownerName: string };
  text: string;
  createdAt: number;
  turns: SharedRoomTurnView[];
  attachments?: SharedRoomAttachmentView[];
  replyTo?: SharedRoomReplyPreviewView;
  editedAt?: number;
  deleted?: boolean;
  /** 可编辑/撤回权限由查看者身份计算 */
  canEdit?: boolean;
  canDelete?: boolean;
  reactions?: SharedRoomReactionView[];
}

export interface SharedRoomPostCreateInput {
  clientPostId?: string;
  text?: string;
  attachments?: Array<{ id: string }>;
  replyToPostId?: string;
  mentionIds?: string[];
}

export interface SharedRoomSearchHit {
  roomId: string;
  roomName: string;
  postId: string;
  seq: number;
  kind: "post" | "reply";
  authorName: string;
  text: string;
  snippet: string;
  createdAt: number;
}

export interface SharedRoomSearchResult {
  query: string;
  hits: SharedRoomSearchHit[];
}

export interface SharedRoomNoticeView {
  id: string;
  seq: number;
  text: string;
  createdAt: number;
}

export interface SharedRoomTimelineView {
  room: SharedRoomView;
  items: Array<{ kind: "post"; post: SharedRoomPostView } | { kind: "notice"; notice: SharedRoomNoticeView }>;
  hasMore: boolean;
  oldestSeq?: number;
  lastSeq: number;
  pendingApprovalForMe: boolean;
  /** 仅返回给 Bot 主人的待审批详情（含工具参数） */
  approvalsForMe?: SharedRoomApprovalView[];
  now: number;
}

export type SharedRoomInviteKind = "user_invite" | "bot_request" | "owner_transfer";

/** 本地群聊升级为共享群聊时的文字时间线导入（仅允许导入到刚创建的空共享群，附件留在本地存档） */
export interface SharedRoomImportReply {
  botId: string;
  text: string;
  createdAt: number;
}

export type SharedRoomImportItem =
  | { kind: "notice"; text: string; createdAt: number }
  | { kind: "post"; text: string; createdAt: number; replies?: SharedRoomImportReply[] };

export interface SharedRoomImportInput {
  items: SharedRoomImportItem[];
}
export type SharedRoomInviteStatus = "pending" | "accepted" | "declined" | "revoked" | "expired";

export interface SharedRoomInviteView {
  id: string;
  kind: SharedRoomInviteKind;
  roomId: string;
  roomName: string;
  inviterUserId: string;
  inviterName: string;
  targetUserId: string;
  targetName?: string;
  note?: string;
  status: SharedRoomInviteStatus;
  createdAt: number;
  expiresAt: number;
  /** 仅自己发出的用户邀请：是否附带“请带一个 Bot”请求 */
  askBot?: boolean;
}

export interface SharedRoomCreateInput {
  name: string;
  memberUserIds?: string[];
  /** 仅允许自己的 Bot（Gateway 通过主电脑心跳校验归属） */
  botIds?: string[];
  replyMode?: "bot" | "mentions" | "all";
  defaultBotId?: string;
  askBotForInvitees?: string[];
}

export interface SharedRoomUpdateInput {
  revision: number;
  name?: string;
  replyMode?: SharedRoomReplyMode;
  autoHandoff?: { enabled: boolean; maxAutoTurns: number };
}

export interface SharedMyBotOption {
  botId: string;
  name: string;
  purpose?: string;
  online: boolean;
  alreadyInRoom: boolean;
}

export interface SharedRoomApprovalView {
  id: string;
  roomId: string;
  turnId: string;
  botId: string;
  botName: string;
  tool: string;
  risk: string;
  input: string;
  createdAt: number;
  expiresAt: number;
}

/** Gateway → Bot 主人主电脑的任务事件 */
export interface SharedRoomTurnJob {
  roomId: string;
  roomName: string;
  revision: number;
  turnId: string;
  attempt: number;
  botId: string;
  botMemberId: string;
  sessionId: string;
  ownerUserId: string;
  trigger: "mention" | "default" | "all" | "handoff";
  rootPostId: string;
  rootSeq: number;
  capabilityProfile: SharedBotCapability;
  promptText: string;
  transcript: string;
  participants: string;
}

/** Host → Gateway 上报的 Bot 回合状态 */
export interface SharedRoomHostTurnReport {
  roomId: string;
  turnId: string;
  botId: string;
  botMemberId: string;
  sessionId: string;
  status: "started" | "delta" | "waiting_approval" | "completed" | "failed" | "stopped" | "interrupted";
  delta?: string;
  text?: string;
  errorMessage?: string;
}
