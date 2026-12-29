import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, LogIn, MessageCircle, UserPlus, WifiOff, X } from "lucide-react";
import type {
  DmConversationView,
  DmMessageView,
  FriendContactView,
  FriendRequestView,
  SharedRoomInviteView,
  User,
} from "@hl/contracts";
import { gatewayApi, useGatewayConnection, useGatewayEvent } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  classifyGatewayError,
  dayLabel,
  errorMessage,
  expiryLabel,
  formatClock,
  roleLabel,
  sameCalendarDay,
  type GatewayStatus,
} from "./utils.ts";

type ConnectionsTab = "friends" | "dm" | "invites";

function conversationPeer(conversation: DmConversationView, selfId: string): User | undefined {
  return (
    conversation.participants.find((participant) => participant.id !== selfId) ??
    conversation.participants[0]
  );
}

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

  const refresh = useCallback(async () => {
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
    void refresh();
  }, [refresh]);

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
        <TabsList className="flex w-full justify-start overflow-x-auto sm:inline-flex sm:w-auto">
          <TabsTrigger value="friends">
            好友{friends.length > 0 ? ` (${friends.length})` : ""}
          </TabsTrigger>
          <TabsTrigger value="dm">
            私聊{totalUnread > 0 ? ` (${totalUnread})` : ""}
          </TabsTrigger>
          <TabsTrigger value="invites">邀请中心</TabsTrigger>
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

