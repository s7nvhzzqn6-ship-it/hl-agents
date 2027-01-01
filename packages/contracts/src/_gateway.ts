/**
 * Gateway（账号 / 好友 / 私聊 / 主机注册）对外契约。
 * 这些类型只描述 Gateway API，不改变现有单机 Host 的数据契约。
 */
import type { User } from "./identity.ts";
import type {
  SharedRoomApprovalView,
  SharedRoomInviteView,
  SharedRoomSummary,
  SharedRoomTurnJob,
  SharedRoomTurnView,
} from "./_shared-room.ts";

export type HostMemberRole = "owner" | "admin" | "member" | "viewer";

export interface HostBotSummary {
  id: string;
  name: string;
  primary?: boolean;
  group?: string;
  phase?: string;
}

export interface HostMemberSummary {
  userId: string;
  name: string;
  role: HostMemberRole;
}

export interface HostTransportCapabilityView {
  /** Host 支持的传输版本（如 [1, 2]） */
  versions: number[];
  /** Host 端 P2P 协调器是否就绪（最终连接仍受客户端与 Gateway 开关影响） */
  p2p: boolean;
  /** Host 声明的 Transport v2 通道类型 */
  channels?: string[];
}

export interface GatewayHostView {
  id: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version?: string;
  endpoint?: string;
  status: "online" | "offline";
  /** 唯一允许使用电脑操作/桌面控制的用户，默认 owner */
  desktopControlUserId: string;
  createdAt: number;
  lastSeenAt?: number;
  /** 当前请求者在该 Host 的角色 */
  role: HostMemberRole;
  isHome: boolean;
  /** 成员列表（供主机管理界面展示；不暴露任何凭证） */
  members?: HostMemberSummary[];
  /** 最近心跳上报的 Bot 摘要 */
  bots?: HostBotSummary[];
  /** 最近心跳上报的传输能力摘要（用于管理台展示 P2P / Transport v2 支持情况） */
  transport?: HostTransportCapabilityView;
}

export interface HostInviteView {
  id: string;
  token: string;
  hostId: string;
  role: Exclude<HostMemberRole, "owner">;
  expiresAt: number;
  createdAt: number;
}

export interface HostInviteSummary {
  id: string;
  hostId: string;
  role: Exclude<HostMemberRole, "owner">;
  createdBy: string;
  createdByName?: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "used" | "revoked" | "expired";
  usedAt?: number;
  revokedAt?: number;
}

