import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { LogIn, WifiOff } from "lucide-react";
import type {
  DmConversationView,
  FriendContactView,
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
import { DmTab } from "./DmTab.tsx";
import { FriendsTab } from "./FriendsTab.tsx";
import { InvitesTab } from "./InvitesTab.tsx";
import { classifyGatewayError, errorMessage, type GatewayStatus } from "./utils.ts";

type ConnectionsTab = "friends" | "dm" | "invites";

export function ConnectionsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const dmParam = searchParams.get("dm");
  const [tab, setTab] = useState<ConnectionsTab>(() =>
    tabParam === "invites" ? "invites" : dmParam ? "dm" : "friends",
  );
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(() => dmParam);

  useEffect(() => {
    if (tabParam === "invites") setTab("invites");
    else if (dmParam) setTab("dm");
  }, [tabParam, dmParam]);

  useEffect(() => {
    if (dmParam) {
      setSelectedPeerId(dmParam);
      setTab("dm");
    }
  }, [dmParam]);

  const changeTab = (next: ConnectionsTab): void => {
    setTab(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === "invites") nextParams.set("tab", "invites");
    else nextParams.delete("tab");
    if (next !== "dm") nextParams.delete("dm");
    setSearchParams(nextParams, { replace: true });
  };

  const [status, setStatus] = useState<GatewayStatus>("loading");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [friends, setFriends] = useState<FriendContactView[]>([]);
  const [incoming, setIncoming] = useState<FriendRequestView[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequestView[]>([]);
  const [conversations, setConversations] = useState<DmConversationView[]>([]);
  const [blocks, setBlocks] = useState<User[]>([]);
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

  const refresh = useCallback(async () => {
    if (localModeRef.current) {
      setUser(null);
      setFriends([]);
      setIncoming([]);
      setOutgoing([]);
      setConversations([]);
      setBlocks([]);
      setError(null);
      setStatusMessage(
        "本地聊天仍可正常使用；配置并登录 Gateway 后即可添加好友、私聊与查看共享群聊邀请。",
      );
      setStatus("unconfigured");
      return;
    }
    const requestId = ++requestIdRef.current;
    try {
      const [me, friendData, requestData, conversationData, blockData] = await Promise.all([
        gatewayApi.me(),
        gatewayApi.friends(),
        gatewayApi.requests(),
        gatewayApi.conversations(),
        gatewayApi.blocks(),
      ]);
      if (requestId !== requestIdRef.current) return;
      setUser(me.user ?? null);
      setFriends(Array.isArray(friendData.friends) ? friendData.friends : []);
      setIncoming(Array.isArray(requestData.incoming) ? requestData.incoming : []);
      setOutgoing(Array.isArray(requestData.outgoing) ? requestData.outgoing : []);
      setConversations(
        Array.isArray(conversationData.conversations) ? conversationData.conversations : [],
      );
      setBlocks(Array.isArray(blockData.blocks) ? blockData.blocks : []);
      setError(null);
      setStatusMessage(null);
      setStatus("ready");
    } catch (caught) {
      if (requestId !== requestIdRef.current) return;
      const failure = classifyGatewayError(caught);
      if (failure) {
        setUser(null);
        setFriends([]);
        setIncoming([]);
        setOutgoing([]);
        setConversations([]);
        setBlocks([]);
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
  useGatewayEvent("friend.presence", refreshFriends);

  const onDmEvent = useCallback(() => {
    setDmEventVersion((value) => value + 1);
    void refresh();
  }, [refresh]);
  useGatewayEvent("dm.message", onDmEvent);
  useGatewayEvent("dm.read", onDmEvent);

  const totalUnread = conversations.reduce((sum, item) => sum + (item.unread ?? 0), 0);

  const header = (
    <PageHeader
      title="好友与私聊"
      subtitle={
        status === "ready" && user
          ? `@${user.name} · ${friends.length} 位好友 · ${conversations.length} 个会话`
          : "Gateway 好友、私聊与共享群聊邀请"
      }
      badges={
        status === "ready" ? (
          <Badge tone={connection === "connected" ? "success" : "neutral"}>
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

  let content: ReactNode;
  if (status === "loading") {
    content = <LoadingState label="正在读取 Gateway 账号…" />;
  } else if (status === "unconfigured") {
    content = (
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
    content = (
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
    content = (
      <ErrorState
        title="无法读取 Gateway 数据"
        message={error ?? "请稍后重试"}
        onRetry={() => void refresh()}
      />
    );
  } else {
    content = (
      <Tabs value={tab} onValueChange={(value) => changeTab(value as ConnectionsTab)}>
        <TabsList className="thin-scroll flex w-full max-w-full justify-start overflow-x-auto whitespace-nowrap sm:inline-flex sm:w-auto">
          <TabsTrigger value="friends" className="shrink-0 whitespace-nowrap">
            好友{friends.length > 0 ? ` (${friends.length})` : ""}
          </TabsTrigger>
          <TabsTrigger value="dm" className="shrink-0 whitespace-nowrap">
            私聊{totalUnread > 0 ? ` (${totalUnread})` : ""}
          </TabsTrigger>
          <TabsTrigger value="invites" className="shrink-0 whitespace-nowrap">
            邀请中心
          </TabsTrigger>
        </TabsList>
        {error ? (
          <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            <span className="min-w-0 break-words">{error}</span>
            <Button variant="ghost" size="xs" onClick={() => setError(null)}>
              关闭
            </Button>
          </div>
        ) : null}
        <TabsContent value="friends" className="mt-4">
          <FriendsTab
            friends={friends}
            incoming={incoming}
            outgoing={outgoing}
            blocks={blocks}
            onRefresh={refresh}
            onOpenDm={(friend) => {
              setSelectedPeerId(friend.user.id);
              changeTab("dm");
            }}
          />
        </TabsContent>
        <TabsContent value="dm" className="mt-4">
          <DmTab
            self={user}
            friends={friends}
            conversations={conversations}
            selectedPeerId={selectedPeerId}
            onSelectPeer={setSelectedPeerId}
            eventVersion={dmEventVersion}
            refreshNonce={refreshNonce}
            onConversationsChanged={refresh}
          />
        </TabsContent>
        <TabsContent value="invites" className="mt-4">
          <InvitesTab refreshNonce={refreshNonce} />
        </TabsContent>
      </Tabs>
    );
  }

  return <PageLayout header={header}>{content}</PageLayout>;
}
