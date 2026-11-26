import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type {
  BotSettingsView,
  BotSummary,
  ConversationSnapshot,
  ServerEvent,
  SettingsView,
  ToolView,
  TurnView,
  WebMeta,
} from "@hl/web/protocol";
import { api, ApiError, openConversationStream, openHostStream, type MemoryCommit } from "../core/index.ts";
import { BotAvatar } from "./bot-avatar.tsx";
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
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SettingsIcon,
  SparkleIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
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
  const [notice, setNotice] = useState<string | null>(null);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [authRequired, setAuthRequired] = useState(false);
  const [activeBotId, setActiveBotId] = useState<string>("main");
  const [creatingBot, setCreatingBot] = useState(false);
  const [newBotName, setNewBotName] = useState("");
  const [connection, setConnection] = useState<Connection>("connecting");
  const [pinned, setPinned] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botSettingsId, setBotSettingsId] = useState<string | null>(null);
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const botId = bots.some((entry) => entry.id === activeBotId)
    ? activeBotId
    : (bots[0]?.id ?? "main");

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
            botId,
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

  const refreshBots = useCallback(async () => {
    try {
      setBots(await api.bots());
    } catch {
      // 刷新失败静默，下次事件再试
    }
  }, []);

  /** host 级事件：多标签页/多 Bot 同步（Bot 列表刷新） */
  useEffect(() => {
    if (authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    function connect(): void {
      stop?.();
      stop = openHostStream({
        onEvent: (event) => {
          if (cancelled) return;
          if (event.type === "bot.changed" || event.type === "inbox.changed") {
            void refreshBots();
          }
        },
        onError: () => {
          if (cancelled) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(connect, 2000);
        },
      });
    }
    connect();
    return () => {
      cancelled = true;
      stop?.();
      if (timer) clearTimeout(timer);
    };
  }, [authRequired, refreshBots]);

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
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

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
      const result = await api.startTurn(botId, pending.input, pending.clientTurnId);
      if (result.deliveredTo && result.deliveredTo !== botId) {
        // @ 其他 Bot：影子 Turn 已在当前对话展示，回复完成后直接回填到这里
        const target = bots.find((entry) => entry.id === result.deliveredTo);
        setNotice(
          "已转发给 " + (target?.name ?? result.deliveredTo) + " · 它的回复会直接显示在这里",
        );
        void refreshBots();
      }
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
    setMention(null);
    setActive(pendingTurn(clientTurnId, text, botId));
    await postTurn(pending);
  }

  function onInputChange(value: string): void {
    setInput(value);
    const el = inputRef.current;
    const cursor = el ? (el.selectionStart ?? value.length) : value.length;
    const match = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, cursor));
    if (match) {
      setMention({
        query: match[1].toLowerCase(),
        start: match.index + match[0].length - 1 - match[1].length,
      });
      setMentionIndex(0);
    } else {
      setMention(null);
    }
  }

  /** @ 记号优先用 Bot 名字（无空白时）；名字带空格退回 id */
  function mentionToken(entry: BotSummary): string {
    return /\s/.test(entry.name) ? entry.id : entry.name;
  }

  function applyMention(target: BotSummary): void {
    if (!mention) return;
    const before = input.slice(0, mention.start);
    const after = input.slice(mention.start + 1 + mention.query.length);
    setInput(before + "@" + mentionToken(target) + " " + after);
    setMention(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function retry(): Promise<void> {
    const pending = pendingRef.current;
    if (!pending || !botId) return;
    setActive(pendingTurn(pending.clientTurnId, pending.input, botId));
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

  function openSettings(): void {
    setDrawerOpen(false);
    setSettingsOpen(true);
  }

  function openBotSettings(botSettingsBotId: string): void {
    setDrawerOpen(false);
    setBotSettingsId(botSettingsBotId);
  }

  function switchBot(nextBotId: string): void {
    if (nextBotId === botId) {
      setDrawerOpen(false);
      return;
    }
    // 换 Bot 即换对话：快照/序列/滚动状态全部重置（SSE effect 会自动重连）
    setActiveBotId(nextBotId);
    setDrawerOpen(false);
  }

  /** 设置保存后刷新 Bot 列表与 meta 中的默认模型 */
  const refreshAfterSettings = useCallback(async () => {
    try {
      const [nextMeta, nextBots] = await Promise.all([api.meta(), api.bots()]);
      setMeta(nextMeta);
      setBots(nextBots);
    } catch {
      // 设置弹窗内已展示错误；这里静默刷新
    }
  }, []);

  async function logout(): Promise<void> {
    await api.logout().catch(() => undefined);
    setAuthRequired(true);
    setSettingsOpen(false);
    setBotSettingsId(null);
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
  const mainBotEntry = bots.find((entry) => entry.id === "main") ?? null;
  const otherBots = bots.filter((entry) => entry.id !== "main");
  const mentionCandidates = mention
    ? bots
        .filter(
          (entry) =>
            entry.id !== botId &&
            (entry.name.toLowerCase().includes(mention.query) ||
              entry.id.toLowerCase().includes(mention.query)),
        )
        .slice(0, 6)
    : [];
  // 收缩仅作用于桌面侧栏；移动端抽屉打开时始终展开
  const rail = collapsed && !drawerOpen;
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
          "fixed inset-y-0 left-0 z-40 flex w-[286px] shrink-0 flex-col border-r border-white/[0.06] bg-[#0a0b0f]/95 backdrop-blur-2xl transition-all duration-300 ease-out md:static md:z-auto md:translate-x-0 md:bg-[#0a0b0f]/70 " +
          (rail ? "md:w-[60px]" : "md:w-[286px]") +
          " " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full")
        }
      >
        <div className="flex items-center gap-2 px-3 pb-4 pt-5">
          {!rail ? (
            <span className="min-w-0 flex-1 truncate text-[10px] font-medium tracking-[0.18em] text-zinc-600">
              BOTS
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200 md:flex"
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
          >
            {collapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
          </button>
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200 md:hidden"
            aria-label="关闭侧栏"
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className={"min-h-0 flex-1 overflow-y-auto " + (rail ? "px-2" : "px-3")}>
          {/* 主 Bot 固定在侧栏最上方 */}
          {mainBotEntry ? (
            rail ? (
              <button
                type="button"
                title={"主 Bot · " + mainBotEntry.name + " · " + statusLabel(mainBotEntry.runtime)}
                onClick={() => switchBot(mainBotEntry.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(mainBotEntry.id);
                }}
                className="relative mx-auto mb-1 flex h-10 w-10 items-center justify-center rounded-2xl border border-cyan-400/25 bg-cyan-400/[0.06]"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar name={mainBotEntry.name} size={32} working={mainBotEntry.runtime === "running"} />
                </span>
                <span
                  className={
                    "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#0a0b0f] " +
                    runtimeDot(mainBotEntry.runtime)
                  }
                />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => switchBot(mainBotEntry.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(mainBotEntry.id);
                }}
                className={
                  "group relative mb-2 w-full overflow-hidden rounded-2xl border p-3 text-left shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition " +
                  (mainBotEntry.id === botId
                    ? "border-cyan-400/25 bg-cyan-400/[0.06]"
                    : "border-white/[0.08] bg-white/[0.035] hover:bg-white/[0.06]")
                }
              >
                <span className="absolute inset-y-4 left-0 w-px bg-gradient-to-b from-cyan-300/80 via-cyan-300/40 to-transparent" />
                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-full">
                  <BotAvatar name={mainBotEntry.name} size={36} working={mainBotEntry.runtime === "running"} />
                </div>
                    <span
                      className={
                        "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#0a0b0f] " +
                        runtimeDot(mainBotEntry.runtime)
                      }
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold">
                        {mainBotEntry.name}
                      </span>
                      <span className="rounded-full border border-cyan-400/30 bg-cyan-400/[0.08] px-1.5 py-px text-[8px] text-cyan-300">
                        主
                      </span>
                    </div>
                    <div className="truncate text-[10px] text-zinc-500">
                      {statusLabel(mainBotEntry.runtime)} · 和你的主对话
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      openBotSettings(mainBotEntry.id);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-600 opacity-0 transition hover:bg-white/[0.06] hover:text-zinc-300 group-hover:opacity-100"
                    aria-label={"配置 " + mainBotEntry.name}
                    title="Bot 配置（右键）"
                  >
                    <SettingsIcon size={12} />
                  </button>
                </div>
                <div className="mt-2 flex items-center gap-2 text-[9px] text-zinc-600">
                  {mainBotEntry.currentActivity ? (
                    <span className="min-w-0 flex-1 truncate text-cyan-300/70">
                      · {mainBotEntry.currentActivity.title}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1 truncate">
                      最近活跃 {formatRelativeTime(mainBotEntry.lastActiveAt)}
                    </span>
                  )}
                </div>
              </button>
            )
          ) : null}

          {!rail ? (
            <div className="mb-2 flex items-center justify-between px-2">
              <span className="text-[10px] font-medium tracking-[0.18em] text-zinc-600">
                其他 BOT · {otherBots.length}
              </span>
              <button
                type="button"
                onClick={() => {
                  setCreatingBot(true);
                  setNewBotName("");
                }}
                className="flex h-6 w-6 items-center justify-center rounded-md border border-white/[0.06] bg-white/[0.03] text-zinc-500 transition hover:bg-white/[0.08] hover:text-zinc-200"
                aria-label="新建 Bot"
                title="新建 Bot"
              >
                <PlusIcon size={12} />
              </button>
            </div>
          ) : null}
          {creatingBot && !rail ? (
            <form
              className="mb-2 flex gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const name = newBotName.trim();
                if (!name) return;
                void api
                  .createBot({ name })
                  .then((created) => {
                    setActiveBotId(created.id);
                    setCreatingBot(false);
                    return api.bots().then(setBots);
                  })
                  .catch((caught) =>
                    setError(caught instanceof Error ? caught.message : String(caught)),
                  );
              }}
            >
              <input
                autoFocus
                value={newBotName}
                onChange={(event) => setNewBotName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setCreatingBot(false);
                }}
                maxLength={40}
                placeholder="Bot 名字，回车创建"
                className="h-8 min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/25 px-2.5 text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!newBotName.trim()}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-black transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="创建"
              >
                <PlusIcon size={13} />
              </button>
            </form>
          ) : null}
          {otherBots.map((item) =>
            rail ? (
              <button
                key={item.id}
                type="button"
                title={item.name + " · " + statusLabel(item.runtime)}
                onClick={() => switchBot(item.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(item.id);
                }}
                className="group relative mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full"
              >
                <span
                  className={
                    "flex h-9 w-9 items-center justify-center overflow-hidden rounded-full " +
                    (item.id === botId ? "ring-2 ring-cyan-300/60" : "")
                  }
                >
                  <BotAvatar name={item.name} size={36} working={item.runtime === "running"} />
                </span>
                <span
                  className={
                    "absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#0a0b0f] " +
                    runtimeDot(item.runtime)
                  }
                />
              </button>
            ) : (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                onClick={() => switchBot(item.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") switchBot(item.id);
                }}
                aria-current={item.id === botId ? "true" : undefined}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(item.id);
                }}
                className={
                  "group relative mb-2 cursor-pointer overflow-hidden rounded-2xl border p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition " +
                  (item.id === botId
                    ? "border-cyan-400/25 bg-cyan-400/[0.06]"
                    : "border-white/[0.08] bg-white/[0.035] hover:bg-white/[0.06]")
                }
              >
                <span className="absolute inset-y-4 left-0 w-px bg-gradient-to-b from-violet-400/80 via-cyan-300/60 to-transparent" />
                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <div className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar name={item.name} size={32} working={item.runtime === "running"} />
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
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      openBotSettings(item.id);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-600 opacity-0 transition hover:bg-white/[0.06] hover:text-zinc-300 group-hover:opacity-100"
                    aria-label={"配置 " + item.name}
                    title="Bot 配置（右键）"
                  >
                    <SettingsIcon size={12} />
                  </button>
                </div>
                <div className="mt-3 flex items-center gap-2 text-[9px] text-zinc-600">
                  <span className="flex items-center gap-1">
                    最近活跃 {formatRelativeTime(item.lastActiveAt)}
                  </span>
                </div>
              </div>
            ),
          )}
        </div>

        <div className="mt-auto border-t border-white/[0.06] px-3 py-3">
          {rail ? (
            <button
              type="button"
              onClick={openSettings}
              className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-200"
              aria-label="全局设置"
              title="全局设置"
            >
              <SettingsIcon size={15} />
            </button>
          ) : (
            <button
              type="button"
              onClick={openSettings}
              className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-white/[0.05]"
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.06] bg-white/[0.03] text-zinc-500">
                <SettingsIcon size={14} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[11px] text-zinc-300">{meta.model}</span>
                <span className="block text-[9px] text-zinc-600">全局设置</span>
              </span>
              <span className="text-[9px] text-zinc-600">›</span>
            </button>
          )}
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
            <div className="flex h-9 w-9 items-center justify-center rounded-full">
                  <BotAvatar name={bot.name} size={36} working={bot.runtime === "running"} />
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
          </div>
        </header>

        {notice ? (
          <div className="px-3 pt-3 sm:px-6">
            <div className="flex items-center gap-3 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.06] px-3 py-2 text-[11px] text-cyan-200/90">
              <ArrowUpRightIcon size={13} className="shrink-0" />
              <span className="min-w-0 flex-1">{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-cyan-300/70 hover:bg-cyan-400/10"
              >
                知道了
              </button>
            </div>
          </div>
        ) : null}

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
                <TurnBlock
                  key={turn.id}
                  turn={turn}
                  botId={botId}
                  botName={bot.name}
                  forwardedName={
                    turn.forwardedTo
                      ? (bots.find((entry) => entry.id === turn.forwardedTo)?.name ??
                        turn.forwardedTo)
                      : undefined
                  }
                />
              ))}
              {active ? (
                <TurnBlock
                  turn={active}
                  botId={botId}
                  botName={bot.name}
                  forwardedName={
                    active.forwardedTo
                      ? (bots.find((entry) => entry.id === active.forwardedTo)?.name ??
                        active.forwardedTo)
                      : undefined
                  }
                  active
                  onStop={() => void stop()}
                />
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
            <div className="composer-shell relative rounded-[22px] p-px">
              {mention && mentionCandidates.length > 0 ? (
                <div className="absolute bottom-full left-0 z-20 mb-2 w-72 overflow-hidden rounded-xl border border-white/[0.1] bg-[#101218] shadow-[0_20px_60px_-12px_rgba(0,0,0,0.9)]">
                  <div className="border-b border-white/[0.06] px-3 py-1.5 text-[9px] tracking-[0.14em] text-zinc-600">
                    发送给其他 BOT
                  </div>
                  {mentionCandidates.slice(0, 6).map((candidate, index) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => applyMention(candidate)}
                      className={
                        "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                        (index === mentionIndex ? "bg-cyan-400/[0.08]" : "hover:bg-white/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar name={candidate.name} size={24} working={candidate.runtime === "running"} />
                </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[11.5px] text-zinc-200">
                          {candidate.name}
                        </span>
                        <span className="block truncate font-mono text-[9px] text-zinc-600">
                          @{mentionToken(candidate)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="rounded-[21px] bg-[#0e1015]">
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={(event) => onInputChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (mention && mentionCandidates.length > 0) {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setMentionIndex((index) => (index + 1) % Math.min(mentionCandidates.length, 6));
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setMentionIndex((index) =>
                          index === 0 ? Math.min(mentionCandidates.length, 6) - 1 : index - 1,
                        );
                        return;
                      }
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        applyMention(mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)]);
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setMention(null);
                        return;
                      }
                    }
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
        <GlobalSettingsDialog
          meta={meta}
          onClose={() => setSettingsOpen(false)}
          onLogout={() => void logout()}
          onChanged={() => void refreshAfterSettings()}
        />
      ) : null}
      {botSettingsId ? (
        <BotSettingsDialog
          botId={botSettingsId}
          onClose={() => setBotSettingsId(null)}
          onSaved={() => void refreshAfterSettings()}
        />
      ) : null}
    </div>
  );
}

