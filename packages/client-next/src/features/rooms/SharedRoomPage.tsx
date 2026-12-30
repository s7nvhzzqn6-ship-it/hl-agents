import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  SharedRoomApprovalView,
  SharedRoomPostView,
  SharedRoomTimelineView,
  SharedRoomTurnView,
  SharedRoomView,
} from "@hl/contracts";
import { Bot, ChevronDown, Lock, LogOut, RotateCcw, Send, Settings, Square, Users } from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import { gatewayApi, useGatewayEvent } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Textarea,
} from "../../ui/kit/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { ConfirmDialog, Popover, PopoverContent, PopoverTrigger, toast } from "../../ui/overlays/index.ts";
import { MarkdownBody } from "../../ui/patterns/index.ts";
import {
  SharedMembersPanel,
  SharedMyBotsModal,
  SharedRoomSettingsModal,
} from "./SharedRoomDialogs.tsx";
import {
  filterMentionCandidates,
  findMentionTrigger,
  hasAllMention,
  hasMentionToken,
  insertMention,
  type MentionCandidate,
  type MentionTrigger,
} from "./mentions.ts";
import { errorMessage, hhmm, newId } from "./util.ts";

function itemSeq(item: SharedRoomTimelineView["items"][number]): number {
  return item.kind === "post" ? item.post.seq : item.notice.seq;
}

function itemKey(item: SharedRoomTimelineView["items"][number]): string {
  return item.kind === "post" ? `p:${item.post.id}` : `n:${item.notice.id}`;
}

function collectTurns(view: SharedRoomTimelineView | null): SharedRoomTurnView[] {
  if (!view) return [];
  const turns: SharedRoomTurnView[] = [];
  for (const item of view.items) {
    if (item.kind === "post") turns.push(...item.post.turns);
  }
  return turns;
}

function sharedMentionCandidates(room: SharedRoomView | null): MentionCandidate[] {
  if (!room) return [];
  const candidates: MentionCandidate[] = [];
  for (const member of room.members) {
    if (member.kind === "user") {
      if (member.isMe) continue;
      candidates.push({
        key: `user:${member.id}`,
        kind: "user",
        label: member.nickname,
        insert: member.nickname,
        detail: member.role === "owner" ? "群主" : "成员",
        online: member.online,
      });
      continue;
    }
    const mode = member.respondTo === "mention_only" ? "仅被 @ 时回答" : "按群规则回答";
    candidates.push({
      key: `bot:${member.id}`,
      kind: "bot",
      label: member.nickname,
      insert: member.nickname,
      detail: `${member.ownerName} 的 Bot · ${mode}${member.isMine ? " · 我的 Bot" : ""}`,
      online: member.online,
    });
  }
  candidates.push({
    key: "all",
    kind: "all",
    label: "所有人",
    insert: "所有人",
    detail: "提醒所有成员，不唤醒 Bot",
    online: true,
  });
  return candidates;
}

function sharedRoomReplyHint(text: string, room: SharedRoomView | null): string {
  if (!room) return "";
  const bots = room.members.filter((member) => member.kind === "bot");
  const mentioned = bots.filter((bot) => hasMentionToken(text, bot.nickname));
  if (mentioned.length > 0) {
    const offline = mentioned.filter((bot) => !bot.online).length;
    return `将询问 ${mentioned.map((bot) => `@${bot.nickname}`).join("、")}${offline > 0 ? `（${offline} 个离线，将跳过）` : ""}`;
  }
  if (hasAllMention(text)) return "将提醒所有成员，不唤醒 Bot";
  const mode = room.replyMode;
  if (mode.kind === "bot") {
    const defaultBotId = mode.botMemberId;
    const target = bots.find((bot) => bot.id === defaultBotId && bot.respondTo === "room_rules");
    return target ? `默认由 @${target.nickname} 回答` : "当前默认 Bot 不可用，请 @ 其他 Bot";
  }
  if (mode.kind === "all") {
    const count = bots.filter((bot) => bot.respondTo === "room_rules").length;
    return count > 0 ? `群内按规则回答的 Bot 将回应（${count} 个）` : "当前没有按群规则回答的 Bot，请 @ 指定 Bot";
  }
  return text.trim() ? "当前仅 @ Bot 时回答 · 输入 @ 选择 Bot" : "仅 @ Bot 时回答 · 输入 @ 选择成员或 Bot";
}