export interface FriendGroupView {
  id: string;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface FriendContactView {
  user: User;
  friendSince: number;
  remark?: string;
  groupId?: string;
  pinned?: boolean;
  order?: number;
  /**
   * 好友当前是否在线。由 Gateway 依据在线设备（用户事件流 / 主电脑 Host 链路）实时计算；
   * 对方关闭「向好友展示在线状态」时恒为 false（无法区分离线与隐藏）。
   */
  online: boolean;
}

export interface FriendRequestView {
  id: string;
  from: User;
  to: User;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  message?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FriendPrivacyView {
  /** 是否允许通过准确 handle 被搜索到 */
  searchableByHandle: boolean;
  /** 谁可以发好友请求 */
  requestPolicy: "everyone" | "link-only" | "nobody";
  /** 是否向好友展示在线状态 */
  showOnline: boolean;
}

export interface FriendInviteView {
  id: string;
  token: string;
  expiresAt: number;
  maxUses: number;
  createdAt: number;
}

export interface FriendInviteSummary {
  id: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
  status: "pending" | "used" | "expired" | "revoked";
  revokedAt?: number;
}

export interface DmImageAttachmentView {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface DmVideoAttachmentView {
  id: string;
  name: string;
  mime: string;
  size: number;
  durationMs?: number;
  width?: number;
  height?: number;
}

const DM_IMAGE_PREFIX = "[[hl-dm-image:";

/** 把图片消息编码为可持久化的文本内容（真实图片字节保存在 Gateway 上传目录）。 */
export function encodeDmImageContent(
  image: DmImageAttachmentView,
  caption?: string,
): string {
  const trimmedCaption = caption?.trim();
  return (
    DM_IMAGE_PREFIX +
    JSON.stringify({
      image: { id: image.id, name: image.name, mime: image.mime, size: image.size },
      ...(trimmedCaption ? { caption: trimmedCaption } : {}),
    }) +
    "]]"
  );
}

export interface DmImageContent {
  image: DmImageAttachmentView;
  caption?: string;
}

/** 解析图片消息标记；普通文本或损坏标记返回 null。 */
export function parseDmImageContent(content: string): DmImageContent | null {
  if (typeof content !== "string" || !content.startsWith(DM_IMAGE_PREFIX) || !content.endsWith("]]")) {
    return null;
  }
  try {
    const raw = JSON.parse(content.slice(DM_IMAGE_PREFIX.length, -2)) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const imageRaw = record.image;
    if (!imageRaw || typeof imageRaw !== "object" || Array.isArray(imageRaw)) return null;
    const imageRecord = imageRaw as Record<string, unknown>;
    if (
      typeof imageRecord.id !== "string" ||
      !/^[A-Za-z0-9-]{8,80}$/.test(imageRecord.id) ||
      typeof imageRecord.name !== "string" ||
      typeof imageRecord.mime !== "string" ||
      typeof imageRecord.size !== "number" ||
      !Number.isFinite(imageRecord.size)
    ) {
      return null;
    }
    return {
      image: {
        id: imageRecord.id,
        name: imageRecord.name,
        mime: imageRecord.mime,
        size: imageRecord.size,
      },
      ...(typeof record.caption === "string" && record.caption.trim()
        ? { caption: record.caption.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

const DM_VIDEO_PREFIX = "[[hl-dm-video:";

/** 把视频消息编码为可持久化的文本内容（视频字节保存在 Gateway 上传目录）。 */
export function encodeDmVideoContent(
  video: DmVideoAttachmentView,
  caption?: string,
): string {
  const trimmedCaption = caption?.trim();
  return (
    DM_VIDEO_PREFIX +
    JSON.stringify({
      video: {
        id: video.id,
        name: video.name,
        mime: video.mime,
        size: video.size,
        ...(video.durationMs !== undefined ? { durationMs: video.durationMs } : {}),
        ...(video.width !== undefined ? { width: video.width } : {}),
        ...(video.height !== undefined ? { height: video.height } : {}),
      },
      ...(trimmedCaption ? { caption: trimmedCaption } : {}),
    }) +
    "]]"
  );
}

export interface DmVideoContent {
  video: DmVideoAttachmentView;
  caption?: string;
}

/** 解析视频消息标记；普通文本或损坏标记返回 null。 */
export function parseDmVideoContent(content: string): DmVideoContent | null {
  if (typeof content !== "string" || !content.startsWith(DM_VIDEO_PREFIX) || !content.endsWith("]]")) {
    return null;
  }
  try {
    const raw = JSON.parse(content.slice(DM_VIDEO_PREFIX.length, -2)) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const videoRaw = record.video;
    if (!videoRaw || typeof videoRaw !== "object" || Array.isArray(videoRaw)) return null;
    const videoRecord = videoRaw as Record<string, unknown>;
    if (
      typeof videoRecord.id !== "string" ||
      !/^[A-Za-z0-9-]{8,80}$/.test(videoRecord.id) ||
      typeof videoRecord.name !== "string" ||
      typeof videoRecord.mime !== "string" ||
      typeof videoRecord.size !== "number" ||
      !Number.isFinite(videoRecord.size)
    ) {
      return null;
    }
    return {
      video: {
        id: videoRecord.id,
        name: videoRecord.name,
        mime: videoRecord.mime,
        size: videoRecord.size,
        ...(typeof videoRecord.durationMs === "number" && Number.isFinite(videoRecord.durationMs)
          ? { durationMs: Math.max(0, Math.round(videoRecord.durationMs)) }
          : {}),
        ...(typeof videoRecord.width === "number" && Number.isFinite(videoRecord.width)
          ? { width: Math.round(videoRecord.width) }
          : {}),
        ...(typeof videoRecord.height === "number" && Number.isFinite(videoRecord.height)
          ? { height: Math.round(videoRecord.height) }
          : {}),
      },
      ...(typeof record.caption === "string" && record.caption.trim()
        ? { caption: record.caption.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export interface DmMessageView {
  id: string;
  conversationId: string;
  senderType: "user" | "bot";
  senderUserId?: string;
  senderBotId?: string;
  onBehalfOfUserId?: string;
  /** 文本消息正文；图片/视频消息时为可选文字说明。 */
  content: string;
  /** 图片消息附件；普通文本消息不存在。 */
  image?: DmImageAttachmentView;
  /** 视频消息附件；普通文本消息不存在。 */
  video?: DmVideoAttachmentView;
  clientMessageId?: string;
  createdAt: number;
}

export type BotDmMode = "off" | "listen" | "draft" | "reply";

export interface DmBotPolicyView {
  /** 当前请求者授予自己主 Bot 的会话级权限 */
  mode: BotDmMode;
  /** 当前请求者是否允许对方主 Bot 自动回复自己 */
  allowBotReplies: boolean;
  /** 对方是否允许我方主 Bot 自动回复 */
  peerAllowsBotReplies: boolean;
  /** 主 Bot 自动回复最小间隔（毫秒；未配置按默认策略） */
  botCooldownMs?: number;
  /** 主 Bot 每 UTC 日最多自动回复条数（未配置按默认策略） */
  botDailyLimit?: number;
}

export interface DmConversationView {
  id: string;
  participants: User[];
  lastMessage?: DmMessageView;
  unread: number;
  createdAt: number;
  updatedAt: number;
  /** 当前请求者是否静音该会话（静音后不推送离线通知） */
  muted?: boolean;
  /** 当前请求者是否归档该会话（默认列表隐藏） */
  archived?: boolean;
  /** 当前请求者视角的主 Bot 私聊授权状态 */
  botPolicy?: DmBotPolicyView;
}

/** 主电脑 Host 视角的好友 + 会话授权概览（供主 Bot 私聊/在线状态工具使用） */
export interface HostSocialFriendView extends FriendContactView {
  groupName?: string;
  conversationId?: string;
  botMode?: BotDmMode;
  /** 对方是否允许我方主 Bot 回复 */
  peerAllowsBotReplies?: boolean;
  /** 当前是否满足主 Bot 代发条件（reply 模式且对方允许 Bot 回复） */
  canBotMessage: boolean;
}

export interface HostSocialOverviewView {
  self: User;
  friends: HostSocialFriendView[];
  groups: FriendGroupView[];
}

export interface HostSendDmResult {
  message: DmMessageView;
  conversation: DmConversationView;
  friend: FriendContactView;
}

export type GatewayEvent =
  | { type: "friend.request"; request: FriendRequestView }
  | { type: "friend.accepted"; friend: FriendContactView }
  | { type: "friend.removed"; userId: string }
  | { type: "friend.blocked"; userId: string }
  | { type: "friend.presence"; userId: string; online: boolean }
  | { type: "dm.message"; conversationId: string; message: DmMessageView }
  | { type: "dm.read"; conversationId: string; userId: string; readAt: number }
  | { type: "host.invited"; hostId: string; role: HostMemberRole }
  | { type: "host.member.changed"; hostId: string }
  | { type: "dm.bot_draft"; conversationId: string; message: DmMessageView; ownerUserId: string }
  | { type: "room.invite"; invite: SharedRoomInviteView }
  | { type: "room.changed"; roomId: string; room?: SharedRoomSummary; removed?: boolean }
  | { type: "room.timeline"; roomId: string; seq: number }
  | { type: "room.turn"; roomId: string; postId: string; turn: SharedRoomTurnView }
  | { type: "room.turn.delta"; roomId: string; turnId: string; delta: string }
  | { type: "room.typing"; roomId: string; userId: string; name: string; at: number }
  | { type: "room.approval"; roomId: string; approval?: SharedRoomApprovalView; approvalId?: string; resolved?: boolean; approved?: boolean };

/** Gateway → 主电脑 Host 的事件（Host 通过 /api/host/events SSE 订阅） */
export type GatewayHostEvent =
  | {
      type: "dm.message";
      conversationId: string;
      ownerUserId: string;
      peerUserId: string;
      botMode: Exclude<BotDmMode, "off">;
      message: DmMessageView;
      conversation: DmConversationView;
      /** 最近最多 20 条会话消息，供主 Bot 私聊助手理解上下文 */
      recentMessages?: DmMessageView[];
    }
  | { type: "host.member.changed"; hostId: string }
  | { type: "room.turn.requested"; job: SharedRoomTurnJob }
  | { type: "room.turn.stop"; roomId: string; turnId: string; botMemberId: string; reason?: string }
  | { type: "room.membership.changed"; roomId: string; botMemberId: string; sessionId: string; action: "removed" | "room_removed" }
  | {
      type: "p2p.session";
      sessionId: string;
      hostId: string;
      userId: string;
      deviceId: string;
      role: string;
      desktopControl: boolean;
      scopes: string[];
      expiresAt: number;
      iceServers?: Array<{
        urls: string | string[];
        username?: string;
        credential?: string;
        credentialType?: string;
      }>;
      iceTransportPolicy?: "all" | "relay";
    }
  | {
      type: "p2p.signal";
      sessionId: string;
      hostId: string;
      userId: string;
      seq: number;
      from: string;
      to: string;
      signalType: string;
      payload: unknown;
      createdAt: number;
    }
  | {
      type: "p2p.session.state";
      sessionId: string;
      hostId: string;
      userId: string;
      previousState: string;
      state: string;
      reason?: string;
      at: number;
    };
