import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  RoomApprovalView,
  RoomHandoffView,
  RoomMemberView,
  RoomTimelineItemView,
  RoomTimelineView,
  RoomTurnView,
  RoomView,
  SharedRoomImportItem,
} from "@hl/contracts";
import { ArrowLeft, ChevronDown, Lock, RotateCcw, Settings, Square, Users } from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import { api, gatewayApi, useHostEvent } from "../../core/index.ts";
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
import { Popover, PopoverContent, PopoverTrigger, toast } from "../../ui/overlays/index.ts";
import { MarkdownBody } from "../../ui/patterns/index.ts";
import { LocalRoomSettingsModal } from "./LocalRoomSettingsModal.tsx";
import { MentionText } from "./MentionText.tsx";
import {
  filterMentionCandidates,
  findMentionTrigger,
  hasAllMention,
  hasMentionToken,
  insertMention,
  type MentionCandidate,
  type MentionTrigger,
} from "./mentions.ts";
import { asAvatar, clock, durationText, errorMessage, friendlyTool, hhmm, newId, usedTimeText } from "./util.ts";

function triggerLabel(turn: RoomTurnView): string {
  switch (turn.trigger) {
    case "mention":
      return "被 @ 提及";
    case "default":
      return "默认回答";
    case "all":
      return "全员唤醒";
    case "handoff":
      return "由其他 Bot 移交";
    case "manual":
      return "手动唤醒";
    default:
      return "";
  }
}

function collectTurns(view: RoomTimelineView | null): RoomTurnView[] {
  if (!view) return [];
  const turns: RoomTurnView[] = [];
  for (const item of view.items) {
    if (item.kind === "root" && item.root) {
      turns.push(...item.root.root.turns);
      for (const reply of item.root.replies) turns.push(...reply.turns);
    }
  }
  return turns;
}

function localMentionCandidates(members: RoomMemberView[]): MentionCandidate[] {
  const candidates: MentionCandidate[] = members
    .filter((member) => member.state === "active")
    .map((member) => ({
      key: `bot:${member.botId}`,
      kind: "bot" as const,
      label: member.nickname,
      insert: member.nickname,
      detail: `${member.bot?.name ?? "Bot"}${member.bot?.purpose ? ` · ${member.bot.purpose}` : ""}${member.bot?.available === false ? " · 不可用" : ""}`,
      online: member.bot?.available !== false,
    }));
  candidates.push({
    key: "all",
    kind: "all",
    label: "所有人",
    insert: "所有人",
    detail: "唤醒所有可用成员",
    online: true,
  });
  return candidates;
}

function localRoomReplyHint(text: string, room: RoomView | null, members: RoomMemberView[]): string {
  if (!room) return "";
  const available = members.filter((member) => member.state === "active" && member.bot?.available !== false);
  if (hasAllMention(text)) return `将询问所有可用成员（${available.length} 个）`;
  const mentioned = members.filter((member) => member.state === "active" && hasMentionToken(text, member.nickname));
  if (mentioned.length > 0) {
    const unavailable = mentioned.filter((member) => member.bot?.available === false).length;
    return `将询问 ${mentioned.map((member) => `@${member.nickname}`).join("、")}${unavailable > 0 ? `（${unavailable} 个不可用）` : ""}`;
  }
  const mode = room.replyMode;
  if (mode.kind === "bot") {
    const member = members.find((entry) => entry.botId === mode.botId);
    return member ? `默认由 @${member.nickname} 回答` : "当前默认回答者不可用，请重新设置";
  }
  if (mode.kind === "all") return `全部可用成员将回答（${available.length} 个）`;
  return text.trim() ? "当前仅 @ 成员时回答 · 输入 @ 选择成员" : "输入 @ 选择成员开始对话";
}

