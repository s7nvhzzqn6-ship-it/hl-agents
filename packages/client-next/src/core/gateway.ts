/** 客户端调用 Gateway 的 API（Host 同源 /gateway-api 代理）。纯文字 IM/好友第一阶段。 */
import type {
  BotDmMode,
  DmConversationView,
  DmImageAttachmentView,
  DmMessageView,
  DmVideoAttachmentView,
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendPrivacyView,
  FriendRequestView,
  GatewayHostView,
  HostInviteSummary,
  HostInviteView,
  SharedBotCapability,
  SharedBotRespondTo,
  SharedMyBotOption,
  SharedRoomAttachmentView,
  SharedRoomCreateInput,
  SharedRoomImportInput,
  SharedRoomInviteView,
  SharedRoomPostCreateInput,
  SharedRoomPostView,
  SharedRoomSearchResult,
  SharedRoomSummary,
  SharedRoomTimelineView,
  SharedRoomUpdateInput,
  SharedRoomView,
  User,
} from "@hl/contracts";

const BASE = "/gateway-api";

export class GatewayApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "GatewayApiError";
    this.status = status;
    this.code = code;
  }
}

async function gw<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    ...(typeof init.body === "string" ? { body: init.body } : {}),
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new GatewayApiError(res.status, error?.code ?? "HTTP_" + res.status, error?.message ?? "Gateway 请求失败");
  }
  if (data === null || typeof data !== "object") {
    // 开发代理缺失/错误页兜底时可能返回 200 HTML，不能当成功响应交给页面解构
    throw new GatewayApiError(502, "INVALID_RESPONSE", "Gateway 返回了无效响应");
  }
  return data as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