export function SharedRoomPage() {
  const { roomId = "" } = useParams();
  const navigate = useNavigate();
  const [view, setView] = useState<SharedRoomTimelineView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [text, setText] = useState("");
  const [mention, setMention] = useState<MentionTrigger | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [deltas, setDeltas] = useState<Record<string, string>>({});
  const [membersOpen, setMembersOpen] = useState(false);
  const [myBotsOpen, setMyBotsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedRef = useRef(true);
  const viewRef = useRef<SharedRoomTimelineView | null>(null);
  viewRef.current = view;
  const lastReadRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const leaveToChats = useCallback(
    (message?: string, replace = true) => {
      if (message) toast.info(message);
      void navigate("/chats", { replace });
    },
    [navigate],
  );

  const mergeLatest = useCallback((next: SharedRoomTimelineView) => {
    setView((current) => {
      if (!current) return next;
      const oldestNew = next.items.length > 0 ? Math.min(...next.items.map(itemSeq)) : Infinity;
      const older = current.items.filter((item) => itemSeq(item) < oldestNew);
      if (older.length === 0) return next;
      return {
        ...next,
        items: [...older, ...next.items],
        hasMore: current.hasMore,
      };
    });
  }, []);

  const fetchTimeline = useCallback(
    async (options: { initial?: boolean } = {}) => {
      try {
        const next = await gatewayApi.sharedRoomTimeline(roomId, undefined, 60);
        setError(null);
        if (options.initial) setView(next);
        else mergeLatest(next);
      } catch (caught) {
        const status = (caught as { status?: number } | null)?.status;
        if (status === 404 || status === 403) {
          setLoading(false);
          leaveToChats("你已不在该群聊中");
          return;
        }
        if (options.initial) setError(errorMessage(caught));
        else if (viewRef.current) setError(errorMessage(caught));
      } finally {
        if (options.initial) setLoading(false);
      }
    },
    [leaveToChats, mergeLatest, roomId],
  );

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchTimeline({ initial: false });
    }, 80);
  }, [fetchTimeline]);

  useEffect(() => {
    viewRef.current = null;
    setView(null);
    setLoading(true);
    setError(null);
    setText("");
    setMention(null);
    setMentionIndex(0);
    setComposerError(null);
    setDeltas({});
    lastReadRef.current = 0;
    pinnedRef.current = true;
    setMembersOpen(false);
    setMyBotsOpen(false);
    setSettingsOpen(false);
    setLeaveOpen(false);
    void fetchTimeline({ initial: true });
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [fetchTimeline]);

  useGatewayEvent("room.timeline", (event) => {
    if (event.roomId === roomId) scheduleRefresh();
  });

  useGatewayEvent("room.turn.delta", (event) => {
    if (event.roomId !== roomId || !event.delta) return;
    setDeltas((current) => ({ ...current, [event.turnId]: (current[event.turnId] ?? "") + event.delta }));
  });

  useGatewayEvent("room.turn", (event) => {
    if (event.roomId !== roomId) return;
    const status = event.turn?.status;
    if (status === "done" || status === "failed" || status === "stopped" || status === "interrupted" || status === "skipped") {
      setDeltas((current) => {
        if (!(event.turn.id in current)) return current;
        const next = { ...current };
        delete next[event.turn.id];
        return next;
      });
    }
    scheduleRefresh();
  });

  useGatewayEvent("room.approval", (event) => {
    if (event.roomId === roomId) scheduleRefresh();
  });

  useGatewayEvent("room.changed", (event) => {
    if (event.roomId !== roomId) return;
    if (event.removed) {
      leaveToChats("群聊已解散或你已被移出");
      return;
    }
    scheduleRefresh();
  });

  useGatewayEvent("gateway.resync", () => {
    scheduleRefresh();
  });

  const applyViewScroll = useCallback(() => {
    if (!view) return;
    if (!pinnedRef.current) return;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    const through = view.lastSeq;
    if (through > lastReadRef.current) {
      lastReadRef.current = through;
      void gatewayApi.markSharedRoomRead(roomId, through).catch(() => undefined);
    }
  }, [roomId, view]);

  useEffect(() => {
    applyViewScroll();
  }, [applyViewScroll]);

  const hasPendingApproval = (view?.approvalsForMe?.length ?? 0) > 0 || Boolean(view?.pendingApprovalForMe);
  const hasActiveWork = useMemo(
    () =>
      collectTurns(view).some(
        (turn) => turn.status === "running" || turn.status === "queued" || turn.status === "waiting_approval",
      ),
    [view],
  );

  useEffect(() => {
    if (!hasActiveWork && !hasPendingApproval) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, hasPendingApproval]);

  const loadEarlier = async (): Promise<void> => {
    if (!view?.hasMore || view.oldestSeq === undefined || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const el = scrollRef.current;
      const previousHeight = el?.scrollHeight ?? 0;
      const previousTop = el?.scrollTop ?? 0;
      const older = await gatewayApi.sharedRoomTimeline(roomId, view.oldestSeq, 30);
      setView((current) => {
        if (!current) return current;
        const seen = new Set(current.items.map(itemKey));
        const extra = older.items.filter((item) => !seen.has(itemKey(item)));
        return { ...current, items: [...extra, ...current.items], hasMore: older.hasMore, oldestSeq: older.oldestSeq };
      });
      requestAnimationFrame(() => {
        if (!el) return;
        el.scrollTop = el.scrollHeight - previousHeight + previousTop;
      });
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const submit = async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending || !view) return;
    setSending(true);
    setComposerError(null);
    setText("");
    setMention(null);
    setMentionIndex(0);
    try {
      await gatewayApi.postSharedRoomMessage(roomId, body, newId());
      pinnedRef.current = true;
      scheduleRefresh();
    } catch (caught) {
      const message = errorMessage(caught);
      setText(body);
      setComposerError(message);
      toast.error(message);
    } finally {
      setSending(false);
    }
  };

  const resolveApproval = async (id: string, approved: boolean): Promise<void> => {
    setResolvingId(id);
    try {
      await gatewayApi.resolveSharedRoomApproval(id, approved);
      toast.success(approved ? "已批准" : "已拒绝");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setResolvingId(null);
    }
  };

  const stopTurn = async (turnId: string): Promise<void> => {
    try {
      await gatewayApi.stopSharedRoomTurn(roomId, turnId);
      toast.success("已停止该回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const retryTurn = async (turnId: string): Promise<void> => {
    try {
      await gatewayApi.retrySharedRoomTurn(roomId, turnId);
      toast.success("已重试该回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const stopAll = async (): Promise<void> => {
    const turnIds = collectTurns(view)
      .filter((turn) => turn.canStop)
      .map((turn) => turn.id);
    if (turnIds.length === 0) return;
    try {
      await Promise.allSettled(turnIds.map((id) => gatewayApi.stopSharedRoomTurn(roomId, id)));
      toast.success("已请求停止全部回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const requestBot = async (userId: string, name: string): Promise<void> => {
    try {
      await gatewayApi.requestSharedBotInvite(roomId, userId);
      toast.success(`已请 ${name} 带一个 Bot 入群`);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const removeBot = async (botMemberId: string, nickname: string): Promise<void> => {
    try {
      await gatewayApi.removeSharedRoomBot(roomId, botMemberId);
      toast.success(`已移除 ${nickname}`);
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const removeUser = async (userId: string, nickname: string): Promise<void> => {
    try {
      await gatewayApi.removeSharedRoomMember(roomId, userId);
      toast.success(`已移出 ${nickname}`);
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const leaveRoom = async (): Promise<void> => {
    setLeaving(true);
    try {
      await gatewayApi.leaveSharedRoom(roomId);
      toast.success("已退出群聊");
      setLeaveOpen(false);
      void navigate("/chats", { replace: true });
    } catch (caught) {
      toast.error(errorMessage(caught));
      setLeaving(false);
    }
  };

  const room = view?.room ?? null;
  const users = room ? room.members.filter((member) => member.kind === "user") : [];
  const bots = room ? room.members.filter((member) => member.kind === "bot") : [];
  const mentionCandidates = useMemo(() => sharedMentionCandidates(room), [room]);
  const mentionMatches = useMemo(
    () => (mention ? filterMentionCandidates(mentionCandidates, mention.query) : []),
    [mention, mentionCandidates],
  );
  const activeMentionIndex = mentionMatches.length > 0 ? Math.min(mentionIndex, mentionMatches.length - 1) : 0;
  const composerHint = useMemo(() => sharedRoomReplyHint(text, room), [text, room]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mention?.start, mention?.query]);

  function syncMention(value: string, caret: number | null): void {
    setMention(findMentionTrigger(value, caret ?? value.length));
  }

  function acceptMention(candidate: MentionCandidate): void {
    if (!mention) return;
    const inserted = insertMention(text, mention, candidate.insert);
    setText(inserted.text);
    setMention(null);
    setMentionIndex(0);
    setComposerError(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(inserted.caret, inserted.caret);
    });
  }

  const headerSubtitle = useMemo(() => {
    if (!room) return loading ? "正在加载…" : "共享群聊";
    const pendingMine = view?.approvalsForMe?.length ?? 0;
    const turns = collectTurns(view);
    const pendingOther = turns.some((turn) => turn.status === "waiting_approval" && !turn.isMine);
    const running = turns.some((turn) => turn.status === "running" || turn.status === "queued");
    if (pendingMine > 0) return `共享群聊 · 等待你批准（${pendingMine}）`;
    if (pendingOther) return "共享群聊 · 等待其他 Bot 主人批准";
    if (running) return "共享群聊 · Bot 处理中…";
    return `共享群聊 · ${users.length} 位用户 · ${bots.length} 个 Bot`;
  }, [bots.length, loading, room, users.length, view]);

  return (
    <PageLayout
      variant="chat"
      className="min-w-0"
      header={
        <PageHeader
          title={room?.name ?? "共享群聊"}
          icon={
            room ? (
              <Avatar name={room.name} seed={room.id} size={26} square />
            ) : undefined
          }
          badges={<Badge tone="info">共享</Badge>}
          subtitle={headerSubtitle}
          actions={
            room ? (
              <>
                {room.myRole === "owner" && hasActiveWork ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="hidden sm:inline-flex"
                    icon={<Square size={11} />}
                    onClick={() => void stopAll()}
                  >
                    停止全部
                  </Button>
                ) : null}
                <IconButton label="我的 Bot 在群里" className="hidden sm:inline-flex" onClick={() => setMyBotsOpen(true)}>
                  <Bot size={15} />
                </IconButton>
                <Popover open={membersOpen} onOpenChange={setMembersOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      aria-label="群成员"
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)]"
                    >
                      <Users size={13} />
                      <span>{room.members.length}</span>
                      <ChevronDown size={11} className="hidden sm:inline" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    className="thin-scroll max-w-[calc(100vw-1rem)] overflow-y-auto overflow-x-hidden p-2.5"
                  >
                    <SharedMembersPanel
                      room={room}
                      onOpenMyBots={() => {
                        setMembersOpen(false);
                        setMyBotsOpen(true);
                      }}
                      onOpenSettings={() => {
                        setMembersOpen(false);
                        setSettingsOpen(true);
                      }}
                      onOpenInviteCenter={() => {
                        setMembersOpen(false);
                        void navigate("/connections?tab=invites");
                      }}
                      onRequestBot={(userId, name) => void requestBot(userId, name)}
                      onRemoveBot={(botMemberId, nickname) => void removeBot(botMemberId, nickname)}
                      onRemoveUser={(userId, nickname) => void removeUser(userId, nickname)}
                    />
                  </PopoverContent>
                </Popover>
                {room.myRole === "owner" ? (
                  <IconButton label="群设置" className="hidden sm:inline-flex" onClick={() => setSettingsOpen(true)}>
                    <Settings size={15} />
                  </IconButton>
                ) : (
                  <IconButton label="退出群聊" onClick={() => setLeaveOpen(true)}>
                    <LogOut size={15} />
                  </IconButton>
                )}
              </>
            ) : undefined
          }
        />
      }
    >
      <div
        ref={scrollRef}
        className="thin-scroll min-h-0 w-full min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
        onScroll={(event) => {
          const el = event.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          pinnedRef.current = nearBottom;
          if (nearBottom && viewRef.current && viewRef.current.lastSeq > lastReadRef.current) {
            lastReadRef.current = viewRef.current.lastSeq;
            void gatewayApi.markSharedRoomRead(roomId, viewRef.current.lastSeq).catch(() => undefined);
          }
        }}
      >
        <div className="w-full min-w-0 px-3 py-3 sm:px-4">
          {loading && !view ? (
            <LoadingState label="正在加载群聊…" />
          ) : error && !view ? (
            <ErrorState message={error} onRetry={() => void fetchTimeline({ initial: true })} />
          ) : view && room ? (
            <>
              {view.hasMore ? (
                <div className="mb-3 text-center">
                  <Button variant="outline" size="xs" loading={loadingEarlier} onClick={() => void loadEarlier()}>
                    {loadingEarlier ? "加载中…" : "加载更早消息"}
                  </Button>
                </div>
              ) : null}

              {room.myJoinedSeq > 0 ? (
                <div className="mb-3 flex min-w-0 items-center justify-center gap-2 text-[11px] text-[var(--text-3)]">
                  <span className="h-px min-w-2 flex-1 bg-[var(--hairline)]" />
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 break-words rounded-full bg-[var(--surface-2)] px-2.5 py-1 text-center">
                    <Lock size={10} className="shrink-0" />
                    仅显示你加入群聊（#{room.myJoinedSeq}）之后的消息
                  </span>
                  <span className="h-px min-w-2 flex-1 bg-[var(--hairline)]" />
                </div>
              ) : null}

              {view.items.length === 0 ? (
                <EmptyState
                  title="还没有消息"
                  description="这是共享群聊：可以邀请好友和各自的 Bot。直接发消息即可开始群聊；@Bot 明确唤醒它，@所有人 只提醒成员、不唤醒 Bot。"
                />
              ) : null}

              <div className="min-w-0 space-y-3">
                {view.items.map((item) => {
                  if (item.kind === "notice") {
                    return (
                      <div key={`notice:${item.notice.id}`} className="flex min-w-0 items-center justify-center">
                        <span className="max-w-full break-words rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-center text-[11px] text-[var(--text-3)]">
                          {item.notice.text}
                        </span>
                      </div>
                    );
                  }
                  return (
                    <SharedPostCard
                      key={`post:${item.post.id}`}
                      post={item.post}
                      approvals={view.approvalsForMe}
                      deltas={deltas}
                      now={now}
                      resolvingId={resolvingId}
                      onResolveApproval={(id, approved) => void resolveApproval(id, approved)}
                      onStop={(id) => void stopTurn(id)}
                      onRetry={(id) => void retryTurn(id)}
                    />
                  );
                })}
              </div>

              {error ? (
                <div className="mt-3 flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">
                  <span className="min-w-0 flex-1 break-words">{error}</span>
                  <button type="button" onClick={() => setError(null)} aria-label="关闭错误提示" className="shrink-0 opacity-70 hover:opacity-100">
                    ×
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {room && view ? (
        <div className="min-w-0 shrink-0 border-t border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:px-4">
          <div className="w-full min-w-0">
            {view.approvalsForMe && view.approvalsForMe.length > 0 ? (
              <div className="mb-2 flex items-center gap-2 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                <Lock size={12} />
                <span className="min-w-0 flex-1 break-words">
                  你的 Bot 等待你批准（{view.approvalsForMe.length} 项）
                </span>
              </div>
            ) : null}
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] p-2 shadow-[var(--shadow-1)] focus-within:border-[color-mix(in_srgb,var(--accent)_55%,var(--hairline-strong))]">
              <div className="relative">
                {mention ? (
                  <div
                    role="listbox"
                    aria-label="提及成员"
                    className="thin-scroll absolute bottom-full left-0 z-40 mb-2 max-h-64 w-full overflow-y-auto rounded-xl border border-[var(--hairline-strong)] bg-[var(--elevated)] p-1 shadow-[var(--shadow-2)]"
                  >
                    {mentionMatches.length > 0 ? (
                      mentionMatches.map((candidate, index) => {
                        const active = index === activeMentionIndex;
                        return (
                          <button
                            key={candidate.key}
                            type="button"
                            role="option"
                            aria-selected={active}
                            onMouseDown={(event) => {
                              event.preventDefault();
                              acceptMention(candidate);
                            }}
                            onMouseEnter={() => setMentionIndex(index)}
                            className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                              active
                                ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--surface-1))]"
                                : "hover:bg-[var(--surface-2)]"
                            }`}
                          >
                            {candidate.kind === "all" ? (
                              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-2)]">
                                <Users size={12} />
                              </span>
                            ) : (
                              <Avatar name={candidate.label} seed={candidate.key} size={24} />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                                  @{candidate.label}
                                </span>
                                {candidate.kind !== "all" ? (
                                  <span
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      candidate.online ? "bg-[var(--success)]" : "bg-[var(--text-3)]"
                                    }`}
                                    title={candidate.online ? "在线" : "离线"}
                                  />
                                ) : null}
                              </span>
                              <span className="block truncate text-[10.5px] text-[var(--text-3)]">
                                {candidate.detail}
                                {candidate.kind !== "all" && !candidate.online ? " · 离线" : ""}
                              </span>
                            </span>
                          </button>
                        );
                      })
                    ) : (
                      <div className="px-2.5 py-2 text-[11.5px] text-[var(--text-3)]">
                        没有匹配的成员，继续输入完整称呼，或选择 @所有人
                      </div>
                    )}
                  </div>
                ) : null}
                <Textarea
                  ref={textareaRef}
                  value={text}
                  rows={1}
                  onChange={(event) => {
                    const next = event.target.value;
                    setText(next);
                    syncMention(next, event.target.selectionStart);
                    setComposerError(null);
                  }}
                  onClick={(event) => syncMention(event.currentTarget.value, event.currentTarget.selectionStart)}
                  onSelect={(event) => {
                    if (event.currentTarget.value === text) {
                      syncMention(event.currentTarget.value, event.currentTarget.selectionStart);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (mention) {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setMention(null);
                        return;
                      }
                      if (mentionMatches.length > 0) {
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setMentionIndex((activeMentionIndex + 1) % mentionMatches.length);
                          return;
                        }
                        if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setMentionIndex((activeMentionIndex - 1 + mentionMatches.length) % mentionMatches.length);
                          return;
                        }
                        if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                          event.preventDefault();
                          acceptMention(mentionMatches[activeMentionIndex]!);
                          return;
                        }
                      } else if (event.key === "Tab") {
                        event.preventDefault();
                        setMention(null);
                        return;
                      } else if (event.key === "Enter" && !event.shiftKey) {
                        setMention(null);
                      }
                    }
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                  placeholder="发消息… 输入 @ 提及成员或 Bot"
                  aria-label="共享群聊输入框"
                  aria-autocomplete="list"
                  aria-expanded={Boolean(mention)}
                  className="max-h-48 min-h-[28px] resize-none border-0 bg-transparent px-1.5 py-1 text-[14px] leading-6 shadow-none focus:ring-0"
                />
              </div>
              <div className="mt-1 flex items-start gap-2">
                <span className="min-w-0 flex-1 break-words pl-1 pt-1 text-[11px] leading-4 text-[var(--text-3)]">
                  仅支持文字消息 · {composerHint}
                </span>
                <button
                  type="button"
                  disabled={!text.trim() || sending}
                  onClick={() => void submit()}
                  aria-label="发送"
                  title="发送（Enter）"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-text)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Send size={14} />
                </button>
              </div>
            </div>
            {composerError ? <div className="mt-1.5 break-words px-1 text-[11.5px] text-[var(--danger)]">{composerError}</div> : null}
          </div>
        </div>
      ) : null}

      {room ? (
        <>
          <SharedMyBotsModal
            room={room}
            open={myBotsOpen}
            onClose={() => setMyBotsOpen(false)}
            onChanged={scheduleRefresh}
          />
          {room.myRole === "owner" ? (
            <SharedRoomSettingsModal
              room={room}
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              onChanged={scheduleRefresh}
              onRemoved={() => navigate("/chats", { replace: true })}
            />
          ) : null}
          <ConfirmDialog
            open={leaveOpen}
            onOpenChange={setLeaveOpen}
            title="退出群聊"
            description="退出后将不再收到该群聊的消息，也无法查看群内历史。"
            confirmLabel="确认退出"
            destructive
            busy={leaving}
            onConfirm={leaveRoom}
          />
        </>
      ) : null}
    </PageLayout>
  );
}

function SharedPostCard({
  post,
  approvals,
  deltas,
  now,
  resolvingId,
  onResolveApproval,
  onStop,
  onRetry,
}: {
  post: SharedRoomPostView;
  approvals?: SharedRoomApprovalView[];
  deltas: Record<string, string>;
  now: number;
  resolvingId: string | null;
  onResolveApproval: (id: string, approved: boolean) => void;
  onStop: (turnId: string) => void;
  onRetry: (turnId: string) => void;
}) {
  const author = post.author;
  const authorName = author.kind === "user" ? author.name : author.botName;
  const authorSeed = author.kind === "user" ? author.userId : author.botId;
  const ownMessage = author.kind === "user" && author.isMe;
  const turns = post.turns.map((turn) => {
    const approval = approvals?.find((entry) => entry.turnId === turn.id);
    return (
      <SharedTurnItem
        key={turn.id}
        turn={turn}
        approval={approval}
        now={now}
        delta={deltas[turn.id]}
        approvalBusy={resolvingId === approval?.id}
        onResolveApproval={onResolveApproval}
        onStop={onStop}
        onRetry={onRetry}
      />
    );
  });

  return (
    <div className="flex min-w-0 flex-col gap-2" data-message-own={ownMessage ? "true" : "false"}>
      {ownMessage ? (
        <div className="flex min-w-0 justify-end">
          <div className="flex min-w-0 max-w-[88%] items-start justify-end gap-2 sm:max-w-[78%]">
            <div className="flex min-w-0 flex-col items-end">
              <div className="mb-1 flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-[10.5px] text-[var(--text-3)]">
                {author.isOwner ? <Badge tone="warning">群主</Badge> : null}
                <span>我</span>
                <span>{hhmm(post.createdAt)}</span>
              </div>
              <div
                data-message-bubble="true"
                className="min-w-0 rounded-2xl rounded-tr-sm border border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_14%,var(--surface-1))] px-3 py-2 text-[var(--text-1)] shadow-[var(--shadow-1)]"
              >
                <MarkdownBody text={post.text} className="text-[14px] leading-7" />
              </div>
            </div>
            <Avatar name={authorName} seed={authorSeed} size={28} className="mt-4 shrink-0" />
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 items-start gap-2">
          <Avatar name={authorName} seed={authorSeed} size={28} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
              <span className="min-w-0 truncate text-[12.5px] font-semibold text-[var(--text-1)]">{authorName}</span>
              {author.kind === "user" && author.isOwner ? <Badge tone="warning">群主</Badge> : null}
              {author.kind === "bot" ? (
                <span className="min-w-0 truncate text-[11px] text-[var(--text-3)]">{author.ownerName} 的 Bot</span>
              ) : null}
              <span>{hhmm(post.createdAt)}</span>
            </div>
            <div
              data-message-bubble="true"
              className="inline-block max-w-[92%] min-w-0 rounded-2xl rounded-tl-sm border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2 text-[var(--text-1)] shadow-[var(--shadow-1)]"
            >
              <MarkdownBody text={post.text} className="text-[14px] leading-7" />
            </div>
          </div>
        </div>
      )}
      {turns.length > 0 ? (
        <div className={`flex min-w-0 flex-col gap-2 ${ownMessage ? "sm:pl-9" : "sm:pl-10"}`}>{turns}</div>
      ) : null}
    </div>
  );
}

function SharedTurnItem({
  turn,
  approval,
  now,
  delta,
  approvalBusy,
  onResolveApproval,
  onStop,
  onRetry,
}: {
  turn: SharedRoomTurnView;
  approval?: SharedRoomApprovalView;
  now: number;
  delta?: string;
  approvalBusy: boolean;
  onResolveApproval: (id: string, approved: boolean) => void;
  onStop: (turnId: string) => void;
  onRetry: (turnId: string) => void;
}) {
  const liveText = turn.text || delta || "";
  const pendingApproval = turn.status === "waiting_approval" || Boolean(approval);
  const showBody = Boolean(liveText.trim());
  const ownerName = turn.ownerName || "Bot 主人";

  const statusLine = (() => {
    if (pendingApproval) return turn.isMine ? "等待你批准" : `等待${ownerName}批准`;
    if (turn.status === "queued") return "排队中…";
    if (turn.status === "running") return liveText ? "正在回复…" : "正在思考…";
    if (turn.status === "skipped") {
      if (turn.skipReason === "offline") return "已跳过：Bot 或主人电脑离线";
      if (turn.skipReason === "owner_left") return "已跳过：Bot 主人已离群";
      if (turn.skipReason === "not_allowed") return "已跳过：该 Bot 未允许按群规则回答";
      return "已跳过";
    }
    if (turn.status === "stopped") return turn.handoffStopped ? "已停止，不再自动接龙" : "已停止";
    if (turn.status === "failed" || turn.status === "interrupted") {
      return turn.isMine ? "执行失败" : "执行失败（详情仅 Bot 主人可见）";
    }
    return "";
  })();

  return (
    <div className="flex min-w-0 items-start gap-2" data-turn-status={turn.status}>
      <Avatar name={turn.nickname} seed={turn.botId} size={24} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-3)]">
          <span className="min-w-0 break-words text-[12.5px] font-semibold text-[var(--text-1)]">{turn.nickname}</span>
          {turn.isMine ? (
            <Badge tone="brand">我的 Bot</Badge>
          ) : (
            <span className="min-w-0 break-words text-[11px] text-[var(--text-3)]">{ownerName} 的 Bot</span>
          )}
          {turn.status === "running" || turn.status === "queued" ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-3)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
              {turn.status === "queued" ? "排队中" : "处理中"}
            </span>
          ) : null}
          <span>{hhmm(turn.createdAt)}</span>
          {turn.canStop ? (
            <button
              type="button"
              onClick={() => onStop(turn.id)}
              title="停止该回合"
              className="inline-flex h-5 items-center gap-1 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-1.5 text-[10.5px] text-[var(--text-2)] transition hover:bg-rose-50 hover:text-rose-700"
            >
              <Square size={9} />
              停止
            </button>
          ) : null}
          {turn.canRetry ? (
            <button
              type="button"
              onClick={() => onRetry(turn.id)}
              className="inline-flex h-5 items-center gap-1 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-1.5 text-[10.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)]"
            >
              <RotateCcw size={9} />
              重试
            </button>
          ) : null}
        </div>

        {statusLine ? (
          <div
            className={
              "mt-1 break-words text-[11.5px] " +
              (pendingApproval
                ? "text-amber-700"
                : turn.status === "failed" || turn.status === "interrupted"
                  ? "text-rose-700"
                  : "text-[var(--text-3)]")
            }
          >
            {pendingApproval && !turn.isMine ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5">
                <Lock size={10} />
                {statusLine}
              </span>
            ) : (
              statusLine
            )}
          </div>
        ) : null}

        {turn.isMine && turn.errorMessage && (turn.status === "failed" || turn.status === "interrupted") ? (
          <div className="mt-2 max-w-[95%] break-words rounded-xl border border-rose-200 bg-rose-50/70 px-2.5 py-2 text-[12px] text-rose-800">
            {turn.errorMessage}
          </div>
        ) : null}

        {approval ? (
          <div className="max-w-[95%]">
            <SharedApprovalCard
              approval={approval}
              now={now}
              busy={approvalBusy}
              onResolve={onResolveApproval}
            />
          </div>
        ) : null}

        {showBody ? (
          <div className="mt-1.5 inline-block max-w-[95%] min-w-0 rounded-2xl rounded-tl-sm border border-[var(--hairline)] bg-[var(--surface-2)]/70 px-3 py-2 text-[var(--text-1)] shadow-[var(--shadow-1)]">
            <MarkdownBody
              text={liveText}
              streaming={Boolean(delta && !turn.text && turn.status === "running")}
              className={
                "text-[13.5px] leading-6 " + (turn.status === "stopped" ? "opacity-70" : "")
              }
            />
          </div>
        ) : null}

        {turn.isMine && turn.status === "skipped" ? (
          <div className="mt-1 text-[11.5px] text-[var(--text-3)]">你的主电脑或 Bot 当前离线，可上线后点击重试。</div>
        ) : null}
      </div>
    </div>
  );
}