export function LocalRoomPage({
  roomId: embeddedRoomId,
  onExit,
}: {
  /** 嵌入 IM 右栏时由外层传入群聊 id；独立路由不传，使用路径参数。 */
  roomId?: string;
  onExit?: () => void;
} = {}) {
  const params = useParams();
  const roomId = embeddedRoomId ?? params.roomId ?? "";
  const embedded = embeddedRoomId !== undefined;
  const navigate = useNavigate();
  const [view, setView] = useState<RoomTimelineView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [mention, setMention] = useState<MentionTrigger | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedRef = useRef(true);
  const viewRef = useRef<RoomTimelineView | null>(null);
  viewRef.current = view;
  const lastReadRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyView = useCallback((next: RoomTimelineView, options: { older?: boolean } = {}) => {
    setView((current) => {
      if (options.older && current) {
        const seen = new Set(current.items.map((item) => `${item.kind}:${item.seq}`));
        const older = next.items.filter((item) => !seen.has(`${item.kind}:${item.seq}`));
        return { ...next, items: [...older, ...current.items], hasMore: next.hasMore, oldestSeq: next.oldestSeq };
      }
      return next;
    });
  }, []);

  const fetchTimeline = useCallback(
    async (options: { initial?: boolean; silent?: boolean } = {}) => {
      if (!options.silent) {
        if (options.initial) setLoading(true);
      }
      try {
        const next = await api.roomTimeline(roomId, undefined, 30);
        if (next.room.id !== roomId) return;
        setError(null);
        applyView(next, { older: false });
      } catch (caught) {
        const status = (caught as { status?: number } | null)?.status;
        if (status === 404) {
          toast.error("群聊不存在或已被删除");
          void navigate("/chats", { replace: true });
          return;
        }
        const message = errorMessage(caught);
        if (!options.silent || !viewRef.current) setError(message);
      } finally {
        if (options.initial) setLoading(false);
      }
    },
    [applyView, navigate, roomId],
  );

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchTimeline({ silent: true });
    }, 80);
  }, [fetchTimeline]);

  useEffect(() => {
    lastReadRef.current = 0;
    pinnedRef.current = true;
    setView(null);
    setText("");
    setMention(null);
    setMentionIndex(0);
    setError(null);
    setHistoryError(null);
    setComposerError(null);
    setLoading(true);
    void fetchTimeline({ initial: true });
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [fetchTimeline]);

  useHostEvent("room.turn.delta", (event) => {
    if (event.roomId !== roomId || !event.delta) return;
    setView((current) => {
      if (!current) return current;
      let changed = false;
      const patchTurns = (turns: RoomTurnView[]): RoomTurnView[] => {
        if (!turns.some((turn) => turn.id === event.turnId)) return turns;
        changed = true;
        return turns.map((turn) =>
          turn.id === event.turnId ? { ...turn, text: (turn.text ?? "") + (event.delta ?? "") } : turn,
        );
      };
      const items = current.items.map((item) => {
        if (item.kind !== "root" || !item.root) return item;
        const rootTurns = patchTurns(item.root.root.turns);
        let repliesChanged = false;
        const replies = item.root.replies.map((reply) => {
          const turns = patchTurns(reply.turns);
          if (turns === reply.turns) return reply;
          repliesChanged = true;
          return { ...reply, turns };
        });
        if (rootTurns === item.root.root.turns && !repliesChanged) return item;
        return { ...item, root: { ...item.root, root: { ...item.root.root, turns: rootTurns }, replies } };
      });
      if (!changed) return current;
      return { ...current, items };
    });
  });

  useHostEvent("room.timeline", (event) => {
    if (event.roomId !== roomId && event.roomId !== "__resync__") return;
    if (event.action === "deleted" && event.roomId === roomId) {
      toast.info("群聊已删除");
      void navigate("/chats", { replace: true });
      return;
    }
    if (event.action !== "read") scheduleRefresh();
  });

  useHostEvent("room.approval", (event) => {
    if (event.roomId === roomId) scheduleRefresh();
  });

  useHostEvent("room.changed", (event) => {
    if (event.roomId === "__resync__") {
      void fetchTimeline({ silent: true });
      return;
    }
    if (event.roomId !== roomId) return;
    if (event.action === "deleted") {
      toast.info("群聊已删除");
      void navigate("/chats", { replace: true });
      return;
    }
    if (event.action === "updated") scheduleRefresh();
  });

  const hasActiveWork = useMemo(
    () => collectTurns(view).some((turn) => turn.status === "running" || turn.status === "queued" || turn.status === "waiting_approval"),
    [view],
  );

  useEffect(() => {
    if (!hasActiveWork && !(view?.pendingApprovals.length ?? 0)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, view?.pendingApprovals.length]);

  const markRead = useCallback(
    (throughSeq: number) => {
      if (throughSeq <= lastReadRef.current) return;
      lastReadRef.current = throughSeq;
      void api.markRoomRead(roomId, throughSeq).catch(() => undefined);
    },
    [roomId],
  );

  useEffect(() => {
    if (!view) return;
    if (pinnedRef.current) {
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
      markRead(view.lastSeq);
    }
  }, [view, markRead]);

  const loadEarlier = async (): Promise<void> => {
    if (!view?.hasMore || view.oldestSeq === undefined || loadingEarlier) return;
    setLoadingEarlier(true);
    setHistoryError(null);
    const el = scrollRef.current;
    const previousHeight = el?.scrollHeight ?? 0;
    try {
      const older = await api.roomTimeline(roomId, view.oldestSeq, 20);
      applyView(older, { older: true });
      requestAnimationFrame(() => {
        if (el) el.scrollTop = el.scrollHeight - previousHeight + el.scrollTop;
      });
    } catch (caught) {
      setHistoryError(errorMessage(caught));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const submit = async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending || !view) return;
    const room = view.room;
    const activeMembers = room.members.filter((member) => member.state === "active");
    const hasValidMention =
      hasAllMention(body) || activeMembers.some((member) => hasMentionToken(body, member.nickname));
    if (room.replyMode.kind === "mentions" && !hasValidMention) {
      setComposerError("当前群聊仅在被 @ 时回答，请 @ 一位成员");
      return;
    }
    setSending(true);
    setComposerError(null);
    setText("");
    setMention(null);
    setMentionIndex(0);
    try {
      await api.postRoomMessage(roomId, { clientPostId: newId(), text: body });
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

  const upgradeToSharedRoom = async (): Promise<void> => {
    if (!view || !room) return;
    let items = [...view.items];
    let hasMore = view.hasMore;
    let oldestSeq = view.oldestSeq;
    let guard = 0;
    while (hasMore && oldestSeq !== undefined && guard < 30) {
      const older = await api.roomTimeline(roomId, oldestSeq, 60);
      const seen = new Set(items.map((item) => `${item.kind}:${item.seq}`));
      items = [...older.items.filter((item) => !seen.has(`${item.kind}:${item.seq}`)), ...items];
      hasMore = older.hasMore;
      oldestSeq = older.oldestSeq;
      guard += 1;
    }
    const myBots = await gatewayApi.sharedRoomMyBots();
    const localBotIds = new Set(room.members.filter((member) => member.state === "active").map((member) => member.botId));
    const botIds = myBots.bots.filter((bot) => bot.online && localBotIds.has(bot.botId)).map((bot) => bot.botId);
    const defaultBotId =
      room.replyMode.kind === "bot" && botIds.includes(room.replyMode.botId) ? room.replyMode.botId : undefined;
    const replyMode = defaultBotId ? "bot" : room.replyMode.kind === "mentions" ? "mentions" : "all";
    const created = await gatewayApi.createSharedRoom({
      name: room.name,
      ...(botIds.length > 0 ? { botIds } : {}),
      replyMode,
      ...(defaultBotId ? { defaultBotId } : {}),
    });
    const importItems: SharedRoomImportItem[] = [];
    for (const item of items) {
      if (item.kind === "notice" && item.notice) {
        importItems.push({ kind: "notice", text: item.notice.text, createdAt: item.notice.createdAt });
        continue;
      }
      if (item.kind !== "root" || !item.root) continue;
      const root = item.root.root;
      const replies = root.turns
        .filter((turn) => turn.status === "done" && turn.text.trim())
        .map((turn) => ({
          botId: turn.botId,
          text: turn.text,
          createdAt: turn.endedAt ?? turn.startedAt ?? turn.queuedAt,
        }));
      importItems.push({
        kind: "post",
        text: root.text,
        createdAt: root.createdAt,
        ...(replies.length > 0 ? { replies } : {}),
      });
    }
    if (importItems.length > 0) {
      await gatewayApi.importSharedRoomTimeline(created.room.id, { items: importItems });
    }
    toast.success("已升级为共享群聊");
    setSettingsOpen(false);
    void navigate(`/rooms/shared/${created.room.id}`, { replace: true });
  };

  const stopTurn = async (turnId: string): Promise<void> => {
    try {
      await api.stopRoom(roomId, turnId);
      toast.success("已停止该回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const stopAll = async (): Promise<void> => {
    try {
      await api.stopRoom(roomId);
      toast.success("已停止全部回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const retryTurn = async (turnId: string): Promise<void> => {
    try {
      await api.retryRoomTurn(roomId, turnId);
      toast.success("已重新发起该回合");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const resolveApproval = async (id: string, approved: boolean): Promise<void> => {
    try {
      await api.resolveApproval(id, approved);
      toast.success(approved ? "已批准" : "已拒绝");
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const wakeMember = async (rootId: string, botId: string, nickname: string): Promise<void> => {
    try {
      await api.wakeRoomMember(roomId, rootId, botId);
      toast.success(`已唤醒 ${nickname}`);
      scheduleRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  };

  const room = view?.room ?? null;
  const members = room ? room.members.filter((member) => member.state === "active") : [];
  const mentionCandidates = useMemo(() => localMentionCandidates(members), [members]);
  const mentionMatches = useMemo(
    () => (mention ? filterMentionCandidates(mentionCandidates, mention.query) : []),
    [mention, mentionCandidates],
  );
  const activeMentionIndex = mentionMatches.length > 0 ? Math.min(mentionIndex, mentionMatches.length - 1) : 0;
  const composerHint = useMemo(() => localRoomReplyHint(text, room, members), [text, room, members]);
  const hasValidMention = useMemo(
    () => hasAllMention(text) || members.some((member) => hasMentionToken(text, member.nickname)),
    [text, members],
  );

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
    if (!room) return loading ? "正在加载…" : "群聊";
    const turns = collectTurns(view);
    const approval = turns.find((turn) => turn.status === "waiting_approval");
    const failed = turns.find((turn) => turn.status === "failed" || turn.status === "interrupted");
    const running = turns.filter((turn) => turn.status === "running").length;
    const queued = turns.filter((turn) => turn.status === "queued").length;
    if (approval) return `${approval.nickname} 等待批准`;
    if (failed) return `${failed.nickname} 执行失败`;
    if (running > 0) return `${running} 位成员处理中${queued > 0 ? ` · ${queued} 位排队` : ""}`;
    if (queued > 0) return `${queued} 位成员排队中`;
    return `${members.length} 位成员`;
  }, [loading, members.length, room, view]);

  const mentionMode = room?.replyMode.kind === "mentions";
  const canSend = Boolean(text.trim()) && !sending && !(mentionMode && !hasValidMention);

  return (
    <PageLayout
      variant="chat"
      className="min-w-0"
      header={
        <PageHeader
          embedded={embedded}
          leading={
            embedded && onExit ? (
              <IconButton
                label="返回群聊列表"
                className="md:hidden"
                onClick={onExit}
              >
                <ArrowLeft size={16} />
              </IconButton>
            ) : undefined
          }
          title={room?.name ?? "群聊"}
          icon={
            room ? (
              <span className="flex -space-x-1.5">
                {members.slice(0, 3).map((member) => (
                  <Avatar
                    key={member.botId}
                    name={member.nickname}
                    seed={member.botId}
                    src={asAvatar(member.bot?.avatar)}
                    size={26}
                    className="ring-2 ring-[var(--canvas)]"
                  />
                ))}
              </span>
            ) : undefined
          }
          badges={<Badge tone="outline">本地</Badge>}
          subtitle={headerSubtitle}
          actions={
            room ? (
              <>
                {hasActiveWork ? (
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
                <Popover open={membersOpen} onOpenChange={setMembersOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      aria-label="群成员"
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)]"
                    >
                      <Users size={13} />
                      <span>{members.length}</span>
                      <ChevronDown size={11} className="hidden sm:inline" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    className="thin-scroll w-[300px] max-w-[calc(100vw-1.5rem)] overflow-y-auto overflow-x-hidden"
                  >
                    <div className="mb-1.5 flex shrink-0 items-center justify-between gap-2 px-1">
                      <span className="text-[12px] font-semibold text-[var(--text-1)]">成员 · {members.length}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setMembersOpen(false);
                          setSettingsOpen(true);
                        }}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--surface-2)]"
                      >
                        <Settings size={11} />
                        群设置
                      </button>
                    </div>
                    <div className="thin-scroll max-h-[min(60dvh,calc(100dvh-11rem))] space-y-1 overflow-y-auto overflow-x-hidden">
                      {members.map((member) => (
                        <LocalMemberRow
                          key={member.botId}
                          member={member}
                          isDefault={room.replyMode.kind === "bot" && room.replyMode.botId === member.botId}
                        />
                      ))}
                    </div>
                    <div className="mt-2 shrink-0 break-words border-t border-[var(--hairline)] px-1 pt-2 text-[11px] leading-4 text-[var(--text-3)]">
                      自动接龙：
                      {room.autoHandoff.enabled
                        ? `开启 · 每条最多 ${room.autoHandoff.maxAutoTurns === null ? "不限" : `${room.autoHandoff.maxAutoTurns} 次`}（每成员一次）`
                        : "已关闭"}
                    </div>
                  </PopoverContent>
                </Popover>
                <IconButton label="群设置" className="hidden sm:inline-flex" onClick={() => setSettingsOpen(true)}>
                  <Settings size={15} />
                </IconButton>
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
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
          pinnedRef.current = nearBottom;
          if (nearBottom && viewRef.current) markRead(viewRef.current.lastSeq);
        }}
      >
        <div className="w-full min-w-0 px-3 pb-8 pt-3 sm:px-4">
          {loading && !view ? (
            <LoadingState label="正在加载群聊…" />
          ) : error && !view ? (
            <ErrorState message={error} onRetry={() => void fetchTimeline({ initial: true })} />
          ) : view && room ? (
            <>
              {view.items.length === 0 ? (
                <EmptyState
                  title="还没有消息"
                  description="发第一条消息开始群聊；@ 成员可以指定回答者。"
                />
              ) : null}
              {view.hasMore ? (
                <div className="mb-4 flex justify-center">
                  <Button variant="outline" size="xs" loading={loadingEarlier} onClick={() => void loadEarlier()}>
                    {loadingEarlier ? "正在加载更早的群聊…" : "加载更早的群聊"}
                  </Button>
                </div>
              ) : null}
              {historyError ? (
                <div className="mb-3 text-center text-[11.5px] text-[var(--danger)]">
                  {historyError}
                  <button type="button" onClick={() => void loadEarlier()} className="ml-2 underline">
                    重试
                  </button>
                </div>
              ) : null}
              <div className="space-y-6">
                {view.items.map((item) => (
                  <LocalTimelineItem
                    key={`${item.kind}:${item.seq}`}
                    item={item}
                    room={room}
                    now={now}
                    onStop={(id) => void stopTurn(id)}
                    onRetry={(id) => void retryTurn(id)}
                    onResolve={(id, approved) => resolveApproval(id, approved)}
                    onWake={(rootId, botId, nickname) => void wakeMember(rootId, botId, nickname)}
                  />
                ))}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {room && view ? (
        <div className="min-w-0 shrink-0 border-t border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 backdrop-blur sm:px-4">
          <div className="w-full min-w-0">
            {error ? (
              <div className="mb-2 flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-1.5 text-[12px] text-rose-700">
                <span className="min-w-0 flex-1 break-words">{error}</span>
                <button type="button" onClick={() => setError(null)} aria-label="关闭错误提示" className="shrink-0 opacity-70 hover:opacity-100">
                  ×
                </button>
              </div>
            ) : null}
            {view.pendingApprovals.length > 0 ? (
              <div className="mb-2 flex items-center gap-2 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                <Lock size={12} />
                <span className="min-w-0 flex-1 break-words">
                  {view.pendingApprovals[0]!.nickname} 等待你的批准
                  {view.pendingApprovals.length > 1 ? `（共 ${view.pendingApprovals.length} 项）` : ""}
                </span>
              </div>
            ) : null}
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] p-2.5 shadow-[var(--shadow-1)] focus-within:border-[color-mix(in_srgb,var(--accent)_55%,var(--hairline-strong))]">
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
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    candidate.online ? "bg-[var(--success)]" : "bg-[var(--text-3)]"
                                  }`}
                                  title={candidate.online ? "可用" : "不可用"}
                                />
                              </span>
                              <span className="block truncate text-[10.5px] text-[var(--text-3)]">
                                {candidate.detail}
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
                  placeholder={
                    room.replyMode.kind === "mentions"
                      ? "输入 @ 选择成员开始对话…"
                      : room.replyMode.kind === "all"
                        ? "发消息，所有可用成员都会回答…"
                        : "给群聊发消息，@ 成员指定回答…"
                  }
                  aria-label="群聊输入框"
                  aria-autocomplete="list"
                  aria-expanded={Boolean(mention)}
                  className="max-h-48 min-h-[28px] resize-none border-0 bg-transparent px-1 py-1 text-[14px] leading-6 shadow-none focus:ring-0"
                />
              </div>
              <div className="mt-1.5 flex items-start gap-2">
                <span className="min-w-0 flex-1 break-words pl-1 pt-1 text-[11px] leading-4 text-[var(--text-3)]">
                  Enter 发送 · Shift+Enter 换行 · {composerHint}
                </span>
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void submit()}
                  aria-label="发送"
                  title={mentionMode && !hasValidMention ? "请先 @ 一位成员" : "发送（Enter）"}
                  className="flex h-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] px-4 text-[12px] font-medium text-[var(--accent-text)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  发送
                </button>
              </div>
            </div>
            {composerError ? <div className="mt-1.5 break-words px-1 text-[11.5px] text-[var(--danger)]">{composerError}</div> : null}
          </div>
        </div>
      ) : null}

      {settingsOpen && room ? (
        <LocalRoomSettingsModal
          room={room}
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setView((current) => (current ? { ...current, room: next } : current));
            scheduleRefresh();
          }}
          onDeleted={() => {
            setSettingsOpen(false);
            if (embedded && onExit) onExit();
            else void navigate("/chats", { replace: true });
          }}
          onUpgrade={upgradeToSharedRoom}
        />
      ) : null}
    </PageLayout>
  );
}

function LocalMemberRow({ member, isDefault }: { member: RoomMemberView; isDefault: boolean }) {
  const available = member.bot?.available !== false;
  return (
    <div className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-[var(--surface-2)]">
      <Avatar
        name={member.nickname}
        seed={member.botId}
        src={asAvatar(member.bot?.avatar)}
        size={28}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 truncate text-[12.5px] text-[var(--text-1)]">
          <span className="truncate">{member.nickname}</span>
          {isDefault ? <Badge tone="brand">默认</Badge> : null}
          {!available ? <Badge tone="warning">不可用</Badge> : null}
        </div>
        <div className="truncate text-[11px] text-[var(--text-3)]">
          {member.bot?.purpose || member.bot?.name || "群成员"}
        </div>
      </div>
    </div>
  );
}

function LocalTimelineItem({
  item,
  room,
  now,
  onStop,
  onRetry,
  onResolve,
  onWake,
}: {
  item: RoomTimelineItemView;
  room: RoomView;
  now: number;
  onStop: (turnId: string) => void;
  onRetry: (turnId: string) => void;
  onResolve: (id: string, approved: boolean) => Promise<void>;
  onWake: (rootId: string, botId: string, nickname: string) => void;
}) {
  if (item.kind === "notice") {
    if (!item.notice) return null;
    return (
      <div className="flex min-w-0 items-center justify-center" role="separator">
        <span className="max-w-full break-words rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-center text-[11px] text-[var(--text-3)]">
          {item.notice.text}
        </span>
      </div>
    );
  }
  if (!item.root) return null;
  const post = item.root.root;
  const replies = item.root.replies;
  const mentionLabels = ["所有人", ...room.members.map((member) => member.nickname)];

  return (
    <section className="min-w-0">
      <div className="my-2 flex justify-center">
        <span className="rounded-full bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] px-2 py-0.5 text-[10.5px] text-[var(--text-3)]">
          {hhmm(post.createdAt)}
        </span>
      </div>
      <div className="flex min-w-0 justify-end" data-message-own="true">
        <div className="flex min-w-0 max-w-[88%] items-start justify-end gap-2 sm:max-w-[78%]">
          <div className="flex min-w-0 flex-col items-end">
            <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-[var(--text-3)]">
              <span>我</span>
              <span>{hhmm(post.createdAt)}</span>
            </div>
            <div
              data-message-bubble="true"
              className="local-own-bubble min-w-0 rounded-2xl rounded-tr-sm bg-[var(--accent)] px-3 py-2 text-[13px] leading-5 text-[var(--accent-text)] shadow-[var(--shadow-1)]"
            >
              <MentionText
                text={post.text}
                labels={mentionLabels}
                className="text-[13px] leading-5 text-inherit"
              />
              {post.attachments && post.attachments.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {post.attachments.map((attachment) => (
                    <a
                      key={attachment.id}
                      href={api.roomAttachmentUrl(room.id, attachment.path)}
                      target="_blank"
                      rel="noreferrer"
                      className="max-w-full break-all rounded-lg bg-[color-mix(in_srgb,var(--accent-text)_16%,transparent)] px-2 py-1 text-[11.5px] text-inherit underline-offset-2 hover:underline"
                    >
                      {attachment.name}
                    </a>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <Avatar name="我" seed="local-room-me" size={28} className="mt-[18px] shrink-0" />
        </div>
      </div>

      {post.turns.length > 0 || replies.length > 0 ? (
        <div className="mt-3 flex min-w-0 flex-col gap-3">
          {post.turns.map((turn) => (
            <LocalTurnItem
              key={turn.id}
              turn={turn}
              rootId={post.id}
              room={room}
              now={now}
              onStop={onStop}
              onRetry={onRetry}
              onResolve={onResolve}
              onWake={onWake}
            />
          ))}
          {replies.map((reply) => {
            const senderName = reply.author.kind === "bot" ? reply.author.nickname : "成员";
            return (
              <div key={reply.id} className="flex min-w-0 items-start gap-2" data-message-own="false">
                <Avatar
                  name={senderName}
                  seed={reply.author.kind === "bot" ? reply.author.botId : reply.id}
                  size={28}
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                    <span className="min-w-0 truncate text-[12.5px] font-semibold text-[var(--text-1)]">
                      {senderName}
                    </span>
                    <span>{hhmm(reply.createdAt)}</span>
                  </div>
                  <div
                    data-message-bubble="true"
                    className="inline-block max-w-[92%] min-w-0 rounded-2xl rounded-tl-md border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2 text-[13px] leading-5 text-[var(--text-1)] shadow-[var(--shadow-1)]"
                  >
                    <MarkdownBody text={reply.text} className="text-[13px] leading-5" />
                  </div>
                  {reply.turns.length > 0 ? (
                    <div className="mt-2 flex min-w-0 flex-col gap-3">
                      {reply.turns.map((turn) => (
                        <LocalTurnItem
                          key={turn.id}
                          turn={turn}
                          rootId={post.id}
                          room={room}
                          now={now}
                          onStop={onStop}
                          onRetry={onRetry}
                          onResolve={onResolve}
                          onWake={onWake}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function LocalTurnItem({
  turn,
  rootId,
  room,
  now,
  onStop,
  onRetry,
  onResolve,
  onWake,
}: {
  turn: RoomTurnView;
  rootId: string;
  room: RoomView;
  now: number;
  onStop: (turnId: string) => void;
  onRetry: (turnId: string) => void;
  onResolve: (id: string, approved: boolean) => Promise<void>;
  onWake: (rootId: string, botId: string, nickname: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const member = room.members.find((item) => item.botId === turn.botId);
  const elapsedMs = turn.status === "queued" ? 0 : (turn.endedAt ?? now) - (turn.startedAt ?? turn.queuedAt);
  const runningTools = turn.tools.filter((tool) => tool.state === "running");
  const currentTool = runningTools[runningTools.length - 1] ?? turn.tools[turn.tools.length - 1];
  const showBodyText =
    Boolean(turn.text) &&
    (turn.status === "done" || turn.status === "stopped" || (turn.status === "failed" && turn.partial));

  if (turn.status === "queued") {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-0.5 text-[11.5px] text-[var(--text-3)]">
        <Avatar name={turn.nickname} seed={turn.botId} src={asAvatar(member?.bot?.avatar)} size={22} />
        <span className="min-w-0 break-words font-semibold text-[var(--text-2)]">{turn.nickname}</span>
        <span>{triggerLabel(turn)}</span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border border-dashed border-[var(--accent)]" />
          {turn.queueReason || "排队中"}
        </span>
        <button
          type="button"
          onClick={() => onStop(turn.id)}
          className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
        >
          取消
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 items-start gap-2" data-message-own="false">
      <Avatar
        name={turn.nickname}
        seed={turn.botId}
        src={asAvatar(member?.bot?.avatar)}
        size={28}
        className="mt-0.5 shrink-0"
      />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-3)]">
          <span className="min-w-0 break-words text-[12.5px] font-semibold text-[var(--text-1)]">
            {turn.nickname}
          </span>
          <span className="text-[10.5px]">{triggerLabel(turn)}</span>
          {turn.status === "running" ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--accent)]">
              <span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-[var(--accent)] border-t-transparent" />
              处理中 {clock(elapsedMs)}
            </span>
          ) : turn.status === "waiting_approval" ? (
            <span className="inline-flex items-center gap-1 text-amber-700">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
              等待批准
            </span>
          ) : turn.status === "done" ? (
            <span className="text-[10.5px]">
              {turn.tools.length > 0 ? `已处理 ${durationText(elapsedMs)} · ${turn.tools.length} 个步骤` : usedTimeText(elapsedMs)}
            </span>
          ) : turn.status === "stopped" ? (
            <span className="text-[10.5px]">已停止 · {durationText(elapsedMs)}</span>
          ) : turn.status === "cancelled" ? (
            <span className="text-[10.5px]">已取消</span>
          ) : turn.status === "failed" || turn.status === "interrupted" ? (
            <span className="text-[10.5px] text-amber-700">执行失败</span>
          ) : null}

          <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
            {turn.tools.length > 0 ? (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-expanded={expanded}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
              >
                {expanded ? "收起步骤" : `步骤 ${turn.tools.length}`}
                <ChevronDown size={10} className={expanded ? "rotate-180" : ""} />
              </button>
            ) : null}
            {turn.status === "running" || turn.status === "waiting_approval" ? (
              <button
                type="button"
                onClick={() => onStop(turn.id)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-2)] transition hover:bg-rose-50 hover:text-rose-700"
              >
                <Square size={9} />
                停止
              </button>
            ) : null}
          </span>
        </div>

        {turn.status === "running" || showBodyText ? (
          <div
            data-message-bubble="true"
            className="inline-block max-w-[92%] min-w-0 rounded-2xl rounded-tl-md border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2 text-[13px] leading-5 text-[var(--text-1)] shadow-[var(--shadow-1)]"
          >
            {turn.status === "running" ? (
              <div className="flex items-center gap-2 text-[12px] text-[var(--text-3)]">
                <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-[var(--accent)] border-t-transparent" />
                {currentTool
                  ? currentTool.state === "running"
                    ? `正在${friendlyTool(currentTool.name)}…`
                    : `已${friendlyTool(currentTool.name)}`
                  : "正在思考…"}
              </div>
            ) : null}
            {showBodyText ? (
              <MarkdownBody
                text={turn.text}
                streaming={false}
                className={
                  "text-[13px] leading-5 " +
                  (turn.status === "stopped" || (turn.status === "failed" && turn.partial) ? "opacity-70" : "")
                }
              />
            ) : null}
            {turn.status === "stopped" ? (
              <div className="mt-1 text-[11px] text-[var(--text-3)]">已停止，不再继续接龙</div>
            ) : null}
          </div>
        ) : null}

        {turn.approval ? (
          <div className="mt-1.5">
            <LocalApprovalCard approval={turn.approval} now={now} onResolve={onResolve} />
          </div>
        ) : null}

        {turn.tools.length > 0 && expanded ? (
          <div className="mt-1.5 max-w-[92%] space-y-1 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-2">
            {turn.tools.map((tool) => (
              <div key={tool.callId} className="flex items-start gap-2 text-[11.5px] leading-5">
                <span
                  className={
                    "mt-1 h-2 w-2 shrink-0 rounded-full " +
                    (tool.state === "running"
                      ? "animate-pulse bg-[var(--accent)]"
                      : tool.state === "error"
                        ? "bg-rose-500"
                        : "bg-emerald-500")
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[var(--text-2)]">
                    {friendlyTool(tool.name)}
                    {tool.state === "running" ? " · 执行中" : tool.state === "error" ? " · 失败" : ""}
                  </div>
                  {tool.preview ? (
                    <div className="break-words text-[var(--text-3)]">{tool.preview.slice(0, 180)}</div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {turn.status === "failed" || turn.status === "interrupted" ? (
          <div className="mt-1.5 max-w-[92%] rounded-xl border border-rose-200 bg-rose-50/70 px-3 py-2 text-[12px] text-rose-800">
            <div className="flex flex-wrap items-start gap-2">
              <span className="min-w-0 flex-1 break-words">
                {turn.errorMessage || "执行失败"}
                {turn.errorCode && turn.errorCode !== "EXECUTION_FAILED" ? (
                  <span className="ml-1 text-[10.5px] text-rose-500">({turn.errorCode})</span>
                ) : null}
              </span>
              {turn.canRetry ? (
                <Button
                  size="xs"
                  variant="secondary"
                  icon={<RotateCcw size={11} />}
                  className="border-rose-300 text-rose-700"
                  onClick={() => onRetry(turn.id)}
                >
                  重试
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {turn.handoffs && turn.handoffs.some((handoff) => handoff.outcome !== "queued") ? (
          <div className="mt-1.5 space-y-1">
            {turn.handoffs
              .filter((handoff) => handoff.outcome !== "queued")
              .map((handoff) => (
                <LocalHandoffRow
                  key={`${handoff.botId}:${handoff.outcome}`}
                  handoff={handoff}
                  onWake={() => onWake(rootId, handoff.botId, handoff.nickname)}
                />
              ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
function LocalHandoffRow({ handoff, onWake }: { handoff: RoomHandoffView; onWake: () => void }) {
  const blocked = handoff.outcome === "blocked";
  const reason = blocked
    ? "已达自动接龙上限"
    : handoff.reason === "stopped"
      ? "该发言已停止"
      : "成员当前不可用";
  return (
    <div className={`flex flex-wrap items-center gap-2 text-[11.5px] ${blocked ? "text-amber-700" : "text-[var(--text-3)]"}`}>
      <span>
        @{handoff.nickname} 未自动唤醒：{reason}
      </span>
      {blocked ? (
        <button
          type="button"
          onClick={onWake}
          className="rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100"
        >
          手动唤醒
        </button>
      ) : null}
    </div>
  );
}

function LocalApprovalCard({
  approval,
  now,
  onResolve,
}: {
  approval: RoomApprovalView;
  now: number;
  onResolve: (id: string, approved: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const remaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
  const remainingText =
    remaining <= 0
      ? "即将自动拒绝"
      : remaining >= 60
        ? `${Math.ceil(remaining / 60)} 分钟内自动拒绝`
        : `${remaining} 秒后自动拒绝`;

  const handle = async (approved: boolean): Promise<void> => {
    if (busy) return;
    setBusy(approved ? "approve" : "reject");
    try {
      await onResolve(approval.id, approved);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-2 rounded-xl border border-amber-300/70 bg-[var(--surface-1)] p-3">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[12px] font-bold text-white">
          !
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[var(--text-1)]">
            需要你批准：{friendlyTool(approval.tool)}
          </div>
          {approval.risk ? (
            <div className="mt-0.5 text-[11.5px] text-amber-700">风险：{approval.risk}</div>
          ) : null}
          <pre className="thin-scroll mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-2 font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
            {approval.input || "{}"}
          </pre>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-[var(--text-3)]">{remainingText}</span>
            <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              <Button size="xs" variant="secondary" disabled={Boolean(busy)} onClick={() => void handle(false)}>
                {busy === "reject" ? "正在拒绝…" : "拒绝"}
              </Button>
              <Button size="xs" variant="primary" loading={busy === "approve"} disabled={Boolean(busy)} onClick={() => void handle(true)}>
                批准并继续
              </Button>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