/** 全局设置（左下角入口）：模型池管理 + 基本信息 + 本机认证 */
function GlobalSettingsDialog({
  meta,
  onClose,
  onLogout,
  onChanged,
}: {
  meta: WebMeta;
  onClose: () => void;
  onLogout: () => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [addDraft, setAddDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .settings()
      .then(setView)
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, []);

  async function patch(input: { models?: string[]; model?: string }): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateSettings(input);
      setView(updated);
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogShell title="全局设置" subtitle="模型池、运行信息与本机认证" onClose={onClose}>
      <div className="mt-5 space-y-4">
        <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              模型池
            </span>
            <span className="text-[9px] text-zinc-600">
              {view?.models.length ?? 0} 个模型 · 默认 {view?.model ?? "…"}
            </span>
          </div>
          <div className="mt-2 space-y-1.5">
            {(view?.models ?? []).map((model) => {
              const active = model === view?.model;
              return (
                <div
                  key={model}
                  className={
                    "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 transition " +
                    (active
                      ? "border-cyan-400/30 bg-cyan-400/[0.07]"
                      : "border-white/[0.06] bg-black/20 hover:border-white/[0.14]")
                  }
                >
                  <button
                    type="button"
                    onClick={() => (active ? undefined : void patch({ model }))}
                    className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-zinc-200"
                    title={active ? "当前模型" : "设为默认模型"}
                  >
                    {model}
                  </button>
                  {active ? (
                    <span className="shrink-0 rounded-full border border-cyan-400/25 px-1.5 py-px text-[8px] text-cyan-300">
                      默认
                    </span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() =>
                      void patch({ models: (view?.models ?? []).filter((m) => m !== model) })
                    }
                    disabled={saving || (view?.models.length ?? 0) <= 1}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-600 transition hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-30"
                    aria-label={"移除模型 " + model}
                  >
                    <TrashIcon size={12} />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              value={addDraft}
              onChange={(event) => setAddDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (!addDraft.trim()) return;
                  void patch({ models: [...(view?.models ?? []), addDraft.trim()] });
                  setAddDraft("");
                }
              }}
              spellCheck={false}
              placeholder="添加模型，如 deepseek-chat"
              className="h-9 min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/25 px-3 font-mono text-[11.5px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                if (!addDraft.trim()) return;
                void patch({ models: [...(view?.models ?? []), addDraft.trim()] });
                setAddDraft("");
              }}
              disabled={saving || !addDraft.trim()}
              className="h-9 shrink-0 rounded-lg border border-white/10 px-3 text-[11px] text-zinc-300 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40"
            >
              添加
            </button>
          </div>
          <p className="mt-2 text-[9px] leading-4 text-zinc-600">
            供应商 {view?.provider ?? "deepseek"} · 点击模型设为默认，保存后对新 Turn 生效；各
            Bot 可在 Bot 配置里从池中选用。
          </p>
        </section>

        <section className="grid grid-cols-2 gap-2">
          <InfoTile label="供应商" value={view?.provider ?? "deepseek"} />
          <InfoTile label="上下文" value="自动摘要" />
          <InfoTile label="每轮步数" value={view ? String(view.maxSteps) : "…"} />
          <InfoTile label="工具上限" value={view ? String(view.maxToolCalls) : "…"} />
          <InfoTile label="API" value={"v" + meta.apiVersion} />
          <InfoTile label="Host" value={meta.host.name} />
        </section>

        <section className="rounded-2xl border border-white/[0.06] bg-white/[0.02] p-3.5">
          <div className="flex items-center gap-2 text-[11px] text-zinc-300">
            <SparkleIcon size={12} className="text-violet-300/70" />
            持续对话与自动摘要
          </div>
          <p className="mt-1.5 text-[10px] leading-5 text-zinc-500">
            每个 Bot 只有一条长期对话，不存在会话列表。完整交流日志会保存在
            host；历史超过上下文预算时，最早轮次会被压缩成摘要，最近几轮保留原文。各
            Bot 的名字、工作目录与模型在侧边栏右键 Bot 卡片配置。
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
    </DialogShell>
  );
}

/** Bot 专属设置（右键 Bot 卡片）：名字、工作目录、选用模型 */
function BotSettingsDialog({
  botId,
  onClose,
  onSaved,
}: {
  botId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [view, setView] = useState<BotSettingsView | null>(null);
  const [name, setName] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [soul, setSoul] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"general" | "soul" | "memory">("general");
  const [commits, setCommits] = useState<MemoryCommit[]>([]);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [diff, setDiff] = useState<{ hash: string; diff: string } | null>(null);

  useEffect(() => {
    api
      .botSettings(botId)
      .then((loaded) => {
        setView(loaded);
        setName(loaded.name);
        setWorkspace(loaded.workspace);
        setSoul(loaded.soul);
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, [botId]);

  useEffect(() => {
    if (tab === "memory" && commits.length === 0 && !commitsLoading) void loadMemory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  async function loadMemory(): Promise<void> {
    setCommitsLoading(true);
    try {
      const result = await api.botMemoryCommits(botId);
      setCommits(result.commits);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCommitsLoading(false);
    }
  }

  async function showDiff(hash: string): Promise<void> {
    try {
      setDiff(await api.botMemoryDiff(botId, hash));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function patch(input: {
    name?: string;
    workspace?: string;
    model?: string;
    soul?: string;
  }): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateBotSettings(botId, input);
      setView(updated);
      setName(updated.name);
      setWorkspace(updated.workspace);
      setSoul(updated.soul);
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogShell
      title="Bot 配置"
      subtitle="这个名字 Bot 的专属设置"
      onClose={onClose}
      tabs={[
        { key: "general", label: "基本" },
        { key: "soul", label: "人格" },
        { key: "memory", label: "记忆历史" },
      ]}
      activeTab={tab}
      onTab={(key) => setTab(key as typeof tab)}
    >
      {tab === "general" ? (
        <div className="space-y-4">
          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <label
              htmlFor="bot-name-input"
              className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500"
            >
              Bot 名字
            </label>
            <div className="mt-2 flex gap-2">
              <input
                id="bot-name-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void patch({ name });
                  }
                }}
                spellCheck={false}
                maxLength={40}
                placeholder="hl"
                className="h-9 min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/25 px-3 text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void patch({ name })}
                disabled={saving || !name.trim()}
                className="h-9 shrink-0 rounded-lg bg-white px-3 text-[11px] font-medium text-black transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? "保存中" : "保存"}
              </button>
            </div>
            <p className="mt-2 text-[9px] leading-4 text-zinc-600">
              显示在侧边栏与对话标题；最长 40 个字符。
            </p>
          </section>

          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              模型（从全局模型池选用）
            </div>
            <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {(view?.models ?? []).map((model) => {
                const active = model === view?.model;
                return (
                  <button
                    key={model}
                    type="button"
                    onClick={() => (active ? undefined : void patch({ model }))}
                    className={
                      "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition " +
                      (active
                        ? "border-cyan-400/30 bg-cyan-400/[0.07]"
                        : "border-white/[0.06] bg-black/20 hover:border-white/[0.14]")
                    }
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-200">
                      {model}
                    </span>
                    {active ? <CheckIcon size={13} className="shrink-0 text-cyan-300" /> : null}
                  </button>
                );
              })}
              {view && view.models.length === 0 ? (
                <p className="text-[10px] text-zinc-600">模型池为空，先在全局设置里添加模型。</p>
              ) : null}
            </div>
            <p className="mt-2 text-[9px] leading-4 text-zinc-600">
              保存后对该 Bot 的新 Turn 生效；当前 Turn 继续用原模型。
            </p>
          </section>

          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <label
              htmlFor="bot-workspace-input"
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
                  id="bot-workspace-input"
                  value={workspace}
                  onChange={(event) => setWorkspace(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void patch({ workspace });
                    }
                  }}
                  spellCheck={false}
                  placeholder="/path/to/workspace"
                  className="h-9 w-full min-w-0 rounded-lg border border-white/[0.08] bg-black/25 pl-9 pr-3 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => void patch({ workspace })}
                disabled={saving || !workspace.trim()}
                className="h-9 shrink-0 rounded-lg border border-white/10 px-3 text-[11px] text-zinc-300 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40"
              >
                保存
              </button>
            </div>
            <p className="mt-2 text-[9px] leading-4 text-zinc-600">
              这个 Bot 管理的目录；多个 Bot 可指向同一目录。只接受已存在的绝对路径，运行中不可切换。
            </p>
          </section>

          <section className="grid grid-cols-2 gap-2">
            <InfoTile label="Bot id" value={botId} mono />
            <InfoTile label="上下文" value="自动摘要" />
            <InfoTile label="每轮步数" value={view ? String(view.maxSteps) : "…"} />
            <InfoTile label="工具上限" value={view ? String(view.maxToolCalls) : "…"} />
          </section>
        </div>
      ) : null}

      {tab === "soul" ? (
        <div className="space-y-3">
          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                人格（SOUL.md）
              </span>
              <span className="text-[9px] text-zinc-600">Markdown · {soul.length} 字符</span>
            </div>
            <textarea
              id="bot-soul-input"
              value={soul}
              onChange={(event) => setSoul(event.target.value)}
              rows={16}
              spellCheck={false}
              placeholder={"# 名字\n角色与目标…\n\n## 表达\n- 先说结论"}
              className="thin-scroll mt-2 w-full resize-y rounded-lg border border-white/[0.08] bg-black/25 px-3 py-2.5 font-mono text-[11.5px] leading-6 text-zinc-200 placeholder:text-zinc-600 focus:border-cyan-400/30 focus:outline-none"
            />
            <div className="mt-3 flex items-center gap-3">
              <button
                type="button"
                onClick={() => void patch({ soul })}
                disabled={saving || !soul.trim()}
                className="h-9 rounded-lg bg-white px-4 text-[11px] font-medium text-black transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? "保存中" : "保存人格"}
              </button>
              <p className="min-w-0 flex-1 text-[9px] leading-4 text-zinc-600">
                角色目标、表达方式、工作原则；保存后对新 Turn 生效。
              </p>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "memory" ? (
        <div className="space-y-3">
          <section className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-zinc-300">记忆提交记录</span>
              <button
                type="button"
                onClick={() => void loadMemory()}
                className="rounded-lg border border-white/[0.06] px-2 py-1 text-[10px] text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-300"
              >
                刷新
              </button>
            </div>
            <p className="mt-1 text-[9px] leading-4 text-zinc-600">
              Bot 在对话中更新 MEMORY.md 后，每个 Turn 结束会自动留下一次提交；点击查看当次差异。
            </p>
            <div className="mt-3 space-y-1">
              {commitsLoading ? (
                <p className="py-3 text-center text-[10px] text-zinc-600">加载中…</p>
              ) : commits.length === 0 ? (
                <p className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-6 text-center text-[11px] text-zinc-600">
                  还没有记忆提交
                </p>
              ) : (
                <div className="space-y-1">
                  {commits.map((commit) => (
                    <button
                      key={commit.hash}
                      type="button"
                      onClick={() => {
                        if (diff?.hash === commit.hash) {
                          setDiff(null);
                          return;
                        }
                        void showDiff(commit.hash);
                      }}
                      className={
                        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/[0.05] " +
                        (diff?.hash === commit.hash ? "bg-cyan-400/[0.07]" : "")
                      }
                    >
                      <span className="font-mono text-[9px] text-zinc-600">
                        {commit.hash.slice(0, 7)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[10.5px] text-zinc-300">
                        {commit.subject}
                      </span>
                      <span className="shrink-0 text-[9px] text-zinc-600">
                        {new Date(commit.date).toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {diff ? (
              <pre className="thin-scroll mt-3 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.06] bg-black/30 px-3 py-2.5 font-mono text-[10px] leading-5 text-zinc-400">
                {diff.diff}
              </pre>
            ) : null}
          </section>
        </div>
      ) : null}

      {error ? (
        <div className="mt-4 rounded-xl border border-rose-400/15 bg-rose-500/[0.07] px-3 py-2 text-[10px] text-rose-200/90">
          {error}
        </div>
      ) : null}
    </DialogShell>
  );
}

function DialogShell({
  title,
  subtitle,
  onClose,
  children,
  tabs,
  activeTab,
  onTab,
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: React.ReactNode;
  tabs?: Array<{ key: string; label: string }>;
  activeTab?: string;
  onTab?: (key: string) => void;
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
        aria-label={title}
        className="relative flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-white/[0.08] bg-[#0c0e13] shadow-[0_40px_120px_-24px_rgba(0,0,0,0.9)]"
      >
        {/* 固定头部：标题 + Tab + 关闭 */}
        <div className="shrink-0 border-b border-white/[0.06] bg-[#0c0e13]/95 px-5 pb-3 pt-4">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.03] text-zinc-400">
              <SettingsIcon size={17} />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold tracking-tight text-zinc-100">{title}</h2>
              <p className="mt-0.5 text-[10px] text-zinc-500">{subtitle}</p>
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
          {tabs && tabs.length > 0 ? (
            <div className="mt-3 flex gap-1">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => onTab?.(tab.key)}
                  className={
                    "rounded-lg px-3 py-1.5 text-[11px] font-medium transition " +
                    (activeTab === tab.key
                      ? "bg-white/[0.08] text-zinc-100"
                      : "text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-300")
                  }
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {/* 内容区独立滚动 */}
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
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
  botName,
  forwardedName,
  active = false,
  onStop,
}: {
  turn: TurnView;
  botId: string;
  botName?: string;
  forwardedName?: string;
  active?: boolean;
  onStop?: () => void;
}) {
  const assistant = turn.assistant;
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  const streaming = active || turn.status === "running";
  const name = botName ?? "hl";
  const replyName = turn.forwardedTo ? (forwardedName ?? turn.forwardedTo) : name;
  return (
    <article className="fade-in group flex flex-col gap-5">
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[85%] rounded-[20px] rounded-br-[7px] border border-white/[0.07] bg-white/[0.055] px-4 py-2.5 text-[14px] leading-6 text-zinc-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          {turn.user.content}
        </div>
        {turn.forwardedTo ? (
          <span className="rounded-full border border-cyan-400/25 bg-cyan-400/[0.08] px-2 py-0.5 text-[9px] text-cyan-300">
            转发给 {forwardedName ?? turn.forwardedTo}
          </span>
        ) : null}
      </div>

      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar name={replyName} size={28} working={streaming} />
                </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-4 items-center gap-1.5 text-[10px] text-zinc-600">
            <span className="font-medium text-zinc-400">{replyName}</span>
            {turn.forwardedTo ? (
              <span className="text-cyan-300/70">· 来自 {replyName}</span>
            ) : null}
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
            <div className="mt-3 space-y-2.5">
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

const TOOL_LABELS: Record<string, string> = {
  bash: "执行命令",
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
};

function ToolCard({ tool, botId }: { tool: ToolView; botId: string }) {
  const isBash = tool.name === "bash";
  const isFile = tool.name === "read" || tool.name === "write" || tool.name === "edit";
  const label = TOOL_LABELS[tool.name] ?? tool.name;
  const icon = isBash ? (
    <TerminalIcon size={12} />
  ) : isFile ? (
    <FileTextIcon size={12} />
  ) : (
    <WrenchIcon size={12} />
  );
  const failed = tool.state === "error";
  return (
    <div
      className={
        "overflow-hidden rounded-xl border transition " +
        (failed
          ? "border-rose-400/20 bg-rose-500/[0.04] hover:border-rose-400/35"
          : "border-white/[0.06] bg-white/[0.02] hover:border-white/[0.12]")
      }
    >
      {/* 标题行：图标 + 动作名 + 状态 */}
      <div className="group/tool flex items-center gap-2 px-2.5 py-1.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.04] text-zinc-500">
          {icon}
        </span>
        <span className="shrink-0 text-[10.5px] font-medium text-zinc-300">{label}</span>
        {tool.state === "running" ? (
          <span className="flex items-center gap-1 text-[9px] text-cyan-300/80">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-400" />
            运行中
          </span>
        ) : failed ? (
          <span className="flex items-center gap-1 text-[9px] text-rose-300/90">
            <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
            {tool.errorCode ?? "失败"}
          </span>
        ) : (
          <span className="flex items-center gap-1 text-[9px] text-zinc-600">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/80" />
            完成
          </span>
        )}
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
            className="ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-600 opacity-0 transition hover:bg-white/[0.06] hover:text-zinc-300 group-hover/tool:opacity-100"
            aria-label="查看完整输出"
            title="查看完整输出"
          >
            <ArrowUpRightIcon size={11} />
          </button>
        ) : null}
      </div>

      {/* 主体：命令按代码块渲染；文件工具显示路径 */}
      {tool.summary ? (
        isBash ? (
          <div className="border-t border-white/[0.05] bg-black/25 px-3 py-2">
            <pre className="thin-scroll max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-5 text-zinc-300">
              <span className="select-none text-cyan-400/70">$ </span>
              {tool.summary}
            </pre>
          </div>
        ) : (
          <div className="border-t border-white/[0.05] bg-black/25 px-3 py-1.5">
            <span className="break-all font-mono text-[10.5px] text-zinc-400">{tool.summary}</span>
          </div>
        )
      ) : null}

      {/* 输出预览 */}
      {tool.preview ? (
        <div className={tool.summary ? "border-t border-white/[0.05]" : ""}>
          <pre
            className={
              "thin-scroll max-h-48 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[10.5px] leading-5 " +
              (failed ? "bg-rose-500/[0.05] text-rose-200/80" : "bg-black/15 text-zinc-400")
            }
          >
            {tool.preview}
          </pre>
        </div>
      ) : null}
      {!tool.preview && tool.state === "done" ? (
        <div className="border-t border-white/[0.05] bg-black/15 px-3 py-1.5 text-[10px] text-zinc-600">
          （无输出）
        </div>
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
        <div className="flex h-16 w-16 items-center justify-center rounded-3xl text-lg">
                  <BotAvatar name={ bot.name } size={ 64 } />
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

function pendingTurn(clientTurnId: string, input: string, botId: string): TurnView {
  const now = Date.now();
  return {
    id: "pending-" + clientTurnId,
    botId,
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
  return "bg-emerald-400";
}

function statusLabel(runtime: string): string {
  if (runtime === "running") return "运行中";
  if (runtime === "waiting_input") return "等待输入";
  if (runtime === "error") return "异常";
  return "待命";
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
