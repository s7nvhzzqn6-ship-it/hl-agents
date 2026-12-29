import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BotDmMode,
  DmConversationView,
  DmMessageView,
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendPrivacyView,
  FriendRequestView,
  User,
} from "@hl/contracts";
import { GatewayApiError, gatewayApi } from "../../core/gateway-api.ts";

export type GatewaySocialStatus = "loading" | "unconfigured" | "signed-out" | "ready" | "error";

export interface GatewaySocialController {
  status: GatewaySocialStatus;
  user: User | null;
  privacy: FriendPrivacyView | null;
  friends: FriendContactView[];
  groups: FriendGroupView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  conversations: DmConversationView[];
  blocks: User[];
  error: string | null;
  /** SSE 每次事件递增，DM 页面据此重新拉消息 */
  eventVersion: number;
  refresh: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  snapshot: () => { friends: FriendContactView[]; groups: FriendGroupView[]; conversations: DmConversationView[]; user: User | null };
  searchUser: (handle: string) => Promise<User>;
  sendFriendRequest: (input: { handle?: string; userId?: string; message?: string }) => Promise<void>;
  createFriendInvite: (input?: { expiresInMs?: number; maxUses?: number }) => Promise<FriendInviteView>;
  listFriendInvites: () => Promise<FriendInviteSummary[]>;
  revokeFriendInvite: (id: string) => Promise<FriendInviteSummary>;
  acceptFriendInvite: (token: string) => Promise<FriendContactView>;
  acceptRequest: (id: string) => Promise<void>;
  rejectRequest: (id: string) => Promise<void>;
  cancelRequest: (id: string) => Promise<void>;
  updateFriend: (
    friendId: string,
    input: { remark?: string | null; groupId?: string | null; pinned?: boolean; order?: number | null },
  ) => Promise<void>;
  removeFriend: (friendId: string) => Promise<void>;
  blockUser: (userId: string) => Promise<void>;
  unblockUser: (userId: string) => Promise<void>;
  createGroup: (name: string) => Promise<void>;
  renameGroup: (id: string, name: string) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  updatePrivacy: (patch: Partial<FriendPrivacyView>) => Promise<void>;
  openConversation: (userId: string) => Promise<DmConversationView>;
  refreshConversation: (conversationId: string) => Promise<{ messages: DmMessageView[]; conversation: DmConversationView | undefined }>;
  sendMessage: (conversationId: string, content: string, clientMessageId?: string) => Promise<void>;
  markRead: (conversationId: string, messageId?: string) => Promise<void>;
  updateBotPolicy: (conversationId: string, input: { mode?: BotDmMode; allowBotReplies?: boolean }) => Promise<void>;
}