function FriendsTab({
  friends,
  incoming,
  outgoing,
  blocks,
  onRefresh,
  onOpenDm,
}: {
  friends: FriendContactView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  blocks: User[];
  onRefresh: () => Promise<void>;
  onOpenDm: (friend: FriendContactView) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [addHandle, setAddHandle] = useState("");
  const [addMessage, setAddMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<FriendContactView | null>(null);

  const run = async (
    key: string,
    action: () => Promise<void>,
    success?: string,
  ): Promise<void> => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      if (success) toast.success(success);
      await onRefresh();
    } catch (caught) {
      if (classifyGatewayError(caught)) await onRefresh();
      else toast.error(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const submitAdd = (event: FormEvent): void => {
    event.preventDefault();
    const handle = addHandle.trim();
    if (!handle || busy) return;
    void run("add", async () => {
      const result = await gatewayApi.sendFriendRequest({
        handle,
        ...(addMessage.trim() ? { message: addMessage.trim() } : {}),
      });
      setAddHandle("");
      setAddMessage("");
      if (result.autoAccepted) {
        toast.success(
          `已添加 ${result.autoAccepted.remark || result.autoAccepted.user.name} 为好友`,
        );
      } else {
        toast.success("好友请求已发送");
      }
    });
  };

  const confirmBlock = async (): Promise<void> => {
    if (!blockTarget || busy) return;
    const target = blockTarget;
    setBusy(`block:${target.user.id}`);
    try {
      await gatewayApi.blockUser(target.user.id);
      toast.success(`已拉黑 ${target.user.name}`);
      setBlockTarget(null);
      await onRefresh();
    } catch (caught) {
      if (classifyGatewayError(caught)) await onRefresh();
      else toast.error(errorMessage(caught));
      setBlockTarget(null);
    } finally {
      setBusy(null);
    }
  };

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return friends.filter((friend) => {
      if (onlineOnly && !friend.online) return false;
      if (!keyword) return true;
      return (friend.remark ?? friend.user.name).toLowerCase().includes(keyword);
    });
  }, [friends, onlineOnly, query]);
  const onlineCount = friends.reduce((count, friend) => count + (friend.online ? 1 : 0), 0);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>添加好友</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              通过对方精确的 Gateway 用户名发送好友请求。
            </p>
          </div>
          <UserPlus size={16} className="text-[var(--text-3)]" />
        </CardHeader>
        <CardContent>
          <form onSubmit={submitAdd} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="block">
              <FieldLabel htmlFor="add-friend-handle">用户名 / handle</FieldLabel>
              <Input
                id="add-friend-handle"
                value={addHandle}
                onChange={(event) => setAddHandle(event.target.value)}
                placeholder="例如 bob"
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
            <label className="block">
              <FieldLabel htmlFor="add-friend-message">验证消息（可选）</FieldLabel>
              <Input
                id="add-friend-message"
                value={addMessage}
                onChange={(event) => setAddMessage(event.target.value)}
                placeholder="我是…"
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              loading={busy === "add"}
              disabled={busy !== null || !addHandle.trim()}
            >
              发送请求
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>收到的好友请求</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                接受后双方成为好友，可开始私聊
              </p>
            </div>
            <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            {incoming.length === 0 ? (
              <div className="px-4 py-5 text-center text-[12px] text-[var(--text-3)]">
                暂无收到的好友请求
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {incoming.map((request) => (
                  <div key={request.id} className="flex flex-wrap items-center gap-2.5 px-4 py-3">
                    <Avatar name={request.from.name} seed={request.from.id} size={32} />
                    <div className="min-w-[120px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-medium text-[var(--text-1)]">
                          {request.from.name}
                        </span>
                        <span className="text-[11px] text-[var(--text-3)]">
                          {roleLabel(request.from.role)}
                        </span>
                      </div>
                      {request.message ? (
                        <div className="mt-1 rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] leading-4 text-[var(--text-2)]">
                          {request.message}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="primary"
                        size="xs"
                        loading={busy === `accept:${request.id}`}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `accept:${request.id}`,
                            async () => {
                              await gatewayApi.acceptFriendRequest(request.id);
                            },
                            "已接受好友请求",
                          )
                        }
                      >
                        接受
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={busy === `reject:${request.id}`}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `reject:${request.id}`,
                            async () => {
                              await gatewayApi.rejectFriendRequest(request.id);
                            },
                            "已拒绝好友请求",
                          )
                        }
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>已发送的请求</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">等待对方处理的请求</p>
            </div>
            <Badge tone={outgoing.length > 0 ? "brand" : "neutral"}>{outgoing.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            {outgoing.length === 0 ? (
              <div className="px-4 py-5 text-center text-[12px] text-[var(--text-3)]">
                暂无待处理的请求
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {outgoing.map((request) => (
                  <div key={request.id} className="flex items-center gap-2.5 px-4 py-3">
                    <Avatar name={request.to.name} seed={request.to.id} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-[var(--text-1)]">
                        {request.to.name}
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-3)]">
                        {roleLabel(request.to.role)} · 等待对方验证
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="xs"
                      loading={busy === `cancel:${request.id}`}
                      disabled={busy !== null}
                      onClick={() =>
                        void run(
                          `cancel:${request.id}`,
                          async () => {
                            await gatewayApi.cancelFriendRequest(request.id);
                          },
                          "已撤回好友请求",
                        )
                      }
                    >
                      撤回
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>好友</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              {friends.length} 位好友 · {onlineCount} 位在线
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索好友…"
              aria-label="搜索好友"
              className="h-8 w-36 sm:w-44"
            />
            <Button
              variant={onlineOnly ? "primary" : "secondary"}
              size="xs"
              onClick={() => setOnlineOnly((value) => !value)}
            >
              仅看在线{onlineCount > 0 ? ` · ${onlineCount}` : ""}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {filtered.length === 0 ? (
            <div className="p-4">
              <EmptyState
                icon={<MessageCircle size={18} />}
                title={
                  friends.length === 0
                    ? "还没有好友"
                    : onlineOnly
                      ? "当前没有在线好友"
                      : "没有匹配的好友"
                }
                description={
                  friends.length === 0
                    ? "在上方输入对方的 Gateway 用户名发送好友请求。"
                    : "调整搜索或筛选条件后再试。"
                }
              />
            </div>
          ) : (
            <div className="divide-y divide-[var(--hairline)]">
              {filtered.map((friend) => {
                const name = friend.remark || friend.user.name;
                return (
                  <div key={friend.user.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="relative shrink-0">
                      <Avatar name={name} seed={friend.user.id} size={38} />
                      <span
                        className={
                          "absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[var(--surface-1)] " +
                          (friend.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]")
                        }
                        title={friend.online ? "在线" : "离线"}
                      />
                    </div>
                    <div className="min-w-[140px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {name}
                        </span>
                        <Badge tone={friend.online ? "success" : "neutral"}>
                          {friend.online ? "在线" : "离线"}
                        </Badge>
                        <span className="text-[11px] text-[var(--text-3)]">
                          {roleLabel(friend.user.role)}
                        </span>
                      </div>
                      {friend.remark ? (
                        <div className="truncate text-[11.5px] text-[var(--text-3)]">
                          昵称：{friend.user.name}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button variant="primary" size="xs" onClick={() => onOpenDm(friend)}>
                        私聊
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => setBlockTarget(friend)}
                      >
                        拉黑
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {blocks.length > 0 ? (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>黑名单</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                被拉黑的用户无法向你发送好友请求或私聊
              </p>
            </div>
            <Badge tone="neutral">{blocks.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-[var(--hairline)]">
              {blocks.map((blocked) => (
                <div key={blocked.id} className="flex items-center gap-3 px-4 py-3">
                  <Avatar name={blocked.name} seed={blocked.id} size={30} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-[var(--text-1)]">{blocked.name}</div>
                    <div className="text-[11px] text-[var(--text-3)]">
                      {roleLabel(blocked.role)}
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    loading={busy === `unblock:${blocked.id}`}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(
                        `unblock:${blocked.id}`,
                        async () => {
                          await gatewayApi.unblockUser(blocked.id);
                        },
                        "已解除拉黑",
                      )
                    }
                  >
                    解除拉黑
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      <ConfirmDialog
        open={blockTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setBlockTarget(null);
        }}
        title={`拉黑 ${blockTarget ? blockTarget.remark || blockTarget.user.name : ""}？`}
        description="拉黑后对方无法向你发送好友请求或私聊，你可以随时在黑名单中解除。"
        confirmLabel="拉黑"
        destructive
        busy={blockTarget ? busy === `block:${blockTarget.user.id}` : false}
        onConfirm={confirmBlock}
      />
    </div>
  );
}

function DmTab({
  self,
  friends,
  conversations,
  selectedPeerId,
  onSelectPeer,
  eventVersion,
  refreshNonce,
  onConversationsChanged,
}: {
  self: User;
  friends: FriendContactView[];
  conversations: DmConversationView[];
  selectedPeerId: string | null;
  onSelectPeer: (peerId: string) => void;
  eventVersion: number;
  refreshNonce: number;
  onConversationsChanged: () => Promise<void>;
}) {
  const [activeConversation, setActiveConversation] = useState<DmConversationView | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [openNonce, setOpenNonce] = useState(0);
  const [messages, setMessages] = useState<DmMessageView[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [messagesNonce, setMessagesNonce] = useState(0);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const friendById = useMemo(
    () => new Map(friends.map((friend) => [friend.user.id, friend])),
    [friends],
  );
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const markedRef = useRef<Set<string>>(new Set());
  const activeId = activeConversation?.id ?? null;

  const activePeer = activeConversation
    ? conversationPeer(activeConversation, self.id)
    : selectedPeerId
      ? friendById.get(selectedPeerId)?.user
      : undefined;
  const activeFriend = activePeer ? friendById.get(activePeer.id) : undefined;
  const peerName = activeFriend?.remark || activePeer?.name || "私聊";

  useEffect(() => {
    let cancelled = false;
    setOpenError(null);
    if (!selectedPeerId) {
      setActiveConversation(null);
      setOpening(false);
      return;
    }
    const existing = conversationsRef.current.find((conversation) =>
      conversation.participants.some((participant) => participant.id === selectedPeerId),
    );
    if (existing) {
      setActiveConversation(existing);
      setOpening(false);
      return;
    }
    setActiveConversation(null);
    setOpening(true);
    void gatewayApi
      .openConversation(selectedPeerId)
      .then(async ({ conversation }) => {
        if (cancelled) return;
        setActiveConversation(conversation);
        setOpening(false);
        await onConversationsChanged();
      })
      .catch((caught) => {
        if (cancelled) return;
        setOpenError(errorMessage(caught, "无法打开私聊"));
        setOpening(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPeerId, openNonce, onConversationsChanged]);

  useEffect(() => {
    if (!activeConversation) return;
    const latest = conversations.find((conversation) => conversation.id === activeConversation.id);
    if (latest && latest !== activeConversation) setActiveConversation(latest);
  }, [conversations, activeConversation]);

  useEffect(() => {
    setMessages([]);
    setMessagesError(null);
    setSendError(null);
  }, [activeId]);

  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      setMessagesError(null);
      setMessagesLoading(false);
      return;
    }
    let cancelled = false;
    setMessagesLoading(true);
    setMessagesError(null);
    void gatewayApi
      .messages(activeId, 100)
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data.messages) ? data.messages : [];
        setMessages(list);
        setMessagesLoading(false);
        const latestConversation = conversationsRef.current.find(
          (conversation) => conversation.id === activeId,
        );
        const last = list[list.length - 1];
        if (latestConversation && latestConversation.unread > 0 && last) {
          const markKey = `${activeId}:${last.id}`;
          if (!markedRef.current.has(markKey)) {
            markedRef.current.add(markKey);
            void gatewayApi
              .markRead(activeId, last.id)
              .then(() => onConversationsChanged())
              .catch(() => undefined);
          }
        }
      })
      .catch((caught) => {
        if (cancelled) return;
        setMessagesError(errorMessage(caught, "读取消息失败"));
        setMessagesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, eventVersion, refreshNonce, messagesNonce, onConversationsChanged]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length, activeId]);

  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !activeConversation || sending) return;
    setSending(true);
    setSendError(null);
    try {
      const clientMessageId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const result = await gatewayApi.sendMessage(
        activeConversation.id,
        content,
        clientMessageId,
      );
      setDraft("");
      setActiveConversation(result.conversation);
      setMessages((current) =>
        current.some((message) => message.id === result.message.id)
          ? current
          : [...current, result.message],
      );
      void onConversationsChanged();
    } catch (caught) {
      setSendError(errorMessage(caught, "消息发送失败"));
    } finally {
      setSending(false);
    }
  };

  const sortedConversations = useMemo(
    () => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt),
    [conversations],
  );

  return (
    <div className="grid gap-3 sm:grid-cols-[220px_minmax(0,1fr)]">
      <Card className="flex min-w-0 flex-col overflow-hidden">
        <CardHeader className="px-3 py-2.5">
          <CardTitle className="text-[12.5px]">会话</CardTitle>
          <Badge tone="neutral">{sortedConversations.length}</Badge>
        </CardHeader>
        <div className="flex gap-2 overflow-x-auto p-2 sm:flex-1 sm:flex-col sm:overflow-y-auto sm:overflow-x-visible">
          {sortedConversations.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11.5px] leading-4 text-[var(--text-3)] sm:text-left">
              暂无会话，从好友列表选择一位好友开始私聊。
            </div>
          ) : (
            sortedConversations.map((conversation) => {
              const peer = conversationPeer(conversation, self.id);
              if (!peer) return null;
              const friend = friendById.get(peer.id);
              const name = friend?.remark || peer.name;
              const active =
                activeConversation?.id === conversation.id || selectedPeerId === peer.id;
              return (
                <button
                  key={conversation.id}
                  type="button"
                  onClick={() => onSelectPeer(peer.id)}
                  className={
                    "flex min-w-[170px] shrink-0 items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition sm:min-w-0 sm:w-full " +
                    (active
                      ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                      : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                  }
                >
                  <div className="relative shrink-0">
                    <Avatar name={name} seed={peer.id} size={30} />
                    <span
                      className={
                        "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-1)] " +
                        (friend?.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]")
                      }
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                        {name}
                      </span>
                      {conversation.unread > 0 ? (
                        <Badge tone="brand">
                          {conversation.unread > 99 ? "99+" : conversation.unread}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-3)]">
                      {conversation.lastMessage ? conversation.lastMessage.content : "还没有消息"}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </Card>

      <section className="flex h-[min(70dvh,640px)] min-h-[420px] min-w-0 flex-col overflow-hidden rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] shadow-[var(--shadow-1)]">
        <header className="flex shrink-0 items-center gap-2.5 border-b border-[var(--hairline)] px-3 py-2.5 sm:px-4">
          {activePeer ? (
            <>
              <Avatar name={peerName} seed={activePeer.id} size={32} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                  {peerName}
                </div>
                <div className="text-[11px] text-[var(--text-3)]">
                  {activeFriend
                    ? activeFriend.online
                      ? "在线 · 纯文字私聊"
                      : "离线 · 消息会在其上线后送达"
                    : "纯文字私聊 · 消息实时同步"}
                </div>
              </div>
              {activeFriend ? (
                <Badge tone={activeFriend.online ? "success" : "neutral"}>
                  {activeFriend.online ? "在线" : "离线"}
                </Badge>
              ) : null}
            </>
          ) : (
            <div className="text-[12.5px] font-medium text-[var(--text-2)]">私聊</div>
          )}
        </header>

        {!selectedPeerId && !activeConversation ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <EmptyState
              icon={<MessageCircle size={20} />}
              title="选择一个会话"
              description="从左侧选择一个已有会话，或在「好友」页选择好友开始私聊。"
            />
          </div>
        ) : opening ? (
          <LoadingState label="正在打开私聊…" className="flex-1" />
        ) : openError ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <ErrorState
              title="无法打开私聊"
              message={openError}
              onRetry={() => setOpenNonce((value) => value + 1)}
            />
          </div>
        ) : !activeConversation ? (
          <LoadingState label="准备私聊…" className="flex-1" />
        ) : (
          <>
            <div
              ref={scrollRef}
              className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4"
            >
              {messagesLoading && messages.length === 0 ? (
                <LoadingState label="正在读取消息…" />
              ) : messagesError ? (
                <ErrorState
                  title="读取消息失败"
                  message={messagesError}
                  onRetry={() => setMessagesNonce((value) => value + 1)}
                />
              ) : messages.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-10 text-center">
                  <div className="text-[13px] font-medium text-[var(--text-1)]">
                    还没有和 {peerName} 的消息
                  </div>
                  <p className="max-w-xs text-[12px] leading-5 text-[var(--text-3)]">
                    发一条消息打个招呼吧。
                  </p>
                </div>
              ) : (
                <div className="flex flex-col">
                  {messages.map((message, index) => {
                    const mine =
                      message.senderType === "user"
                        ? message.senderUserId === self.id
                        : message.onBehalfOfUserId === self.id;
                    const previous = messages[index - 1];
                    const sameSender = (a: DmMessageView, b: DmMessageView): boolean =>
                      a.senderType === b.senderType &&
                      (a.senderType === "user"
                        ? a.senderUserId === b.senderUserId
                        : a.senderBotId === b.senderBotId &&
                          a.onBehalfOfUserId === b.onBehalfOfUserId);
                    const newCluster =
                      !previous ||
                      !sameSender(previous, message) ||
                      message.createdAt - previous.createdAt > 5 * 60_000;
                    const showDay =
                      !previous || !sameCalendarDay(previous.createdAt, message.createdAt);
                    return (
                      <Fragment key={message.id}>
                        {showDay ? (
                          <div className="my-3 flex items-center gap-3 first:mt-0">
                            <span className="h-px flex-1 bg-[var(--hairline)]" />
                            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-3)]">
                              {dayLabel(message.createdAt)}
                            </span>
                            <span className="h-px flex-1 bg-[var(--hairline)]" />
                          </div>
                        ) : null}
                        <div
                          className={
                            "flex items-start gap-2 " +
                            (mine ? "justify-end" : "justify-start") +
                            (newCluster ? " mt-3" : " mt-1")
                          }
                        >
                          {!mine && newCluster ? (
                            <Avatar
                              name={peerName}
                              seed={activePeer?.id ?? peerName}
                              size={26}
                            />
                          ) : null}
                          {!mine && !newCluster ? <span className="h-7 w-7 shrink-0" /> : null}
                          <div
                            className={
                              "flex max-w-[82%] flex-col sm:max-w-[68%] " +
                              (mine ? "items-end" : "items-start")
                            }
                          >
                            <div
                              className={
                                "whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-5 " +
                                (mine
                                  ? "rounded-2xl rounded-br-md bg-[var(--accent)] text-[var(--accent-text)]"
                                  : "rounded-2xl rounded-bl-md border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-1)]")
                              }
                            >
                              {message.senderType === "bot" ? (
                                <div
                                  className={
                                    "mb-1 text-[10.5px] font-semibold " +
                                    (mine ? "opacity-75" : "text-[var(--text-3)]")
                                  }
                                >
                                  {mine ? "我的 AI 助手" : `${peerName} 的 AI 助手`}
                                </div>
                              ) : null}
                              {message.content}
                            </div>
                            <div className="mt-0.5 px-1 text-[10.5px] text-[var(--text-3)]">
                              {formatClock(message.createdAt)}
                            </div>
                          </div>
                        </div>
                      </Fragment>
                    );
                  })}
                </div>
              )}
            </div>
            <form
              onSubmit={(event) => void send(event)}
              className="shrink-0 border-t border-[var(--hairline)] bg-[var(--surface-1)] p-2.5 sm:p-3"
            >
              {sendError ? (
                <div className="mb-2 rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-1.5 text-[11.5px] text-[var(--danger)]">
                  {sendError}
                </div>
              ) : null}
              <div className="flex items-center gap-2">
                <Input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={`给 ${peerName} 发消息…`}
                  aria-label="私聊消息内容"
                  className="h-10 flex-1 rounded-xl"
                  disabled={sending}
                  autoComplete="off"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={sending}
                  disabled={!draft.trim() || sending}
                >
                  发送
                </Button>
              </div>
            </form>
          </>
        )}
      </section>
    </div>
  );
}

function InvitesTab({ refreshNonce }: { refreshNonce: number }) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<GatewayStatus>("loading");
  const [incoming, setIncoming] = useState<SharedRoomInviteView[]>([]);
  const [outgoing, setOutgoing] = useState<SharedRoomInviteView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await gatewayApi.sharedRoomInvites();
      setIncoming(Array.isArray(result.incoming) ? result.incoming : []);
      setOutgoing(Array.isArray(result.outgoing) ? result.outgoing : []);
      setStatus("ready");
      setError(null);
      setStatusMessage(null);
    } catch (caught) {
      const failure = classifyGatewayError(caught);
      if (failure) {
        setIncoming([]);
        setOutgoing([]);
        setStatus(failure.kind);
        setStatusMessage(failure.message);
        setError(null);
        return;
      }
      setError(errorMessage(caught, "无法读取共享群聊邀请"));
      setStatus((current) => (current === "ready" ? current : "error"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshNonce]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void load();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useGatewayEvent("room.invite", () => {
    void load();
  });
  useGatewayEvent("room.changed", () => {
    void load();
  });

  const accept = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`accept:${invite.id}`);
    try {
      const result = await gatewayApi.acceptSharedRoomInvite(invite.id);
      toast.success(
        invite.kind === "bot_request"
          ? "已接受请求，请邀请你的 Bot 入群"
          : invite.kind === "owner_transfer"
            ? "已接受群主转交"
            : "已加入共享群聊",
      );
      const roomId = result.room?.id ?? invite.roomId;
      navigate(`/rooms/shared/${encodeURIComponent(roomId)}`);
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "接受邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const decline = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`decline:${invite.id}`);
    try {
      await gatewayApi.declineSharedRoomInvite(invite.id);
      toast.success("已拒绝邀请");
      await load();
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "拒绝邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const revoke = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`revoke:${invite.id}`);
    try {
      await gatewayApi.revokeSharedRoomInvite(invite.id);
      toast.success("已撤回邀请");
      await load();
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "撤回邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  if (status === "loading") {
    return <LoadingState label="正在读取群聊邀请…" />;
  }
  if (status === "unconfigured" || status === "signed-out") {
    return (
      <EmptyState
        icon={status === "unconfigured" ? <WifiOff size={20} /> : <LogIn size={20} />}
        title={status === "unconfigured" ? "尚未连接 Gateway" : "需要登录 Gateway 账号"}
        description={
          status === "unconfigured"
            ? statusMessage ?? "配置并登录 Gateway 后即可接收共享群聊邀请。"
            : "登录 Gateway 账号后即可查看和接受共享群聊邀请。"
        }
      />
    );
  }
  if (status === "error") {
    return (
      <ErrorState
        title="读取邀请失败"
        message={error ?? "请稍后重试"}
        onRetry={() => void load()}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-[12px] leading-5 text-[var(--text-2)]">
        只有好友可以邀请你加入共享群聊。接受邀请后你只会看到加入之后的新消息；每个 Bot
        只能由主人在自己的主电脑上邀请入群。
      </div>
      {error ? (
        <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <div>
            <CardTitle>收到的邀请</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              接受后即可进入对应共享群聊
            </p>
          </div>
          <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
        </CardHeader>
        <CardContent className="space-y-2">
          {incoming.length === 0 ? (
            <EmptyState
              icon={<Check size={18} />}
              title="暂无新的群聊邀请"
              description="收到新的共享群聊邀请时会显示在这里。"
            />
          ) : (
            incoming.map((invite) => {
              const kindLabel =
                invite.kind === "bot_request"
                  ? "Bot 请求"
                  : invite.kind === "owner_transfer"
                    ? "群主转交"
                    : "群聊邀请";
              const description =
                invite.kind === "bot_request"
                  ? `${invite.inviterName} 请你邀请自己的 Bot 加入群聊`
                  : invite.kind === "owner_transfer"
                    ? `${invite.inviterName} 想把「${invite.roomName}」的群主转交给你`
                    : `${invite.inviterName} 邀请你加入群聊${invite.askBot ? "，并希望你能带一个 Bot" : ""}`;
              const acceptLabel =
                invite.kind === "bot_request"
                  ? "去邀请我的 Bot"
                  : invite.kind === "owner_transfer"
                    ? "接受转交"
                    : "接受邀请";
              return (
                <div
                  key={invite.id}
                  className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3"
                >
                  <div className="flex items-start gap-2.5">
                    <Avatar
                      name={invite.roomName || "群"}
                      seed={invite.roomId}
                      size={36}
                      square
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {invite.roomName}
                        </span>
                        <Badge
                          tone={
                            invite.kind === "owner_transfer"
                              ? "warning"
                              : invite.kind === "bot_request"
                                ? "info"
                                : "neutral"
                          }
                        >
                          {kindLabel}
                        </Badge>
                      </div>
                      <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-2)]">
                        {description}
                      </div>
                      {invite.note ? (
                        <div className="mt-1 rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] text-[var(--text-2)]">
                          “{invite.note}”
                        </div>
                      ) : null}
                      <div className="mt-1 text-[10.5px] text-[var(--text-3)]">
                        {expiryLabel(invite.expiresAt)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="xs"
                      loading={busyKey === `decline:${invite.id}`}
                      disabled={busyKey !== null}
                      onClick={() => void decline(invite)}
                    >
                      拒绝
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      loading={busyKey === `accept:${invite.id}`}
                      disabled={busyKey !== null}
                      onClick={() => void accept(invite)}
                    >
                      {acceptLabel}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>我发出的待处理邀请</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              等待对方处理的共享群聊邀请
            </p>
          </div>
          <Badge tone="neutral">{outgoing.length}</Badge>
        </CardHeader>
        <CardContent className="space-y-2">
          {outgoing.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-4 text-center text-[12px] text-[var(--text-3)]">
              没有待处理的邀请
            </div>
          ) : (
            outgoing.map((invite) => (
              <div
                key={invite.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] text-[var(--text-1)]">
                    {invite.kind === "bot_request"
                      ? `请 ${invite.targetName ?? "成员"} 邀请 TA 的 Bot · 「${invite.roomName}」`
                      : invite.kind === "owner_transfer"
                        ? `转交「${invite.roomName}」群主给 ${invite.targetName ?? "成员"}`
                        : `邀请 ${invite.targetName ?? "好友"} 加入「${invite.roomName}」`}
                  </div>
                  <div className="text-[10.5px] text-[var(--text-3)]">
                    {invite.askBot ? "附带请带 Bot · " : ""}
                    {expiryLabel(invite.expiresAt)}
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="xs"
                  loading={busyKey === `revoke:${invite.id}`}
                  disabled={busyKey !== null}
                  onClick={() => void revoke(invite)}
                  icon={<X size={11} />}
                >
                  撤回
                </Button>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