function SharedApprovalCard({
  approval,
  now,
  busy,
  onResolve,
}: {
  approval: SharedRoomApprovalView;
  now: number;
  busy: boolean;
  onResolve: (id: string, approved: boolean) => void;
}) {
  const left = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
  return (
    <div className="mt-2 rounded-xl border border-amber-300 bg-amber-50/80 p-3 text-[12.5px] text-amber-900">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold">等待你批准</span>
        <span className="min-w-0 flex-1 break-words font-medium">
          {approval.botName} 请求执行：{approval.tool}
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-amber-700">
          {left}s
        </span>
      </div>
      {approval.risk ? <div className="mt-1 text-[11.5px] text-amber-700">风险：{approval.risk}</div> : null}
      <pre className="thin-scroll mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-amber-200 bg-white/80 p-2 text-[11.5px] leading-5 text-[var(--text-2)]">
        {approval.input}
      </pre>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="xs"
          variant="secondary"
          disabled={busy}
          className="border-amber-300 bg-white text-amber-800 hover:bg-amber-50"
          onClick={() => onResolve(approval.id, false)}
        >
          拒绝
        </Button>
        <Button
          size="xs"
          variant="primary"
          loading={busy}
          disabled={busy}
          className="bg-amber-600 text-white hover:bg-amber-700"
          onClick={() => onResolve(approval.id, true)}
        >
          批准
        </Button>
      </div>
    </div>
  );
}