export function useGatewaySocial(enabled = true): GatewaySocialController {
  const [status, setStatus] = useState<GatewaySocialStatus>(enabled ? "loading" : "unconfigured");
  const [user, setUser] = useState<User | null>(null);
  const [privacy, setPrivacy] = useState<FriendPrivacyView | null>(null);
  const [friends, setFriends] = useState<FriendContactView[]>([]);
  const [groups, setGroups] = useState<FriendGroupView[]>([]);
  const [incoming, setIncoming] = useState<FriendRequestView[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequestView[]>([]);
  const [conversations, setConversations] = useState<DmConversationView[]>([]);
  const [blocks, setBlocks] = useState<User[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [eventVersion, setEventVersion] = useState(0);
  const aliveRef = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const stateRef = useRef({ friends: [] as FriendContactView[], groups: [] as FriendGroupView[], conversations: [] as DmConversationView[], user: null as User | null });
  stateRef.current = { friends, groups, conversations, user };

  const clearSocial = useCallback(() => {
    setUser(null);
    setFriends([]);
    setGroups([]);
    setIncoming([]);
    setOutgoing([]);
    setConversations([]);
    setBlocks([]);
    setPrivacy(null);
    setError(null);
  }, []);

  const refresh = useCallback(async () => {
    if (!enabledRef.current) {
      setStatus("unconfigured");
      return;
    }
    try {
      const [me, friendData, requests, conversationsData, blockData] = await Promise.all([
        gatewayApi.me(),
        gatewayApi.friends(),
        gatewayApi.requests(),
        gatewayApi.conversations(),
        gatewayApi.blocks(),
      ]);
      if (!aliveRef.current) return;
      setUser(me.user ?? null);
      setPrivacy(me.privacy ?? null);
      setFriends(Array.isArray(friendData.friends) ? friendData.friends : []);
      setGroups(Array.isArray(friendData.groups) ? friendData.groups : []);
      setIncoming(Array.isArray(requests.incoming) ? requests.incoming : []);
      setOutgoing(Array.isArray(requests.outgoing) ? requests.outgoing : []);
      setConversations(
        Array.isArray(conversationsData.conversations) ? conversationsData.conversations : [],
      );
      setBlocks(Array.isArray(blockData.blocks) ? blockData.blocks : []);
      setError(null);
      setStatus("ready");
    } catch (caught) {
      if (!aliveRef.current) return;
      if (caught instanceof GatewayApiError) {
        if (caught.status === 401) {
          setUser(null);
          setFriends([]);
          setGroups([]);
          setIncoming([]);
          setOutgoing([]);
          setConversations([]);
          setBlocks([]);
          setPrivacy(null);
          setStatus("signed-out");
          setError(null);
          return;
        }
        if (caught.code === "GATEWAY_NOT_CONFIGURED" || caught.code === "GATEWAY_UNREACHABLE") {
          setStatus("unconfigured");
          setError(caught.message);
          return;
        }
      }
      setStatus("error");
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    if (!enabled) {
      clearSocial();
      setStatus("unconfigured");
      return () => {
        aliveRef.current = false;
      };
    }
    setStatus("loading");
    void refresh();
    return () => {
      aliveRef.current = false;
    };
  }, [enabled, clearSocial, refresh]);

  // Gateway 用户级 SSE：事件到达时拉取最新好友/会话列表
  useEffect(() => {
    if (status !== "ready") return;
    const source = new EventSource("/gateway-api/api/events");
    const onEvent = () => {
      setEventVersion((value) => value + 1);
      void refresh();
    };
    const names = [
      "friend.request",
      "friend.accepted",
      "friend.removed",
      "friend.blocked",
      "friend.presence",
      "dm.message",
      "dm.read",
      "dm.bot_draft",
      "host.invited",
      "host.member.changed",
      "room.invite",
      "room.changed",
      "room.timeline",
      "room.turn",
      "room.turn.delta",
      "room.approval",
      "gateway.resync",
    ];
    for (const name of names) source.addEventListener(name, onEvent);
    source.onerror = () => {
      // EventSource 自动重连；401 时下一轮 refresh 会落到 signed-out
    };
    return () => {
      for (const name of names) source.removeEventListener(name, onEvent);
      source.close();
    };
  }, [status, refresh]);

  const login = useCallback(
    async (username: string, password: string) => {
      setError(null);
      await gatewayApi.login(username, password);
      await refresh();
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    await gatewayApi.logout().catch(() => undefined);
    setUser(null);
    setFriends([]);
    setGroups([]);
    setIncoming([]);
    setOutgoing([]);
    setConversations([]);
    setBlocks([]);
    setPrivacy(null);
    setStatus("signed-out");
  }, []);

  const wrap = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T> => {
      try {
        const result = await action();
        await refresh();
        return result;
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        setError(message);
        throw caught;
      }
    },
    [refresh],
  );

  return {
    status,
    user,
    privacy,
    friends,
    groups,
    incoming,
    outgoing,
    conversations,
    blocks,
    error,
    eventVersion,
    refresh,
    login,
    logout,
    snapshot: () => stateRef.current,
    searchUser: (handle) => gatewayApi.searchUser(handle).then((r) => r.user),
    sendFriendRequest: async (input) => {
      await wrap(() => gatewayApi.sendFriendRequest(input));
    },
    createFriendInvite: async (input) => (await gatewayApi.createFriendInvite(input)).invite,
    listFriendInvites: async () => (await gatewayApi.friendInvites()).invites,
    revokeFriendInvite: async (id) => (await gatewayApi.revokeFriendInvite(id)).invite,
    acceptFriendInvite: async (token) => (await wrap(() => gatewayApi.acceptFriendInvite(token))).friend,
    acceptRequest: async (id) => {
      await wrap(() => gatewayApi.acceptFriendRequest(id));
    },
    rejectRequest: async (id) => {
      await wrap(() => gatewayApi.rejectFriendRequest(id));
    },
    cancelRequest: async (id) => {
      await wrap(() => gatewayApi.cancelFriendRequest(id));
    },
    updateFriend: async (friendId, input) => {
      await wrap(() => gatewayApi.updateFriend(friendId, input));
    },
    removeFriend: async (friendId) => {
      await wrap(() => gatewayApi.removeFriend(friendId));
    },
    blockUser: async (userId) => {
      await wrap(() => gatewayApi.blockUser(userId));
    },
    unblockUser: async (userId) => {
      await wrap(() => gatewayApi.unblockUser(userId));
    },
    createGroup: async (name) => {
      await wrap(() => gatewayApi.createGroup(name));
    },
    renameGroup: async (id, name) => {
      await wrap(() => gatewayApi.renameGroup(id, name));
    },
    deleteGroup: async (id) => {
      await wrap(() => gatewayApi.deleteGroup(id));
    },
    updatePrivacy: async (patch) => {
      await wrap(() => gatewayApi.updatePrivacy(patch));
    },
    openConversation: (userId) => wrap(() => gatewayApi.openConversation(userId).then((r) => r.conversation)),
    refreshConversation: async (conversationId) => {
      try {
        const [messages, conversations] = await Promise.all([
          gatewayApi.messages(conversationId, 100),
          gatewayApi.conversations(),
        ]);
        if (aliveRef.current) setConversations(conversations.conversations);
        return {
          messages: messages.messages,
          conversation: conversations.conversations.find((c) => c.id === conversationId),
        };
      } catch {
        return { messages: [], conversation: undefined };
      }
    },
    sendMessage: async (conversationId, content, clientMessageId) => {
      await wrap(() => gatewayApi.sendMessage(conversationId, content, clientMessageId));
    },
    markRead: async (conversationId, messageId) => {
      await wrap(() => gatewayApi.markRead(conversationId, messageId));
    },
    updateBotPolicy: async (conversationId, input) => {
      await wrap(() => gatewayApi.updateBotPolicy(conversationId, input));
    },
  };
}
