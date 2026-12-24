/**
 * Gateway（账号 / 好友 / 私聊 / 主机注册）对外契约。
 * 这些类型只描述 Gateway API，不改变现有单机 Host 的数据契约。
 */
import type { User } from "./identity.ts";

export type HostMemberRole = "owner" | "admin" | "member" | "viewer";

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
}

export interface HostInviteView {
  token: string;
  hostId: string;
  role: Exclude<HostMemberRole, "owner">;
  expiresAt: number;
  createdAt: number;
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
  /** 预留：在线状态由在线设备上报，当前默认 false */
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

export interface DmMessageView {
  id: string;
  conversationId: string;
  senderType: "user" | "bot";
  senderUserId?: string;
  senderBotId?: string;
  onBehalfOfUserId?: string;
  content: string;
  clientMessageId?: string;
  createdAt: number;
}

export interface DmConversationView {
  id: string;
  participants: User[];
  lastMessage?: DmMessageView;
  unread: number;
  createdAt: number;
  updatedAt: number;
}

export type GatewayEvent =
  | { type: "friend.request"; request: FriendRequestView }
  | { type: "friend.accepted"; friend: FriendContactView }
  | { type: "friend.removed"; userId: string }
  | { type: "friend.blocked"; userId: string }
  | { type: "dm.message"; conversationId: string; message: DmMessageView }
  | { type: "dm.read"; conversationId: string; userId: string; readAt: number }
  | { type: "host.invited"; hostId: string; role: HostMemberRole }
  | { type: "host.member.changed"; hostId: string };
