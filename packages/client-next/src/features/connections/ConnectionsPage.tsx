import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Globe2, LogIn, Mail, MessageCircle, MessagesSquare, RefreshCw, Users, WifiOff } from "lucide-react";
import type {
  DmConversationView,
  FriendContactView,
  FriendGroupView,
  FriendRequestView,
  User,
} from "@hl/contracts";
import { api, gatewayApi, useGatewayConnection, useGatewayEvent } from "../../core/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { CreateLocalRoomModal } from "../../app/CreateLocalRoomModal.tsx";
import { CreateSharedRoomModal } from "../../app/CreateSharedRoomModal.tsx";
import { DmTab } from "./DmTab.tsx";
import { FriendsTab } from "./FriendsTab.tsx";
import { InvitesTab } from "./InvitesTab.tsx";
import { LocalRoomsTab, SharedRoomsTab } from "./ImRoomsTabs.tsx";
import { classifyGatewayError, errorMessage, type GatewayStatus } from "./utils.ts";

type ConnectionsTab = "friends" | "dm" | "invites" | "rooms" | "shared";
const CONNECTIONS_TABS: ConnectionsTab[] = ["friends", "dm", "invites", "rooms", "shared"];

function RailBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="absolute -right-2.5 -top-2 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[9.5px] font-semibold leading-none text-white">
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function ConnectionsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const dmParam = searchParams.get("dm");
  const initialTab = (): ConnectionsTab => {
    if (tabParam && (CONNECTIONS_TABS as string[]).includes(tabParam)) {
      return tabParam as ConnectionsTab;
    }
    return dmParam ? "dm" : "dm";
  };
  const [tab, setTab] = useState<ConnectionsTab>(initialTab);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(() => dmParam);
  const [friendProfileTarget, setFriendProfileTarget] = useState<string | null>(null);
  const [autoOpenAdd, setAutoOpenAdd] = useState(false);
  const [createLocalOpen, setCreateLocalOpen] = useState(false);
  const [createSharedOpen, setCreateSharedOpen] = useState(false);
  const [localRoomId, setLocalRoomId] = useState<string | null>(null);
  const [sharedRoomId, setSharedRoomId] = useState<string | null>(null);

  useEffect(() => {
    if (tabParam && (CONNECTIONS_TABS as string[]).includes(tabParam)) {
      setTab(tabParam as ConnectionsTab);
      setSelectedPeerId(dmParam);
    } else if (dmParam) {
      setTab("dm");
      setSelectedPeerId(dmParam);
    } else if (!tabParam) {
      setTab((current) => (current === "rooms" || current === "shared" ? current : "dm"));
      setSelectedPeerId(null);
    }
  }, [tabParam, dmParam]);

  const changeTab = (next: ConnectionsTab): void => {
    setTab(next);
    setAutoOpenAdd(false);
    setFriendProfileTarget(null);
    const nextParams = new URLSearchParams(searchParams);
    if (next === "invites" || next === "friends" || next === "rooms" || next === "shared") {
      nextParams.set("tab", next);
    } else {
      nextParams.delete("tab");
    }
    if (next !== "dm") {
      nextParams.delete("dm");
      setSelectedPeerId(null);
    }
    setSearchParams(nextParams, { replace: true });
  };

  const selectPeer = useCallback(
    (peerId: string | null): void => {
      setSelectedPeerId(peerId);
      const nextParams = new URLSearchParams(searchParams);
      if (peerId) {
        nextParams.delete("tab");
        nextParams.set("dm", peerId);
      } else {
        nextParams.delete("dm");
      }
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const [status, setStatus] = useState<GatewayStatus>("loading");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [friends, setFriends] = useState<FriendContactView[]>([]);
  const [friendGroups, setFriendGroups] = useState<FriendGroupView[]>([]);
  const [incoming, setIncoming] = useState<FriendRequestView[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequestView[]>([]);
  const [conversations, setConversations] = useState<DmConversationView[]>([]);
  const [blocks, setBlocks] = useState<User[]>([]);
  const [inviteCount, setInviteCount] = useState(0);
  const [dmEventVersion, setDmEventVersion] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const statusRef = useRef<GatewayStatus>("loading");
  statusRef.current = status;
  const requestIdRef = useRef(0);
  const connection = useGatewayConnection();
  const metaQuery = useQuery({
    queryKey: ["meta"],
    queryFn: () => api.meta(),
    staleTime: 60_000,
    retry: false,
  });
  const localModeRef = useRef(metaQuery.data?.gatewayMode === false);
  localModeRef.current = metaQuery.data?.gatewayMode === false;
  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
  });
  const bots = botsQuery.data ?? [];

  // 本地模式默认打开「群聊」，其他 IM 能力仍可在 Tab 里看到 Gateway 配置提示。
  useEffect(() => {
    if (tabParam || dmParam) return;
    if (metaQuery.data?.gatewayMode === false) {
      setTab((current) => (current === "dm" ? "rooms" : current));
    }
  }, [tabParam, dmParam, metaQuery.data?.gatewayMode]);

  const refreshConversations = useCallback(async () => {
    if (localModeRef.current) return;
    try {
      const data = await gatewayApi.conversations();
      setConversations(Array.isArray(data.conversations) ? data.conversations : []);
    } catch (caught) {
      if (!classifyGatewayError(caught)) {
        // 会话列表刷新失败不打断当前聊天，完整刷新仍可恢复。
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    if (localModeRef.current) {
      setUser(null);
      setFriends([]);
      setFriendGroups([]);
      setIncoming([]);
      setOutgoing([]);
      setConversations([]);
      setBlocks([]);
      setInviteCount(0);
      setError(null);
      setStatusMessage(
        "本地聊天仍可正常使用；配置并登录 Gateway 后即可添加好友、私聊与查看共享群聊邀请。",
      );
      setStatus("unconfigured");
      return;
    }
    const requestId = ++requestIdRef.current;
    try {
      const [me, friendData, requestData, conversationData, blockData, inviteData] =
        await Promise.all([
          gatewayApi.me(),
          gatewayApi.friends(),
          gatewayApi.requests(),
          gatewayApi.conversations(),
          gatewayApi.blocks(),
          gatewayApi.sharedRoomInvites(),
        ]);
      if (requestId !== requestIdRef.current) return;
      setUser(me.user ?? null);
      setFriends(Array.isArray(friendData.friends) ? friendData.friends : []);
      setFriendGroups(Array.isArray(friendData.groups) ? friendData.groups : []);
      setIncoming(Array.isArray(requestData.incoming) ? requestData.incoming : []);
      setOutgoing(Array.isArray(requestData.outgoing) ? requestData.outgoing : []);
      setConversations(
        Array.isArray(conversationData.conversations) ? conversationData.conversations : [],
      );
      setBlocks(Array.isArray(blockData.blocks) ? blockData.blocks : []);
      setInviteCount(Array.isArray(inviteData.incoming) ? inviteData.incoming.length : 0);
      setError(null);
      setStatusMessage(null);
      setStatus("ready");
    } catch (caught) {
      if (requestId !== requestIdRef.current) return;
      const failure = classifyGatewayError(caught);
      if (failure) {
        setUser(null);
        setFriends([]);
        setFriendGroups([]);
        setIncoming([]);
        setOutgoing([]);
        setConversations([]);
        setBlocks([]);
        setInviteCount(0);
        setError(null);
        setStatusMessage(failure.message);
        setStatus(failure.kind);
        return;
      }
      const message = errorMessage(caught, "无法连接 Gateway");
      if (statusRef.current === "ready") {
        setError(message);
        toast.error(message);
      } else {
        setStatus("error");
        setError(message);
      }
    }
  }, []);

  useEffect(() => {
    if (metaQuery.isPending) return;
    void refresh();
  }, [metaQuery.isPending, metaQuery.data?.gatewayMode, refresh]);

  const refreshFriends = useCallback(() => {
    void refresh();
  }, [refresh]);

  useGatewayEvent("friend.request", refreshFriends);
  useGatewayEvent("friend.accepted", refreshFriends);
  useGatewayEvent("friend.removed", refreshFriends);
  useGatewayEvent("friend.blocked", refreshFriends);
  useGatewayEvent("friend.presence", (event) => {
    setFriends((current) =>
      current.map((friend) =>
        friend.user.id === event.userId ? { ...friend, online: event.online } : friend,
      ),
    );
  });
  useGatewayEvent("room.invite", () => {
    void gatewayApi
      .sharedRoomInvites()
      .then((data) => {
        if (Array.isArray(data.incoming)) setInviteCount(data.incoming.length);
      })
      .catch(() => undefined);
  });

  useGatewayEvent("dm.message", () => {
    setDmEventVersion((value) => value + 1);
    void refreshConversations();
  });
  useGatewayEvent("dm.read", () => {
    void refreshConversations();
  });

  const markConversationRead = useCallback((conversationId: string): void => {
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === conversationId ? { ...conversation, unread: 0 } : conversation,
      ),
    );
  }, []);

  const totalUnread = conversations.reduce(
    (sum, item) => sum + (item.archived ? 0 : item.unread ?? 0),
    0,
  );

  const header = (
    <PageHeader
      title="IM"
      subtitle={
        status === "ready" && user
          ? `@${user.name} · ${friends.length} 位好友 · ${conversations.length} 个私聊`
          : "私聊、群聊、好友与共享群聊邀请"
      }
      badges={
        status === "ready" ? (
          <Badge
            tone={
              connection === "connected"
                ? "success"
                : connection === "disconnected"
                  ? "warning"
                  : "neutral"
            }
          >
            {connection === "connected"
              ? "实时同步"
              : connection === "disconnected"
                ? "实时连接中断"
                : "实时连接中"}
          </Badge>
        ) : undefined
      }
      actions={
        <Button
          variant="secondary"
          size="sm"
          icon={<RefreshCw size={13} />}
          onClick={() => {
            void refresh();
            setRefreshNonce((value) => value + 1);
          }}
          disabled={status === "loading"}
        >
          刷新
        </Button>
      }
    />
  );

  const openAddFriendFromDm = (): void => {
    setAutoOpenAdd(true);
    changeTab("friends");
  };

  let gatewayGate: ReactNode = null;
  if (status === "loading") {
    gatewayGate = <LoadingState label="正在读取 Gateway 账号…" className="py-16" />;
  } else if (status === "unconfigured") {
    gatewayGate = (
      <EmptyState
        fill
        icon={<WifiOff size={20} />}
        title="尚未连接 Gateway"
        description={
          statusMessage ??
          "本地聊天仍可正常使用；配置并登录 Gateway 后即可添加好友、私聊与查看共享群聊邀请。"
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onClick={() => navigate("/gateway")}>
              前往 Gateway 账号
            </Button>
            <Button variant="secondary" onClick={() => void refresh()}>
              重试
            </Button>
          </div>
        }
      />
    );
  } else if (status === "signed-out" || !user) {
    gatewayGate = (
      <EmptyState
        fill
        icon={<LogIn size={20} />}
        title="需要登录 Gateway 账号"
        description="当前 Gateway 账号未登录或登录已过期，请先登录后再使用好友、私聊与共享群聊邀请。"
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onClick={() => navigate("/gateway")}>
              前往 Gateway 账号
            </Button>
            <Button variant="secondary" onClick={() => void refresh()}>
              刷新
            </Button>
          </div>
        }
      />
    );
  } else if (status === "error") {
    gatewayGate = (
      <div className="flex flex-1 items-center justify-center p-4">
        <ErrorState
          title="无法读取 Gateway 数据"
          message={error ?? "请稍后重试"}
          onRetry={() => void refresh()}
        />
      </div>
    );
  }
  const gatewayReady = status === "ready" && Boolean(user);

  const railTriggerClass =
    "relative flex h-auto w-full shrink-0 flex-col items-center justify-center gap-1 rounded-xl px-1 py-2 text-[10.5px] font-medium text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] hover:text-[var(--text-1)] data-[state=active]:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] data-[state=active]:text-[var(--accent)] data-[state=active]:shadow-none max-md:w-auto max-md:flex-row max-md:gap-1.5 max-md:px-2.5 max-md:py-1.5";

  return (
    <>
      <PageLayout variant="flush" header={header}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Tabs
            value={tab}
            orientation="vertical"
            onValueChange={(value) => changeTab(value as ConnectionsTab)}
            className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col"
          >
            <TabsList
              aria-label="IM 分区"
              className="thin-scroll flex w-[64px] shrink-0 flex-col items-stretch gap-1 overflow-y-auto rounded-none border-0 border-r border-[var(--hairline)] bg-[var(--sidebar)] p-1.5 max-md:w-full max-md:flex-row max-md:items-center max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-r-0 max-md:px-2 max-md:py-1.5"
            >
              <TabsTrigger value="dm" className={railTriggerClass}>
                <span className="relative inline-flex">
                  <MessageCircle size={18} />
                  <RailBadge count={totalUnread} />
                </span>
                <span>私聊</span>
              </TabsTrigger>
              <TabsTrigger value="rooms" className={railTriggerClass}>
                <span className="relative inline-flex">
                  <MessagesSquare size={18} />
                </span>
                <span>群聊</span>
              </TabsTrigger>
              <TabsTrigger value="shared" className={railTriggerClass}>
                <span className="relative inline-flex">
                  <Globe2 size={18} />
                </span>
                <span>共享群聊</span>
              </TabsTrigger>
              <TabsTrigger value="friends" className={railTriggerClass}>
                <span className="relative inline-flex">
                  <Users size={18} />
                  <RailBadge count={incoming.length} />
                </span>
                <span>好友</span>
              </TabsTrigger>
              <TabsTrigger value="invites" className={railTriggerClass}>
                <span className="relative inline-flex">
                  <Mail size={18} />
                  <RailBadge count={inviteCount} />
                </span>
                <span>邀请中心</span>
              </TabsTrigger>
            </TabsList>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {error ? (
                <div className="mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
                  <span className="min-w-0 break-words">{error}</span>
                  <Button variant="ghost" size="xs" onClick={() => setError(null)}>
                    关闭
                  </Button>
                </div>
              ) : null}

              <TabsContent
                value="dm"
                className="flex min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                {gatewayReady ? (
                  <DmTab
                    self={user!}
                    friends={friends}
                    conversations={conversations}
                    selectedPeerId={selectedPeerId}
                    onSelectPeer={selectPeer}
                    eventVersion={dmEventVersion}
                    refreshNonce={refreshNonce}
                    onConversationsChanged={refresh}
                    onConversationRead={markConversationRead}
                    onOpenFriends={() => changeTab("friends")}
                    onOpenAddFriend={openAddFriendFromDm}
                    onViewProfile={(peerId) => {
                      setFriendProfileTarget(peerId);
                      changeTab("friends");
                    }}
                  />
                ) : (
                  gatewayGate
                )}
              </TabsContent>

              <TabsContent
                value="rooms"
                className="flex min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                <LocalRoomsTab
                  onCreate={() => setCreateLocalOpen(true)}
                  selectedRoomId={localRoomId}
                  onSelectRoom={setLocalRoomId}
                />
              </TabsContent>

              <TabsContent
                value="shared"
                className="flex min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                {gatewayReady ? (
                  <SharedRoomsTab
                    onCreate={() => setCreateSharedOpen(true)}
                    selectedRoomId={sharedRoomId}
                    onSelectRoom={setSharedRoomId}
                  />
                ) : (
                  gatewayGate
                )}
              </TabsContent>

              <TabsContent
                value="friends"
                className="flex min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                {gatewayReady ? (
                  <FriendsTab
                    friends={friends}
                    groups={friendGroups}
                    incoming={incoming}
                    outgoing={outgoing}
                    blocks={blocks}
                    onRefresh={refresh}
                    onOpenDm={(friend) => {
                      setTab("dm");
                      selectPeer(friend.user.id);
                    }}
                    focusFriendId={friendProfileTarget}
                    autoOpenAdd={autoOpenAdd}
                    onAutoOpenAddHandled={() => setAutoOpenAdd(false)}
                  />
                ) : (
                  gatewayGate
                )}
              </TabsContent>

              <TabsContent
                value="invites"
                className="flex min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                {gatewayReady ? (
                  <InvitesTab refreshNonce={refreshNonce} onPendingChange={setInviteCount} />
                ) : (
                  gatewayGate
                )}
              </TabsContent>
            </div>
          </Tabs>
        </div>
      </PageLayout>

      <CreateLocalRoomModal
        open={createLocalOpen}
        bots={bots}
        onOpenChange={setCreateLocalOpen}
        onCreated={(roomId) => {
          void queryClient.invalidateQueries({ queryKey: ["local-rooms"] });
          setLocalRoomId(roomId);
          setTab("rooms");
          const nextParams = new URLSearchParams(searchParams);
          nextParams.set("tab", "rooms");
          setSearchParams(nextParams, { replace: true });
        }}
      />
      {metaQuery.data?.gatewayMode !== false ? (
        <CreateSharedRoomModal
          open={createSharedOpen}
          onOpenChange={setCreateSharedOpen}
          onCreated={(roomId) => {
            void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
            setSharedRoomId(roomId);
            setTab("shared");
            const nextParams = new URLSearchParams(searchParams);
            nextParams.set("tab", "shared");
            setSearchParams(nextParams, { replace: true });
          }}
        />
      ) : null}
    </>
  );
}