export const gatewayApi = {
  me: () => gw<{ user: User; privacy: FriendPrivacyView }>("/api/auth/me"),
  login: (username: string, password: string) =>
    gw<{ user: User; expiresAt: number }>("/api/auth/login", {
      method: "POST",
      body: jsonBody({ username, password }),
    }),
  logout: () => gw<{ ok: true }>("/api/auth/logout", { method: "POST" }),
  changePassword: (oldPassword: string, newPassword: string) =>
    gw<{ ok: true }>("/api/auth/change-password", {
      method: "POST",
      body: jsonBody({ oldPassword, newPassword }),
    }),

  searchUser: (handle: string) =>
    gw<{ user: User }>("/api/users/search?handle=" + encodeURIComponent(handle)),
  friends: () => gw<{ friends: FriendContactView[]; groups: FriendGroupView[] }>("/api/friends"),
  requests: () =>
    gw<{ incoming: FriendRequestView[]; outgoing: FriendRequestView[] }>("/api/friends/requests"),
  sendFriendRequest: (input: { handle?: string; userId?: string; message?: string }) =>
    gw<{ request: FriendRequestView; autoAccepted?: FriendContactView }>("/api/friends/requests", {
      method: "POST",
      body: jsonBody(input),
    }),
  createFriendInvite: (input: { expiresInMs?: number; maxUses?: number } = {}) =>
    gw<{ invite: FriendInviteView }>("/api/friend-invites", {
      method: "POST",
      body: jsonBody(input),
    }),
  friendInvites: () => gw<{ invites: FriendInviteSummary[] }>("/api/friend-invites"),
  revokeFriendInvite: (id: string) =>
    gw<{ invite: FriendInviteSummary }>(`/api/friend-invites/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  acceptFriendInvite: (token: string) =>
    gw<{ friend: FriendContactView }>(`/api/friend-invites/${encodeURIComponent(token)}/accept`, {
      method: "POST",
    }),
  acceptFriendRequest: (id: string) =>
    gw<{ friend: FriendContactView }>(`/api/friends/requests/${encodeURIComponent(id)}/accept`, {
      method: "POST",
    }),
  rejectFriendRequest: (id: string) =>
    gw<{ request: FriendRequestView }>(`/api/friends/requests/${encodeURIComponent(id)}/reject`, {
      method: "POST",
    }),
  cancelFriendRequest: (id: string) =>
    gw<{ request: FriendRequestView }>(`/api/friends/requests/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    }),
  updateFriend: (
    friendId: string,
    input: { remark?: string | null; groupId?: string | null; pinned?: boolean; order?: number | null },
  ) =>
    gw<{ friend: FriendContactView }>(`/api/friends/${encodeURIComponent(friendId)}`, {
      method: "PATCH",
      body: jsonBody(input),
    }),
  removeFriend: (friendId: string) =>
    gw<{ ok: true }>(`/api/friends/${encodeURIComponent(friendId)}`, { method: "DELETE" }),
  blocks: () => gw<{ blocks: User[] }>("/api/friends/blocks"),
  blockUser: (userId: string) =>
    gw<{ ok: true }>("/api/friends/blocks", { method: "POST", body: jsonBody({ userId }) }),
  unblockUser: (userId: string) =>
    gw<{ ok: true }>(`/api/friends/blocks/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  createGroup: (name: string) =>
    gw<{ group: FriendGroupView }>("/api/friend-groups", { method: "POST", body: jsonBody({ name }) }),
  renameGroup: (id: string, name: string) =>
    gw<{ group: FriendGroupView }>(`/api/friend-groups/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: jsonBody({ name }),
    }),
  deleteGroup: (id: string) =>
    gw<{ ok: true }>(`/api/friend-groups/${encodeURIComponent(id)}`, { method: "DELETE" }),
  reorderGroups: (groupIds: string[]) =>
    gw<{ groups: FriendGroupView[] }>("/api/friend-groups/reorder", {
      method: "POST",
      body: jsonBody({ groupIds }),
    }),
  privacy: () => gw<{ privacy: FriendPrivacyView }>("/api/me/privacy"),
  updatePrivacy: (patch: Partial<FriendPrivacyView>) =>
    gw<{ privacy: FriendPrivacyView }>("/api/me/privacy", {
      method: "PATCH",
      body: jsonBody(patch),
    }),

  conversations: () =>
    gw<{ conversations: DmConversationView[] }>("/api/dm/conversations?includeArchived=1"),
  openConversation: (userId: string) =>
    gw<{ conversation: DmConversationView }>("/api/dm/conversations", {
      method: "POST",
      body: jsonBody({ userId }),
    }),
  messages: (conversationId: string, limit = 50) =>
    gw<{ messages: DmMessageView[]; hasMore: boolean }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}`,
    ),
  sendMessage: (conversationId: string, content: string, clientMessageId?: string) =>
    gw<{ message: DmMessageView; conversation: DmConversationView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/messages`,
      { method: "POST", body: jsonBody({ content, ...(clientMessageId ? { clientMessageId } : {}) }) },
    ),
  uploadDmImage: (conversationId: string, file: File, mime?: string) =>
    gw<{ image: DmImageAttachmentView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: "POST",
        body: file,
        headers: {
          "Content-Type": mime || file.type || "application/octet-stream",
          "x-file-name": encodeURIComponent(file.name || "image"),
        },
      },
    ),
  dmImageUrl: (imageId: string): string =>
    `${BASE}/api/dm/images/${encodeURIComponent(imageId)}`,
  uploadDmVideo: (
    conversationId: string,
    blob: Blob,
    meta: {
      name: string;
      mime: string;
      durationMs?: number;
      width?: number;
      height?: number;
    },
  ) =>
    gw<{ video: DmVideoAttachmentView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/videos`,
      {
        method: "POST",
        body: blob,
        headers: {
          "Content-Type": meta.mime || blob.type || "video/mp4",
          "x-file-name": encodeURIComponent(meta.name || "video"),
          ...(meta.durationMs !== undefined
            ? { "x-video-duration-ms": String(Math.round(meta.durationMs)) }
            : {}),
          ...(meta.width !== undefined ? { "x-video-width": String(Math.round(meta.width)) } : {}),
          ...(meta.height !== undefined
            ? { "x-video-height": String(Math.round(meta.height)) }
            : {}),
        },
      },
    ),
  dmVideoUrl: (videoId: string): string =>
    `${BASE}/api/dm/media/${encodeURIComponent(videoId)}`,
  markRead: (conversationId: string, messageId?: string) =>
    gw<{ conversation: DmConversationView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/read`,
      { method: "POST", body: jsonBody(messageId ? { messageId } : {}) },
    ),
  updateConversationPrefs: (
    conversationId: string,
    input: { muted?: boolean; archived?: boolean },
  ) =>
    gw<{ conversation: DmConversationView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/prefs`,
      { method: "PATCH", body: jsonBody(input) },
    ),
  deleteConversation: (conversationId: string) =>
    gw<{ ok: true }>(`/api/dm/conversations/${encodeURIComponent(conversationId)}`, {
      method: "DELETE",
    }),
  updateBotPolicy: (
    conversationId: string,
    input: { mode?: BotDmMode; allowBotReplies?: boolean },
  ) =>
    gw<{ conversation: DmConversationView }>(
      `/api/dm/conversations/${encodeURIComponent(conversationId)}/bot-policy`,
      { method: "PATCH", body: jsonBody(input) },
    ),

  hosts: () => gw<{ hosts: GatewayHostView[]; homeHostId?: string }>("/api/hosts"),
  myBots: () =>
    gw<{
      hosts: Array<{
        id: string;
        name: string;
        platform: string;
        status: "online" | "offline";
        isHome: boolean;
        endpoint?: string;
        bots: Array<{ id: string; name: string; primary?: boolean; group?: string; phase?: string }>;
      }>;
    }>("/api/me/bots"),
  acceptHostInvite: (token: string) =>
    gw<{ host: GatewayHostView }>(`/api/host-invites/${encodeURIComponent(token)}/accept`, {
      method: "POST",
    }),
  hostInvites: (hostId: string) =>
    gw<{ invites: HostInviteSummary[] }>(`/api/hosts/${encodeURIComponent(hostId)}/invites`),
  createHostInvite: (hostId: string, input: { role?: string; expiresInMs?: number } = {}) =>
    gw<{ invite: HostInviteView }>(`/api/hosts/${encodeURIComponent(hostId)}/invites`, {
      method: "POST",
      body: jsonBody(input),
    }),
  revokeHostInvite: (inviteId: string) =>
    gw<{ invite: HostInviteSummary }>(`/api/host-invites/${encodeURIComponent(inviteId)}`, {
      method: "DELETE",
    }),
  updateHost: (hostId: string, input: { name?: string; endpoint?: string }) =>
    gw<{ host: GatewayHostView }>(`/api/hosts/${encodeURIComponent(hostId)}`, {
      method: "PATCH",
      body: jsonBody(input),
    }),
  removeHost: (hostId: string) =>
    gw<{ ok: true }>(`/api/hosts/${encodeURIComponent(hostId)}`, { method: "DELETE" }),
  updateHostMember: (hostId: string, userId: string, role: "admin" | "member" | "viewer") =>
    gw<{ host: GatewayHostView }>(
      `/api/hosts/${encodeURIComponent(hostId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: jsonBody({ role }) },
    ),
  removeHostMember: (hostId: string, userId: string) =>
    gw<{ ok: true }>(
      `/api/hosts/${encodeURIComponent(hostId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  setHostDesktopControl: (hostId: string, userId: string) =>
    gw<{ host: GatewayHostView }>(`/api/hosts/${encodeURIComponent(hostId)}/desktop-control`, {
      method: "POST",
      body: jsonBody({ userId }),
    }),
  rotateHostSecret: (hostId: string) =>
    gw<{ host: GatewayHostView; hostSecret: string }>(
      `/api/hosts/${encodeURIComponent(hostId)}/rotate-secret`,
      { method: "POST" },
    ),

  // ── 共享群聊（多人 + 各自主人邀请自己的 Bot） ─────────────────────────────
  sharedRooms: () => gw<{ rooms: SharedRoomSummary[] }>("/api/rooms"),
  createSharedRoom: (input: SharedRoomCreateInput) =>
    gw<{ room: SharedRoomView }>("/api/rooms", { method: "POST", body: jsonBody(input) }),
  sharedRoom: (roomId: string) =>
    gw<{ room: SharedRoomView }>(`/api/rooms/${encodeURIComponent(roomId)}`),
  updateSharedRoom: (roomId: string, input: SharedRoomUpdateInput) =>
    gw<{ room: SharedRoomView }>(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: "PATCH",
      body: jsonBody(input),
    }),
  dissolveSharedRoom: (roomId: string) =>
    gw<{ ok: true }>(`/api/rooms/${encodeURIComponent(roomId)}/dissolve`, { method: "POST" }),
  leaveSharedRoom: (roomId: string) =>
    gw<{ ok: true }>(`/api/rooms/${encodeURIComponent(roomId)}/leave`, { method: "POST" }),
  transferSharedRoom: (roomId: string, targetUserId: string) =>
    gw<{ ok: true }>(`/api/rooms/${encodeURIComponent(roomId)}/transfer`, {
      method: "POST",
      body: jsonBody({ targetUserId }),
    }),
  sharedRoomTimeline: (roomId: string, beforeSeq?: number, limit = 30) =>
    gw<SharedRoomTimelineView>(
      `/api/rooms/${encodeURIComponent(roomId)}/timeline?limit=${limit}` +
        (beforeSeq !== undefined ? `&beforeSeq=${beforeSeq}` : ""),
    ),
  postSharedRoomMessage: (
    roomId: string,
    input: SharedRoomPostCreateInput | string,
    clientPostId?: string,
  ) => {
    const payload: SharedRoomPostCreateInput =
      typeof input === "string" ? { text: input, ...(clientPostId ? { clientPostId } : {}) } : input;
    return gw<{ room: SharedRoomView; post: SharedRoomPostView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/posts`,
      { method: "POST", body: jsonBody(payload) },
    );
  },
  editSharedRoomMessage: (roomId: string, postId: string, text: string) =>
    gw<{ post: SharedRoomPostView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/posts/${encodeURIComponent(postId)}`,
      { method: "PATCH", body: jsonBody({ text }) },
    ),
  deleteSharedRoomMessage: (roomId: string, postId: string) =>
    gw<{ post: SharedRoomPostView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/posts/${encodeURIComponent(postId)}`,
      { method: "DELETE" },
    ),
  reactSharedRoomMessage: (roomId: string, postId: string, emoji: string) =>
    gw<{ post: SharedRoomPostView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/posts/${encodeURIComponent(postId)}/reactions`,
      { method: "POST", body: jsonBody({ emoji }) },
    ),
  uploadSharedRoomFile: (roomId: string, file: File) =>
    gw<{ attachment: SharedRoomAttachmentView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads?name=${encodeURIComponent(file.name || "file")}`,
      {
        method: "POST",
        body: file,
        headers: { "Content-Type": file.type || "application/octet-stream" },
      },
    ),
  sharedRoomFileUrl: (roomId: string, fileId: string): string =>
    `${BASE}/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(fileId)}`,
  searchSharedRoomMessages: (query: string, roomId?: string, limit = 50) =>
    gw<SharedRoomSearchResult>(
      `/api/rooms/search?q=${encodeURIComponent(query)}&limit=${limit}` +
        (roomId ? `&roomId=${encodeURIComponent(roomId)}` : ""),
    ),
  sendSharedRoomTyping: (roomId: string) =>
    gw<{ ok: true }>(`/api/rooms/${encodeURIComponent(roomId)}/typing`, {
      method: "POST",
      body: "{}",
    }),
  markSharedRoomRead: (roomId: string, throughSeq: number) =>
    gw<{ room: SharedRoomView }>(`/api/rooms/${encodeURIComponent(roomId)}/read`, {
      method: "POST",
      body: jsonBody({ throughSeq }),
    }),
  importSharedRoomTimeline: (roomId: string, input: SharedRoomImportInput) =>
    gw<{ room: SharedRoomView }>(`/api/rooms/${encodeURIComponent(roomId)}/import-timeline`, {
      method: "POST",
      body: jsonBody(input),
    }),
  sharedRoomInvites: () =>
    gw<{ incoming: SharedRoomInviteView[]; outgoing: SharedRoomInviteView[] }>("/api/rooms/invites"),
  acceptSharedRoomInvite: (inviteId: string) =>
    gw<{ room: SharedRoomView; botRequest?: SharedRoomInviteView }>(
      `/api/rooms/invites/${encodeURIComponent(inviteId)}/accept`,
      { method: "POST" },
    ),
  declineSharedRoomInvite: (inviteId: string) =>
    gw<{ ok: true }>(`/api/rooms/invites/${encodeURIComponent(inviteId)}/decline`, { method: "POST" }),
  revokeSharedRoomInvite: (inviteId: string) =>
    gw<{ ok: true }>(`/api/rooms/invites/${encodeURIComponent(inviteId)}/revoke`, { method: "POST" }),
  sharedRoomMyBots: (roomId?: string) =>
    gw<{ bots: SharedMyBotOption[] }>(
      `/api/rooms/my-bots${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`,
    ),
  addSharedRoomBot: (
    roomId: string,
    input: {
      botId: string;
      nickname?: string;
      respondTo?: SharedBotRespondTo;
      allowBotHandoff?: boolean;
      capabilityProfile?: SharedBotCapability;
    },
  ) =>
    gw<{ room: SharedRoomView }>(`/api/rooms/${encodeURIComponent(roomId)}/my-bots`, {
      method: "POST",
      body: jsonBody(input),
    }),
  updateSharedRoomBot: (
    roomId: string,
    botMemberId: string,
    input: {
      nickname?: string;
      respondTo?: SharedBotRespondTo;
      allowBotHandoff?: boolean;
      capabilityProfile?: SharedBotCapability;
    },
  ) =>
    gw<{ room: SharedRoomView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/bots/${encodeURIComponent(botMemberId)}`,
      { method: "PATCH", body: jsonBody(input) },
    ),
  removeSharedRoomBot: (roomId: string, botMemberId: string) =>
    gw<{ ok: true }>(
      `/api/rooms/${encodeURIComponent(roomId)}/bots/${encodeURIComponent(botMemberId)}`,
      { method: "DELETE" },
    ),
  inviteToSharedRoom: (roomId: string, userIds: string[], askBot = false, note?: string) =>
    gw<{ invites: SharedRoomInviteView[] }>(
      `/api/rooms/${encodeURIComponent(roomId)}/invite-users`,
      { method: "POST", body: jsonBody({ userIds, askBot, ...(note ? { note } : {}) }) },
    ),
  requestSharedBotInvite: (roomId: string, targetUserId: string, note?: string) =>
    gw<{ invite: SharedRoomInviteView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/request-bot`,
      { method: "POST", body: jsonBody({ targetUserId, ...(note ? { note } : {}) }) },
    ),
  removeSharedRoomMember: (roomId: string, userId: string) =>
    gw<{ ok: true }>(
      `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  stopSharedRoomTurn: (roomId: string, turnId: string) =>
    gw<{ room: SharedRoomView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/turns/${encodeURIComponent(turnId)}/stop`,
      { method: "POST" },
    ),
  retrySharedRoomTurn: (roomId: string, turnId: string) =>
    gw<{ room: SharedRoomView }>(
      `/api/rooms/${encodeURIComponent(roomId)}/turns/${encodeURIComponent(turnId)}/retry`,
      { method: "POST" },
    ),
  resolveSharedRoomApproval: (approvalId: string, approved: boolean) =>
    gw<{ ok: true }>(`/api/rooms/approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST",
      body: jsonBody({ approved }),
    }),
};
