import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type {
  BotSummary,
  ConversationSnapshot,
  ServerEvent,
  SettingsView,
  ToolView,
  TurnView,
  WebMeta,
} from "@hl/web/protocol";
import { api, ApiError, openConversationStream } from "../core/index.ts";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileTextIcon,
  FolderIcon,
  ListChecksIcon,
  LockIcon,
  LogOutIcon,
  MenuIcon,
  MessageSquareIcon,
  SettingsIcon,
  SparkleIcon,
  StopIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
} from "./icons.tsx";

type Connection = "connecting" | "open" | "reconnecting";

type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];
type PendingSend = { clientTurnId: string; input: string };

export function App() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [active, setActive] = useState<TurnView | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [pinned, setPinned] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [modelDraft, setModelDraft] = useState("");
  const [workspaceDraft, setWorkspaceDraft] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const botId = bots[0]?.id ?? "main";

  const applySnapshot = useCallback((snap: ConversationSnapshot) => {
    setSnapshot(snap);
    setActive(snap.activeTurn);
    lastSeqRef.current = snap.lastSeq;
    epochRef.current = snap.epoch;
  }, []);

  const refreshSnapshot = useCallback(async () => {
    try {
      const snap = await api.conversation(botId, 50);
      applySnapshot(snap);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, [applySnapshot, botId]);

  const loadInitial = useCallback(async () => {
    setError(null);
    try {
      const [nextMeta, nextBots] = await Promise.all([api.meta(), api.bots()]);
      setMeta(nextMeta);
      setBots(nextBots);
      const snap = await api.conversation(nextBots[0]?.id ?? "main");
      applySnapshot(snap);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, [applySnapshot]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (!botId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    function scheduleResync(): void {
      if (cancelled) return;
      setConnection("reconnecting");
      stop?.();
      stop = null;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        void resync();
      }, 1200);
    }

    function connect(): void {
      stop?.();
      stop = openConversationStream(botId, lastSeqRef.current, {
        onOpen: () => {
          if (!cancelled) setConnection("open");
        },
        onEvent: (event) => {
          if (!cancelled) handleEvent(event);
        },
        onError: () => {
          scheduleResync();
        },
      });
    }

    async function resync(): Promise<void> {
      if (cancelled) return;
      try {
        const snap = await api.conversation(botId, 50);
        if (cancelled) return;
        applySnapshot(snap);
        connect();
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
          return;
        }
        scheduleResync();
      }
    }

    function handleEvent(event: ServerEvent): void {
      if (event.type === "conversation") {
        if (epochRef.current && event.epoch !== epochRef.current) {
          void resync();
          return;
        }
        epochRef.current = event.epoch;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.lastSeq);
        setSnapshot((current) =>
          current
            ? {
                ...current,
                conversation: event.conversation,
                activeTurn: event.activeTurn,
                lastSeq: event.lastSeq,
                epoch: event.epoch,
              }
            : current,
        );
        setActive(event.activeTurn);
        if (event.activeTurn) {
          pendingRef.current = null;
          setSending(false);
        }
        return;
      }

      if (event.type === "turn.start") {
        pendingRef.current = null;
        setSending(false);
        setActive((current) => {
          if (current && current.id === event.turnId) return current;
          return {
            id: event.turnId,
            botId: "main",
            clientTurnId: event.clientTurnId,
            status: "running",
            startedAt: event.ts,
            user: {
              id: "user-" + event.turnId,
              role: "user",
              content: event.userContent,
              createdAt: event.ts,
            },
            assistant: {
              id: "assistant-" + event.turnId,
              role: "assistant",
              content: "",
              thinking: "",
              deliveryStatus: "streaming",
              createdAt: event.ts,
            },
            tools: [],
          };
        });
        return;
      }

      if (event.type === "run") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive((current) => (current ? applyRun(current, event.event) : current));
        return;
      }

      if (event.type === "turn.end") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive(null);
        setSending(false);
        setStopping(false);
        pendingRef.current = null;
        void refreshSnapshot();
      }
    }

    setConnection("connecting");
    setSnapshot(null);
    setActive(null);
    setPinned(true);
    void resync();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [botId, authRequired, applySnapshot, refreshSnapshot]);

  useEffect(() => {
    if (!pinned) return;
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [pinned, active?.assistant?.content, snapshot?.turns.length, active?.tools.length]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

  function scrollToBottom(): void {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
    setPinned(true);
  }

  useEffect(() => {
    if (authRequired) return;
    const onFocus = (): void => {
      void api
        .conversation(botId)
        .then(applySnapshot)
        .catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [authRequired, botId, applySnapshot]);

  async function postTurn(pending: PendingSend): Promise<void> {
    if (!botId) return;
    setSending(true);
    setError(null);
    try {
      await api.startTurn(botId, pending.input, pending.clientTurnId);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (
        caught instanceof ApiError &&
        (caught.code === "TURN_INTERRUPTED" || caught.code === "TURN_FAILED")
      ) {
        pendingRef.current = null;
        setActive(null);
        setSending(false);
        setInput(pending.input);
        setError(caught.message);
        return;
      }
      if (caught instanceof ApiError && caught.code === "TURN_BUSY") {
        pendingRef.current = null;
        setActive(null);
        setSending(false);
        setError("Bot 正在处理上一条消息");
        return;
      }
      setSending(false);
      setError("发送失败，可点击重试（会复用同一个 clientTurnId）");
    }
  }

  async function send(): Promise<void> {
    const text = input.trim();
    if (!text || !botId || active || sending) return;
    const clientTurnId = newClientTurnId();
    const pending: PendingSend = { clientTurnId, input: text };
    pendingRef.current = pending;
    setInput("");
    setActive(pendingTurn(clientTurnId, text));
    await postTurn(pending);
  }

  async function retry(): Promise<void> {
    const pending = pendingRef.current;
    if (!pending || !botId) return;
    setActive(pendingTurn(pending.clientTurnId, pending.input));
    await postTurn(pending);
  }

  async function stop(): Promise<void> {
    if (!botId || !active || stopping) return;
    setStopping(true);
    try {
      await api.cancel(botId);
    } catch (caught) {
      setStopping(false);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function openSettings(): Promise<void> {
    setDrawerOpen(false);
    setSettingsOpen(true);
    setSettingsError(null);
    setModelDraft(meta?.model ?? "");
    try {
      const view = await api.settings();
      setSettings(view);
      setModelDraft(view.model);
      setWorkspaceDraft(view.workspace);
    } catch (caught) {
      setSettingsError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function saveSettings(patch: { model?: string; workspace?: string }): Promise<void> {
    if (savingSettings) return;
    setSavingSettings(true);
    setSettingsError(null);
    try {
      const updated = await api.updateSettings(patch);
      setSettings(updated);
      setModelDraft(updated.model);
      setWorkspaceDraft(updated.workspace);
      setMeta((current) => (current ? { ...current, model: updated.model } : current));
    } catch (caught) {
      setSettingsError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSavingSettings(false);
    }
  }

  async function logout(): Promise<void> {
    await api.logout().catch(() => undefined);
    setAuthRequired(true);
    setSettingsOpen(false);
  }

  if (authRequired) {
    return (
      <AuthRequired
        onRetry={() => {
          setAuthRequired(false);
          void loadInitial();
        }}
      />
    );
  }

  if (!meta || bots.length === 0) {
    return <BootScreen />;
  }

  const bot = bots[0];
  const turns = snapshot?.turns ?? [];

  return (
    <div className="app-shell relative flex h-[100dvh] w-full overflow-hidden text-zinc-100">
      {drawerOpen ? (
        <button
          type="button"
          aria-label="关闭侧栏"
          onClick={() => setDrawerOpen(false)}
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm md:hidden"
        />
      ) : null}

      <aside
        className={
          "fixed inset-y-0 left-0 z-40 flex w-[286px] shrink-0 flex-col border-r border-white/[0.06] bg-[#0a0b0f]/95 backdrop-blur-2xl transition-transform duration-300 ease-out md:static md:z-auto md:translate-x-0 md:bg-[#0a0b0f]/70 " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full")
        }
      >
        <div className="flex items-center gap-3 px-4 pb-4 pt-5">
          <div className="bot-orb flex h-9 w-9 items-center justify-center rounded-xl text-[11px] font-semibold">
            hl
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold tracking-tight">hl</div>
            <div className="text-[10px] tracking-[0.16em] text-zinc-600">AGENT WORKSPACE</div>
          </div>
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200 md:hidden"
            aria-label="关闭侧栏"
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className="px-3">
          <div className="mb-2 flex items-center justify-between px-2">
            <span className="text-[10px] font-medium tracking-[0.18em] text-zinc-600">BOTS</span>
            <span className="rounded-full border border-white/[0.06] bg-white/[0.03] px-1.5 py-0.5 text-[9px] text-zinc-500">
              {bots.length}
            </span>
          </div>
          {bots.map((item) => (
            <div
              key={item.id}
              aria-current={item.kind === "main" ? "true" : undefined}
              className="relative overflow-hidden rounded-2xl border border-white/[0.08] bg-white/[0.035] p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
            >
              <span className="absolute inset-y-4 left-0 w-px bg-gradient-to-b from-violet-400/80 via-cyan-300/60 to-transparent" />
              <div className="flex items-center gap-2.5">
                <div className="relative">
                  <div className="bot-orb flex h-8 w-8 items-center justify-center rounded-full text-[10px] font-semibold">
                    {initials(item.name)}
                  </div>
                  <span
                    className={
                      "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#0a0b0f] " +
                      runtimeDot(item.runtime)
                    }
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium">{item.name}</span>
                    <span className="rounded border border-white/[0.06] px-1 py-px text-[8px] uppercase tracking-wider text-zinc-600">
                      {item.kind}
                    </span>
                  </div>
                  <div className="truncate text-[10px] text-zinc-500">
                    {statusLabel(item.runtime)} · {item.purpose ?? item.roleId}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-2 text-[9px] text-zinc-600">
                <span className="flex items-center gap-1">
                  最近活跃 {formatRelativeTime(item.lastActiveAt)}
                </span>
                {item.unread > 0 ? (
                  <span className="ml-auto rounded-full bg-cyan-400/10 px-1.5 py-0.5 text-cyan-300">
                    {item.unread} 未读
                  </span>
                ) : null}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-5 flex min-h-0 flex-1 flex-col px-3">
          <div className="mb-2 px-2 text-[10px] font-medium tracking-[0.18em] text-zinc-600">
            THREAD
          </div>
          <div className="relative overflow-hidden rounded-2xl border border-white/[0.08] bg-white/[0.04] p-3">
            <span className="absolute bottom-4 left-0 top-4 w-px bg-gradient-to-b from-cyan-300/70 to-transparent" />
            <div className="flex items-start gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-cyan-300/80">
                <MessageSquareIcon size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] font-medium text-zinc-200">持续对话</span>
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/80" />
                </div>
                <p className="mt-1 text-[10px] leading-4 text-zinc-500">
                  长期保留；上下文超限时自动摘要，不新建会话。
                </p>
              </div>
            </div>
            <div className="mt-3 flex items-center justify-between rounded-lg border border-white/[0.05] bg-black/20 px-2 py-1.5 text-[9px] text-zinc-600">
              <span>和 {bot.name} 的同一个线程</span>
              <span>{turns.length} 轮</span>
            </div>
          </div>
          <div className="mt-auto px-2 pb-1 pt-4 text-[9px] leading-4 text-zinc-600">
            记忆由 Bot 自己维护；关闭页面不会中断这条线程。
          </div>
        </div>

        <div className="border-t border-white/[0.06] px-3 py-3">
          <button
            type="button"
            onClick={() => void openSettings()}
            className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-white/[0.05]"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.06] bg-white/[0.03] text-zinc-500">
              <SettingsIcon size={14} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[11px] text-zinc-300">{meta.model}</span>
              <span className="block text-[9px] text-zinc-600">模型与设置</span>
            </span>
            <span className="text-[9px] text-zinc-600">›</span>
          </button>
          <p className="mt-1 px-2 text-[9px] leading-4 text-zinc-600">
            Prompt 与工具结果会发送给模型供应商
          </p>
        </div>
      </aside>

      <main className="relative flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center gap-3 border-b border-white/[0.06] bg-[#08090c]/60 px-3 backdrop-blur-xl sm:px-6">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100 md:hidden"
            aria-label="打开侧栏"
          >
            <MenuIcon size={17} />
          </button>

          <div className="relative shrink-0">
            <div className="bot-orb flex h-9 w-9 items-center justify-center rounded-full text-[10px] font-semibold">
              {initials(bot.name)}
            </div>
            <span
              className={
                "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#08090c] " +
                runtimeDot(bot.runtime)
              }
            />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[14px] font-semibold tracking-tight">{bot.name}</h1>
              <span className={"status-pill " + statusPillClass(bot.runtime)}>
                {statusLabel(bot.runtime)}
              </span>
            </div>
            <p className="truncate text-[10px] text-zinc-500">
              持续对话 · {bot.purpose ?? bot.roleId}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-full border border-white/[0.06] bg-white/[0.02] px-2 py-1 text-[9px] text-zinc-500 sm:flex">
              <span className={"h-1.5 w-1.5 rounded-full " + connectionDot(connection)} />
              {connectionLabel(connection)}
            </span>
            <button
              type="button"
              onClick={() => void openSettings()}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.08] md:hidden"
              aria-label="设置"
            >
              <SettingsIcon size={15} />
            </button>
          </div>
        </header>

        {error ? (
          <div className="px-3 pt-3 sm:px-6">
            <div className="flex items-center gap-3 rounded-xl border border-rose-400/15 bg-rose-500/[0.07] px-3 py-2 text-[11px] text-rose-200/90">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400" />
              <span className="min-w-0 flex-1 truncate">{error}</span>
              {pendingRef.current ? (
                <button
                  type="button"
                  onClick={() => void retry()}
                  className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[10px] hover:bg-rose-500/10"
                >
                  重试发送
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[10px] hover:bg-rose-500/10"
                >
                  关闭
                </button>
              )}
            </div>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
            }}
            className="chat-scroll h-full overflow-y-auto"
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 px-4 pb-10 pt-8 sm:px-6">
              {turns.length === 0 && !active ? (
                <EmptyState bot={bot} onPrompt={(text) => setInput(text)} />
              ) : null}
              {turns.map((turn) => (
                <TurnBlock key={turn.id} turn={turn} botId={botId} />
              ))}
              {active ? (
                <TurnBlock turn={active} botId={botId} active onStop={() => void stop()} />
              ) : null}
            </div>
          </div>

          {!pinned ? (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/10 bg-[#14161c]/90 px-3 py-1.5 text-[10px] text-zinc-300 shadow-xl backdrop-blur transition hover:border-white/20 hover:text-white"
            >
              <ArrowDownIcon size={12} />
              回到底部
            </button>
          ) : null}
        </div>

        <div className="shrink-0 border-t border-white/[0.05] bg-[#07080a]/80 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-3 backdrop-blur-xl sm:px-6">
          <div className="mx-auto w-full max-w-3xl">
            <div className="composer-shell rounded-[22px] p-px">
              <div className="rounded-[21px] bg-[#0e1015]">
                <textarea
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={2}
                  placeholder={"给 " + bot.name + " 发消息…"}
                  className="max-h-48 min-h-[54px] w-full resize-none bg-transparent px-4 pt-3.5 text-[14px] leading-6 text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
                />
                <div className="flex items-center gap-2 px-2.5 pb-2.5">
                  <span className="hidden items-center gap-1 rounded-full border border-white/[0.06] bg-white/[0.02] px-2 py-1 text-[9px] text-zinc-500 sm:flex">
                    <SparkleIcon size={10} className="text-violet-300/70" />
                    {meta.model}
                  </span>
                  <span className="hidden text-[9px] text-zinc-600 sm:inline">
                    Enter 发送 · Shift+Enter 换行
                  </span>
                  <div className="ml-auto flex items-center gap-1.5">
                    {active ? (
                      <button
                        type="button"
                        onClick={() => void stop()}
                        disabled={stopping}
                        className="flex h-9 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 text-[11px] text-zinc-300 transition hover:bg-white/[0.08] disabled:opacity-50"
                      >
                        <StopIcon size={10} className="text-rose-400" />
                        {stopping ? "停止中" : "停止"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void send()}
                        disabled={!input.trim() || sending}
                        className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-black transition hover:scale-[1.04] disabled:cursor-not-allowed disabled:opacity-30"
                        aria-label="发送"
                      >
                        <ArrowUpIcon size={16} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-2 flex items-center justify-between px-1 text-[9px] text-zinc-600">
              <span className="flex items-center gap-1">
                <LockIcon size={10} />
                数据仅发送给配置的模型供应商
              </span>
              <span>{meta.apiVersion ? "api v" + meta.apiVersion : ""}</span>
            </div>
          </div>
        </div>
      </main>

      {settingsOpen ? (
        <SettingsDialog
          view={settings}
          meta={meta}
          draft={modelDraft}
          workspace={workspaceDraft}
          saving={savingSettings}
          error={settingsError}
          onDraft={setModelDraft}
          onWorkspace={setWorkspaceDraft}
          onSaveModel={() => void saveSettings({ model: modelDraft })}
          onSaveWorkspace={() => void saveSettings({ workspace: workspaceDraft })}
          onClose={() => setSettingsOpen(false)}
          onLogout={() => void logout()}
        />
      ) : null}
    </div>
  );
}

function SettingsDialog({
  view,
  meta,
  draft,
  workspace,
  saving,
  error,
  onDraft,
  onWorkspace,
  onSaveModel,
  onSaveWorkspace,
  onClose,
  onLogout,
}: {
  view: SettingsView | null;
  meta: WebMeta;
  draft: string;
  workspace: string;
  saving: boolean;
  error: string | null;
  onDraft: (value: string) => void;
  onWorkspace: (value: string) => void;
  onSaveModel: () => void;
  onSaveWorkspace: () => void;
  onClose: () => void;
  onLogout: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <button
        type="button"
        aria-label="关闭设置"
        onClick={onClose}
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        className="relative max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-3xl border border-white/[0.08] bg-[#0c0e13] p-5 shadow-[0_40px_120px_-24px_rgba(0,0,0,0.9)]"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-400">
            <SettingsIcon size={17} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold tracking-tight text-zinc-100">设置</h2>
            <p className="mt-0.5 text-[10px] text-zinc-500">模型、运行信息与本机连接</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200"
            aria-label="关闭"
          >
            <XIcon size={15} />
          </button>
        </div>

        <div className="mt-5 space-y-4">
          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <label
              htmlFor="model-input"
              className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500"
            >
              模型
            </label>
            <div className="mt-2 flex gap-2">
              <input
                id="model-input"
                value={draft}
                onChange={(event) => onDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    onSaveModel();
                  }
                }}
                spellCheck={false}
                placeholder={ meta.model }
                className="h-9 min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/25 px-3 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
              />
              <button
                type="button"
                onClick={onSaveModel}
                disabled={saving || !draft.trim()}
                className="h-9 shrink-0 rounded-lg bg-white px-3 text-[11px] font-medium text-black transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? "保存中" : "保存"}
              </button>
            </div>
            <p className="mt-2 text-[9px] leading-4 text-zinc-600">
              供应商 {view?.provider ?? "deepseek"} · 保存后对新 Turn 生效
            </p>
          </section>

          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <label
              htmlFor="workspace-input"
              className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500"
            >
              工作台目录
            </label>
            <div className="mt-2 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-600"
                />
                <input
                  id="workspace-input"
                  value={workspace}
                  onChange={(event) => onWorkspace(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      onSaveWorkspace();
                    }
                  }}
                  spellCheck={false}
                  placeholder="/path/to/workspace"
                  className="h-9 w-full min-w-0 rounded-lg border border-white/[0.08] bg-black/25 pl-9 pr-3 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={onSaveWorkspace}
                disabled={saving || !workspace.trim()}
                className="h-9 shrink-0 rounded-lg border border-white/10 px-3 text-[11px] text-zinc-300 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40"
              >
                保存
              </button>
            </div>
            <p className="mt-2 text-[9px] leading-4 text-zinc-600">
              每个 Bot 可以有自己的目录，多个 Bot 也可以指向同一个目录；只接受已存在的绝对路径。
            </p>
          </section>

          <section className="grid grid-cols-2 gap-2">
            <InfoTile label="供应商" value={view?.provider ?? "deepseek"} />
            <InfoTile label="上下文" value="自动摘要" />
            <InfoTile label="每轮步数" value={view ? String(view.maxSteps) : "…"} />
            <InfoTile label="工具上限" value={view ? String(view.maxToolCalls) : "…"} />
            <InfoTile label="API" value={"v" + meta.apiVersion} />
          </section>

          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.02] p-3.5">
            <div className="flex items-center gap-2 text-[11px] text-zinc-300">
              <SparkleIcon size={12} className="text-violet-300/70" />
              持续对话与自动摘要
            </div>
            <p className="mt-1.5 text-[10px] leading-5 text-zinc-500">
              每个 Bot 只有一条长期对话，不存在会话列表。完整交流日志会保存在 host；历史超过上下文预算时，最早轮次会被压缩成摘要，最近几轮保留原文。
            </p>
          </section>

          {error ? (
            <div className="rounded-xl border border-rose-400/15 bg-rose-500/[0.07] px-3 py-2 text-[10px] text-rose-200/90">
              {error}
            </div>
          ) : null}

          <section className="flex items-center justify-between rounded-2xl border border-white/[0.06] bg-white/[0.02] p-3.5">
            <div>
              <div className="text-[11px] text-zinc-300">本机认证</div>
              <p className="mt-0.5 text-[9px] text-zinc-600">退出后需要重新打开 bootstrap URL</p>
            </div>
            <button
              type="button"
              onClick={onLogout}
              className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[10px] text-zinc-400 transition hover:border-rose-400/30 hover:text-rose-300"
            >
              <LogOutIcon size={12} />
              退出
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}

function InfoTile({
  label,
  value,
  mono = false,
  wide = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  wide?: boolean;
}) {
  return (
    <div
      className={
        "rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 " +
        (wide ? "col-span-2" : "")
      }
    >
      <div className="text-[8px] uppercase tracking-[0.12em] text-zinc-600">{label}</div>
      <div
        className={
          "mt-0.5 truncate text-[10.5px] text-zinc-400 " + (mono ? "font-mono" : "")
        }
        title={value}
      >
        {value}
      </div>
    </div>
  );
}

function TurnBlock({
  turn,
  botId,
  active = false,
  onStop,
}: {
  turn: TurnView;
  botId: string;
  active?: boolean;
  onStop?: () => void;
}) {
  const assistant = turn.assistant;
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  const streaming = active || turn.status === "running";
  return (
    <article className="fade-in group flex flex-col gap-5">
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-[20px] rounded-br-[7px] border border-white/[0.07] bg-white/[0.055] px-4 py-2.5 text-[14px] leading-6 text-zinc-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          {turn.user.content}
        </div>
      </div>

      <div className="flex items-start gap-3">
        <div className="bot-orb mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold">
          hl
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-4 items-center gap-1.5 text-[10px] text-zinc-600">
            <span className="font-medium text-zinc-400">hl</span>
            <span className="text-zinc-700">·</span>
            <span>{formatClock(turn.startedAt)}</span>
            {assistant?.content ? (
              <CopyButton text={assistant.content} />
            ) : null}
          </div>

          {assistant?.thinking ? (
            <details className="think-box mb-3 rounded-xl border border-white/[0.06] bg-white/[0.02]">
              <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2 text-[10px] text-zinc-500 transition hover:text-zinc-300">
                <SparkleIcon size={11} className="text-violet-300/70" />
                <span>思考过程</span>
                <ChevronDownIcon size={11} className="think-chevron ml-auto" />
              </summary>
              <pre className="thin-scroll max-h-64 overflow-y-auto whitespace-pre-wrap break-words border-t border-white/[0.05] px-3 py-2.5 font-mono text-[10.5px] leading-5 text-zinc-500">
                {assistant.thinking}
              </pre>
            </details>
          ) : null}

          {assistant?.content ? (
            <div className="markdown text-[14px] leading-7 text-zinc-200">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
                components={{
                  a: ({ node: _node, ...props }) => (
                    <a {...props} target="_blank" rel="noreferrer noopener" />
                  ),
                }}
              >
                {assistant.content}
              </ReactMarkdown>
            </div>
          ) : streaming ? (
            <div className="flex items-center gap-2 py-1 text-[11px] text-zinc-500">
              <span className="typing-dots">
                <i />
                <i />
                <i />
              </span>
              <span className="pulse-soft">正在思考</span>
            </div>
          ) : null}

          {turn.tools.length > 0 ? (
            <div className="mt-3 space-y-1.5">
              {turn.tools.map((tool) => (
                <ToolCard key={tool.callId} tool={tool} botId={botId} />
              ))}
            </div>
          ) : null}

          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[9px] text-zinc-600">
            {assistant?.deliveryStatus ? (
              <span className={"delivery-chip " + deliveryClass(assistant.deliveryStatus)}>
                <span className="h-1 w-1 rounded-full bg-current" />
                {deliveryLabel(assistant.deliveryStatus)}
              </span>
            ) : null}
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-400/80" : "text-zinc-600"}>
                {failed ? turn.errorCode ?? turn.status : turn.status}
              </span>
            ) : null}
            {turn.usage ? (
              <span>
                {formatTokens(turn.usage.inputTokens)} in / {formatTokens(turn.usage.outputTokens)} out
              </span>
            ) : null}
            {turn.endedAt ? <span>{((turn.endedAt - turn.startedAt) / 1000).toFixed(1)}s</span> : null}
            {active && onStop ? (
              <button
                type="button"
                onClick={onStop}
                className="ml-auto rounded-full border border-white/[0.08] px-2 py-0.5 text-[9px] text-zinc-500 transition hover:border-white/20 hover:text-zinc-200"
              >
                停止本轮
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}

function ToolCard({ tool, botId }: { tool: ToolView; botId: string }) {
  const icon =
    tool.name === "bash" ? (
      <TerminalIcon size={12} />
    ) : tool.name === "read" || tool.name === "write" || tool.name === "edit" ? (
      <FileTextIcon size={12} />
    ) : (
      <WrenchIcon size={12} />
    );
  return (
    <div className="group/tool overflow-hidden rounded-xl border border-white/[0.06] bg-white/[0.02] transition hover:border-white/[0.12]">
      <div className="flex items-center gap-2 px-2.5 py-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.04] text-zinc-500">
          {icon}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] text-zinc-300">{tool.name}</span>
        {tool.summary ? (
          <span className="min-w-0 flex-1 truncate text-[10px] text-zinc-500">{tool.summary}</span>
        ) : (
          <span className="flex-1" />
        )}
        <span
          className={
            "h-1.5 w-1.5 shrink-0 rounded-full " +
            (tool.state === "running"
              ? "animate-pulse bg-cyan-400"
              : tool.state === "done"
                ? "bg-emerald-400/80"
                : "bg-rose-400")
          }
        />
        {tool.preview ? (
          <button
            type="button"
            onClick={() =>
              window.open(
                "/api/bots/" +
                  encodeURIComponent(botId) +
                  "/tools/" +
                  encodeURIComponent(tool.callId),
                "_blank",
                "noopener",
              )
            }
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-600 opacity-0 transition hover:bg-white/[0.06] hover:text-zinc-300 group-hover/tool:opacity-100"
            aria-label="打开完整输出"
            title="打开完整输出"
          >
            <ArrowUpRightIcon size={11} />
          </button>
        ) : null}
      </div>
      {tool.preview ? (
        <pre className="thin-scroll max-h-32 overflow-y-auto whitespace-pre-wrap break-words border-t border-white/[0.05] bg-black/20 px-3 py-2 font-mono text-[10px] leading-5 text-zinc-500">
          {tool.preview}
        </pre>
      ) : null}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        const clipboard = navigator.clipboard;
        if (!clipboard) return;
        void clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => undefined);
      }}
      className="ml-1 flex h-5 w-5 items-center justify-center rounded text-zinc-600 opacity-60 transition hover:bg-white/[0.05] hover:text-zinc-300 sm:opacity-0 sm:group-hover:opacity-100"
      aria-label="复制回复"
      title="复制回复"
    >
      {copied ? <CheckIcon size={11} className="text-emerald-400" /> : <CopyIcon size={11} />}
    </button>
  );
}

function EmptyState({ bot, onPrompt }: { bot: BotSummary; onPrompt: (text: string) => void }) {
  const prompts = [
    {
      icon: <TerminalIcon size={15} />,
      title: "看看这个项目",
      desc: "浏览目录与关键文件",
      prompt: "看看当前目录有什么",
    },
    {
      icon: <FileTextIcon size={15} />,
      title: "总结代码",
      desc: "快速理解一个仓库",
      prompt: "总结一下这个项目",
    },
    {
      icon: <ListChecksIcon size={15} />,
      title: "制定计划",
      desc: "把目标拆成步骤",
      prompt: "帮我写一个待办清单",
    },
    {
      icon: <SparkleIcon size={15} />,
      title: "随便聊聊",
      desc: "从一个问题开始",
      prompt: "你能帮我做什么？",
    },
  ];
  return (
    <div className="flex flex-col items-center px-1 pb-8 pt-8 text-center sm:pt-16">
      <div className="orb-halo">
        <div className="bot-orb flex h-16 w-16 items-center justify-center rounded-3xl text-lg font-semibold">
          {initials(bot.name)}
        </div>
      </div>
      <h2 className="mt-7 text-[26px] font-semibold leading-tight tracking-[-0.035em] text-zinc-100 sm:text-[30px]">
        今天想让 {bot.name} 做什么？
      </h2>
      <p className="mt-2.5 max-w-md text-[12.5px] leading-6 text-zinc-500">
        这是你和 {bot.name} 的持续对话。历史会自动压缩成摘要，不会因为上下文变长而从头开始。
      </p>

      <div className="mt-8 grid w-full max-w-2xl grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
        {prompts.map((item) => (
          <button
            key={item.title}
            type="button"
            onClick={() => onPrompt(item.prompt)}
            className="group flex items-start gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.025] p-3.5 text-left transition hover:-translate-y-0.5 hover:border-white/[0.16] hover:bg-white/[0.045]"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-zinc-500 transition group-hover:text-cyan-300">
              {item.icon}
            </span>
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium text-zinc-200">{item.title}</span>
              <span className="mt-0.5 block text-[10.5px] text-zinc-500">{item.desc}</span>
            </span>
          </button>
        ))}
      </div>

      <p className="mt-8 flex items-center gap-1.5 text-[10px] text-zinc-600">
        <LockIcon size={11} />
        prompt、工具参数与结果会发送给配置的模型供应商
      </p>
    </div>
  );
}

function AuthRequired({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 py-10 text-zinc-200">
      <div className="w-full max-w-md">
        <div className="orb-halo mx-auto">
          <div className="bot-orb flex h-14 w-14 items-center justify-center rounded-2xl text-base font-semibold">
            hl
          </div>
        </div>
        <div className="mt-7 rounded-3xl border border-white/[0.08] bg-white/[0.03] p-6 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.8)] backdrop-blur-xl">
          <div className="text-[9px] font-medium uppercase tracking-[0.22em] text-zinc-500">
            hl web
          </div>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-zinc-100">
            需要先完成本机认证
          </h1>
          <p className="mt-2.5 text-[12px] leading-6 text-zinc-500">
            hl-web 可以执行本机命令，所以默认不开放匿名访问。用终端里打印的 bootstrap
            URL 打开一次即可。
          </p>
          <ol className="mt-5 space-y-2.5 text-[11px] leading-5 text-zinc-500">
            <li className="flex gap-2.5">
              <span className="step-badge">1</span>
              在运行 <span className="font-mono text-zinc-300">hl-web</span> 的终端复制完整 URL
            </li>
            <li className="flex gap-2.5">
              <span className="step-badge">2</span>
              在浏览器打开一次，服务端会写入 HttpOnly cookie
            </li>
          </ol>
          <button
            type="button"
            onClick={onRetry}
            className="mt-6 w-full rounded-xl bg-white py-2.5 text-[13px] font-medium text-black transition hover:bg-zinc-200"
          >
            我已打开，重试
          </button>
          <p className="mt-3 text-center text-[9px] text-zinc-600">
            token 只能用一次，10 分钟内有效
          </p>
        </div>
      </div>
    </div>
  );
}

function BootScreen() {
  return (
    <div className="app-shell flex h-[100dvh] items-center justify-center text-zinc-400">
      <div className="flex flex-col items-center gap-4">
        <div className="bot-orb flex h-12 w-12 animate-pulse items-center justify-center rounded-2xl text-xs font-semibold">
          hl
        </div>
        <p className="text-[10px] tracking-[0.18em] text-zinc-600">正在连接 hl host…</p>
      </div>
    </div>
  );
}

function applyRun(turn: TurnView, event: RunPayload): TurnView {
  if (event.type === "text" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, content: (turn.assistant.content ?? "") + event.delta },
    };
  }
  if (event.type === "thinking" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, thinking: (turn.assistant.thinking ?? "") + event.delta },
    };
  }
  if (event.type === "tool_call") {
    return {
      ...turn,
      tools: [
        ...turn.tools,
        {
          callId: event.call.id,
          name: event.call.name,
          state: "running",
          summary: summarize(event.call.name, event.call.arguments),
        },
      ],
    };
  }
  if (event.type === "tool_result") {
    return {
      ...turn,
      tools: turn.tools.map((tool) =>
        tool.callId === event.call.id
          ? {
              ...tool,
              state: event.result.ok ? "done" : "error",
              preview: preview(event.result.content),
              errorCode: event.result.error?.code,
            }
          : tool,
      ),
    };
  }
  return turn;
}

function pendingTurn(clientTurnId: string, input: string): TurnView {
  const now = Date.now();
  return {
    id: "pending-" + clientTurnId,
    botId: "main",
    clientTurnId,
    status: "running",
    startedAt: now,
    user: {
      id: "pending-user-" + clientTurnId,
      role: "user",
      content: input,
      createdAt: now,
    },
    assistant: {
      id: "pending-assistant-" + clientTurnId,
      role: "assistant",
      content: "",
      thinking: "",
      deliveryStatus: "streaming",
      createdAt: now,
    },
    tools: [],
  };
}

function summarize(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      return parsed.command.replace(/\s+/g, " ").slice(0, 100);
    }
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).slice(0, 100);
    }
  } catch {
    return args.slice(0, 100);
  }
  return "";
}

