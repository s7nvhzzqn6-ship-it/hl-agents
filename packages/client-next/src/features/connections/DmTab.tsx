import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { MessageCircle } from "lucide-react";
import type { DmConversationView, DmMessageView, FriendContactView, User } from "@hl/contracts";
import { gatewayApi } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
} from "../../ui/kit/index.ts";
import {
  dayLabel,
  errorMessage,
  formatClock,
  sameCalendarDay,
} from "./utils.ts";

function conversationPeer(conversation: DmConversationView, selfId: string): User | undefined {
  return (
    conversation.participants.find((participant) => participant.id !== selfId) ??
    conversation.participants[0]
  );
}

export function DmTab({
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
        <div className="thin-scroll flex gap-2 overflow-x-auto p-2 sm:min-h-0 sm:flex-1 sm:flex-col sm:overflow-y-auto sm:overflow-x-visible">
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