function preview(content: string): string {
  return content.trim().split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

function newClientTurnId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && "randomUUID" in cryptoApi) return "ct-" + cryptoApi.randomUUID();
  return "ct-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

function initials(name: string): string {
  return name.trim().slice(0, 2) || "hl";
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + "M";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

function formatClock(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " 小时前";
  if (diff < 7 * 86_400_000) return Math.floor(diff / 86_400_000) + " 天前";
  return new Date(value).toLocaleDateString();
}

function runtimeDot(runtime: string): string {
  if (runtime === "running") return "bg-cyan-400";
  if (runtime === "waiting_input") return "bg-amber-400";
  if (runtime === "error") return "bg-rose-400";
  return "bg-zinc-500";
}

function statusLabel(runtime: string): string {
  if (runtime === "running") return "运行中";
  if (runtime === "waiting_input") return "等待输入";
  if (runtime === "error") return "异常";
  return "休眠";
}

function statusPillClass(runtime: string): string {
  if (runtime === "running") return "border-cyan-400/20 bg-cyan-400/[0.08] text-cyan-300";
  if (runtime === "waiting_input") return "border-amber-400/20 bg-amber-400/[0.08] text-amber-300";
  if (runtime === "error") return "border-rose-400/20 bg-rose-400/[0.08] text-rose-300";
  return "border-white/[0.08] bg-white/[0.03] text-zinc-500";
}

function connectionDot(connection: Connection): string {
  if (connection === "open") return "bg-emerald-400";
  if (connection === "reconnecting") return "bg-amber-400";
  return "bg-zinc-500";
}

function connectionLabel(connection: Connection): string {
  if (connection === "open") return "已连接";
  if (connection === "reconnecting") return "重连中";
  return "连接中";
}

function deliveryLabel(status: string): string {
  if (status === "streaming") return "流式中";
  if (status === "provisional") return "provisional";
  if (status === "pending") return "待送达";
  if (status === "delivered") return "已送达";
  if (status === "retrying") return "重试送达";
  if (status === "failed") return "送达失败";
  return status;
}

function deliveryClass(status: string): string {
  if (status === "provisional" || status === "delivered") {
    return "border-emerald-400/15 bg-emerald-400/[0.06] text-emerald-300/90";
  }
  if (status === "failed") return "border-rose-400/15 bg-rose-400/[0.06] text-rose-300/90";
  if (status === "retrying") return "border-amber-400/15 bg-amber-400/[0.06] text-amber-300/90";
  return "border-white/[0.08] bg-white/[0.03] text-zinc-500";
}
