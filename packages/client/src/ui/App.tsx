import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import QRCode from "qrcode";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type {
  AttachmentView,
  BotSettingsView,
  BotSummary,
  ConversationSnapshot,
  RemoteInfo,
  ServerEvent,
  SettingsView,
  SpecialistCreatePreview,
  SpecialistDetailView,
  SpecialistView,
  TaskView,
  TurnView,
  WebMeta,
} from "@hl/protocol";
import { api, ApiError, openConversationStream, openHostStream, type MemoryCommit } from "../core/index.ts";
import { BotAvatar } from "./bot-avatar.tsx";
import { MemoryPanel } from "./memory-panel.tsx";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FolderIcon,
  ListChecksIcon,
  LogOutIcon,
  MenuIcon,
  PaperclipIcon,
  FileIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SettingsIcon,
  SparkleIcon,
  StopIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

type Connection = "connecting" | "open" | "reconnecting";
type BotSettingsTab = "general" | "tools" | "soul" | "memory";

type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];
type PendingSend = { clientTurnId: string; input: string; attachments: AttachmentView[] };
type PendingAttachment = AttachmentView & { uploading?: boolean; previewUrl?: string };
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export function App() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [active, setActive] = useState<TurnView | null>(null);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [botModel, setBotModel] = useState("");
  const [modelSaving, setModelSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const [botSettingsTab, setBotSettingsTab] = useState<BotSettingsTab>("general");
  // 专助手团队（只读管理视图）：不提供任何发消息入口
  const [teamOpen, setTeamOpen] = useState(false);
  const [specialists, setSpecialists] = useState<SpecialistView[]>([]);
  const [teamTaskId, setTeamTaskId] = useState<string | null>(null);
  // 侧边对话面板（@ 委托 / 点击 Bot 头像）
  const [dockOpen, setDockOpen] = useState(false);
  const [panelBotId, setPanelBotId] = useState<string | null>(null);
  const [panelSnapshot, setPanelSnapshot] = useState<ConversationSnapshot | null>(null);
  const [panelActive, setPanelActive] = useState<TurnView | null>(null);
  const [panelInput, setPanelInput] = useState("");
  const [panelSending, setPanelSending] = useState(false);
  const [panelStopping, setPanelStopping] = useState(false);
  const panelSeqRef = useRef(0);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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

  // 输入框模型切换：跟随当前 Bot 的模型与全局模型池，设置弹窗关闭后同步
  useEffect(() => {
    if (authRequired) return;
    let cancelled = false;
    void api
      .botSettings(botId)
      .then((view) => {
        if (cancelled) return;
        setBotModel(view.model);
        setModelOptions(view.models);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authRequired, botId, settingsOpen, botSettingsId]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setModelMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modelMenuOpen]);

  useEffect(() => {
    if (!botId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventAt = Date.now();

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
          if (cancelled) return;
          setConnection("open");
          lastEventAt = Date.now();
        },
        onEvent: (event) => {
          lastEventAt = Date.now();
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
              attachments: event.userAttachments,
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

    // 手机端切后台会挂起 SSE 且不报错：回到前台立即补拉并重连
    const onVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      lastEventAt = Date.now();
      void resync();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    const watchdog = window.setInterval(() => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (Date.now() - lastEventAt > 35_000) {
        lastEventAt = Date.now();
        void resync();
      }
    }, 10_000);

    setConnection("connecting");
    setSnapshot(null);
    setActive(null);
    setPinned(true);
    void resync();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
      window.clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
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

  const refreshSpecialists = useCallback(async () => {
    try {
      setSpecialists(await api.specialists());
    } catch {
      // 刷新失败静默；团队页打开时会再拉一次
    }
  }, []);

  useEffect(() => {
    if (!authRequired) void refreshSpecialists();
  }, [authRequired, refreshSpecialists]);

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
            void refreshSpecialists();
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
  }, [authRequired, refreshBots, refreshSpecialists]);

  /** 面板数据：拉快照 + 订阅目标 Bot 的事件（Turn 起止时刷新） */
  async function refreshPanel(target: string): Promise<void> {
    try {
      const snap = await api.conversation(target);
      setPanelSnapshot(snap);
      setPanelActive(snap.activeTurn);
      panelSeqRef.current = snap.lastSeq;
    } catch {
      // 面板刷新失败静默
    }
  }

  useEffect(() => {
    if (!panelBotId) {
      setPanelSnapshot(null);
      setPanelActive(null);
      return;
    }
    let cancelled = false;
    let stop: (() => void) | null = null;
    const target = panelBotId;
    setPanelSnapshot(null);
    setPanelActive(null);
    panelSeqRef.current = 0;
    void (async () => {
      try {
        const snap = await api.conversation(target);
        if (cancelled) return;
        setPanelSnapshot(snap);
        setPanelActive(snap.activeTurn);
        panelSeqRef.current = snap.lastSeq;
        stop = openConversationStream(target, snap.lastSeq, {
          onEvent: (event) => {
            if (cancelled) return;
            // 面板只做「起止刷新」：Turn 开始/结束/会话变更时重新拉快照
            if (
              event.type === "turn.start" ||
              event.type === "turn.end" ||
              event.type === "conversation"
            ) {
              void refreshPanel(target);
            }
          },
          onError: () => {
            if (cancelled) return;
            setTimeout(() => {
              if (!cancelled) void refreshPanel(target);
            }, 1500);
          },
        });
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    })();
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void refreshPanel(target);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      stop?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [panelBotId]);

  useEffect(() => {
    const node = panelScrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [panelSnapshot?.turns.length, panelActive?.assistant?.content, panelActive?.tools.length]);

  function openPanel(targetId: string): void {
    if (targetId === botId) return;
    setDockOpen(true);
    setPanelBotId(targetId);
    setDrawerOpen(false);
  }

  useEffect(() => {
    if (panelBotId && panelBotId === botId) setPanelBotId(null);
  }, [botId, panelBotId]);

  useEffect(() => {
    if (!panelBotId) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setPanelBotId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panelBotId]);

  function closePanel(): void {
    setPanelBotId(null);
  }

  async function panelSend(): Promise<void> {
    const targetId = panelBotId;
    const text = panelInput.trim();
    if (!targetId || !text || panelSending) return;
    const target = bots.find((entry) => entry.id === targetId);
    setPanelInput("");
    setPanelSending(true);
    try {
      // 从当前 Bot 发起委托：走 @ 路由，主对话留下委托卡片
      const mention = target ? (/\s/.test(target.name) ? target.id : target.name) : targetId;
      await api.startTurn(botId, "@" + mention + " " + text, newClientTurnId());
    } catch (caught) {
      setPanelInput(text);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPanelSending(false);
      void refreshPanel(targetId);
      void refreshSnapshot();
    }
  }

  async function panelStop(): Promise<void> {
    if (!panelBotId || panelStopping) return;
    setPanelStopping(true);
    try {
      await api.cancel(panelBotId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPanelStopping(false);
      void refreshPanel(panelBotId);
    }
  }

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
      const result = await api.startTurn(
        botId,
        pending.input,
        pending.clientTurnId,
        pending.attachments,
      );
      // 兜底：若 2.5s 内没收到任何 Turn 事件（SSE 掉线），主动重新拉快照
      window.setTimeout(() => {
        if (pendingRef.current?.clientTurnId === pending.clientTurnId) {
          void refreshSnapshot();
        }
      }, 2500);
      if (result.deliveredTo && result.deliveredTo !== botId) {
        // @ 其他 Bot：主对话留委托卡片，点卡片再打开侧边面板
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
        restoreAttachments(pending);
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

  async function addFiles(files: File[]): Promise<void> {
    if (!botId) return;
    const selected = files.filter((file) => file.size > 0);
    if (selected.length === 0) return;
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setError("最多添加 " + MAX_ATTACHMENTS + " 个附件");
      return;
    }
    for (const file of selected.slice(0, remaining)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setError(file.name + " 超过 50 MB，已跳过");
        continue;
      }
      const localId = "local-" + Math.random().toString(36).slice(2);
      const previewUrl = file.type.startsWith("image/")
        ? URL.createObjectURL(file)
        : undefined;
      setAttachments((current) => [
        ...current,
        {
          id: localId,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          size: file.size,
          path: "",
          uploading: true,
          previewUrl,
        },
      ]);
      try {
        const uploaded = await api.upload(botId, file);
        setAttachments((current) =>
          current.map((item) =>
            item.id === localId ? { ...uploaded, previewUrl } : item,
          ),
        );
      } catch (caught) {
        setAttachments((current) => current.filter((item) => item.id !== localId));
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        if (caught instanceof ApiError && caught.status === 404) {
          setError("上传接口不可用：服务端可能还是旧进程，请重启 hl-web 后重试");
        } else {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    }
  }

  function removeAttachment(id: string): void {
    const target = attachments.find((item) => item.id === id);
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    setAttachments((current) => current.filter((item) => item.id !== id));
  }

  async function changeModel(name: string): Promise<void> {
    setModelMenuOpen(false);
    if (!botId || !name || name === botModel || modelSaving) return;
    const previous = botModel;
    setBotModel(name);
    setModelSaving(true);
    try {
      const view = await api.updateBotSettings(botId, { model: name });
      setBotModel(view.model);
      setModelOptions(view.models);
    } catch (caught) {
      setBotModel(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelSaving(false);
    }
  }

  function restoreAttachments(pending: PendingSend): void {
    if (pending.attachments.length === 0) return;
    setAttachments(pending.attachments.map((item) => ({ ...item })));
  }

  async function send(): Promise<void> {
    const text = input.trim();
    const ready = attachments.filter((item) => !item.uploading && item.path);
    if ((!text && ready.length === 0) || !botId || active || sending) return;
    if (attachments.some((item) => item.uploading)) {
      setError("附件还在上传中，请稍候");
      return;
    }
    const clientTurnId = newClientTurnId();
    const sent = ready.map(({ uploading: _uploading, previewUrl: _preview, ...item }) => item);
    const pending: PendingSend = { clientTurnId, input: text, attachments: sent };
    pendingRef.current = pending;
    setInput("");
    setMention(null);
    for (const item of attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
    setActive(pendingTurn(clientTurnId, text, botId, sent));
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
    setActive(
      pendingTurn(pending.clientTurnId, pending.input, botId, pending.attachments),
    );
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

  function openBotSettings(
    botSettingsBotId: string,
    tab: BotSettingsTab = "general",
  ): void {
    setDrawerOpen(false);
    setBotSettingsTab(tab);
    setBotSettingsId(botSettingsBotId);
  }

  function switchBot(nextBotId: string): void {
    if (nextBotId === botId) {
      setDrawerOpen(false);
      return;
    }
    setDockOpen(false);
    setPanelBotId(null);
    setAttachments([]);
    setModelMenuOpen(false);
    // 换 Bot 即换对话：快照/序列/滚动状态全部重置（SSE effect 会自动重连）
    setActiveBotId(nextBotId);
    setDrawerOpen(false);
  }

  /** 打开专助手团队：只读管理视图，任务卡也跳到这里 */
  function openTeam(taskId?: string): void {
    setDrawerOpen(false);
    setTeamTaskId(taskId ?? null);
    setTeamOpen(true);
    void refreshSpecialists();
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

  const bot = bots.find((entry) => entry.id === botId) ?? bots[0];
  const mainBotEntry = bots.find((entry) => entry.id === "main") ?? null;
  const otherBots = bots.filter((entry) => entry.id !== "main");
  const mentionCandidates =
    mention && meta.compat.mentions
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

  const emptyChat = turns.length === 0 && !active;
  const composerBlock = (
            <div
              className={
                "relative rounded-[28px] bg-white ring-1 ring-black/[0.09] transition focus-within:ring-black/[0.2]" +
                (dragging ? " ring-2 ring-zinc-400" : "")
              }
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                void addFiles(Array.from(event.dataTransfer.files));
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  void addFiles(files);
                }}
              />
              {attachments.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 px-3 pt-3">
                  {attachments.map((attachment) => (
                    <AttachmentChip
                      key={attachment.id}
                      botId={botId}
                      attachment={attachment}
                      pending={attachment.uploading}
                      onRemove={() => removeAttachment(attachment.id)}
                    />
                  ))}
                </div>
              ) : null}
              {mention && mentionCandidates.length > 0 ? (
                <div className="absolute bottom-full left-0 z-20 mb-2 w-72 overflow-hidden rounded-xl border border-black/[0.1] bg-white shadow-[0_20px_60px_-12px_rgba(0,0,0,0.18)]">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[11px] tracking-[0.14em] text-zinc-500">
                    发送给其他 BOT
                  </div>
                  {mentionCandidates.slice(0, 6).map((candidate, index) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => applyMention(candidate)}
                      className={
                        "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                        (index === mentionIndex ? "bg-black/[0.07]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar name={candidate.name} size={24} working={candidate.runtime === "running"} />
                </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-800">
                          {candidate.name}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-zinc-500">
                          @{mentionToken(candidate)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="rounded-[28px]">
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={(event) => onInputChange(event.target.value)}
                  onPaste={(event) => {
                    const files = Array.from(event.clipboardData.files);
                    if (files.length > 0) {
                      event.preventDefault();
                      void addFiles(files);
                    }
                  }}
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
                  rows={1}
                  placeholder={"给 " + bot.name + " 发消息…"}
                  className="thin-scroll max-h-48 min-h-[52px] w-full resize-none bg-transparent px-5 py-[15px] text-[16px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                />
                <div className="relative flex items-center gap-1.5 px-2.5 pb-2.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                    aria-label="添加附件"
                    title="添加文件或图片"
                  >
                    <PaperclipIcon size={16} />
                  </button>
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setModelMenuOpen((open) => !open)}
                      disabled={modelSaving}
                      className="flex max-w-[190px] items-center gap-1 rounded-full bg-black/[0.03] px-2 py-1 text-[11px] text-zinc-500 transition hover:bg-black/[0.06] disabled:opacity-50"
                      aria-label="选择模型"
                      title="选择模型"
                    >
                      <SparkleIcon size={10} className="shrink-0 text-zinc-500" />
                      <span className="truncate">{botModel || meta.model}</span>
                      <ChevronDownIcon size={9} className="shrink-0 opacity-70" />
                    </button>
                    {modelMenuOpen ? (
                      <>
                        <button
                          type="button"
                          aria-label="关闭模型选择"
                          onClick={() => setModelMenuOpen(false)}
                          className="fixed inset-0 z-20 cursor-default"
                        />
                        <div className="absolute bottom-full left-0 z-30 mb-2 w-64 overflow-hidden rounded-xl border border-black/[0.1] bg-white py-1 shadow-[0_20px_60px_-12px_rgba(0,0,0,0.18)]">
                          <div className="px-3 py-1.5 text-[11px] tracking-[0.14em] text-zinc-500">
                            选择模型
                          </div>
                          {modelOptions.length === 0 ? (
                            <div className="px-3 py-2 text-[12px] text-zinc-500">
                              模型池为空，请到设置里添加
                            </div>
                          ) : null}
                          {modelOptions.map((name) => (
                            <button
                              key={name}
                              type="button"
                              onClick={() => void changeModel(name)}
                              className={
                                "flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-black/[0.04] " +
                                (name === (botModel || meta.model)
                                  ? "text-zinc-900"
                                  : "text-zinc-600")
                              }
                            >
                              <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
                                {name}
                              </span>
                              {name === (botModel || meta.model) ? (
                                <CheckIcon size={12} className="shrink-0 text-emerald-500" />
                              ) : null}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : null}
                  </div>
                  <span className="hidden text-[11px] text-zinc-500 sm:inline">
                    Enter 发送 · Shift+Enter 换行
                  </span>
                  <div className="ml-auto flex items-center gap-1.5">
                    {active ? (
                      <button
                        type="button"
                        onClick={() => void stop()}
                        disabled={stopping}
                        className="flex h-9 items-center gap-1.5 rounded-full border border-black/10 bg-black/[0.04] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.07] disabled:opacity-50"
                      >
                        <StopIcon size={10} className="text-rose-400" />
                        {stopping ? "停止中" : "停止"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void send()}
                        disabled={(!input.trim() && attachments.length === 0) || sending || attachments.some((item) => item.uploading)}
                        className="flex h-9 w-9 items-center justify-center rounded-full bg-zinc-900 text-white transition hover:scale-[1.05] disabled:cursor-not-allowed disabled:opacity-30 sm:h-8 sm:w-8"
                        aria-label="发送"
                      >
                        <ArrowUpIcon size={16} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
  );

  return (
    <div className="app-shell relative flex h-[100dvh] w-full overflow-hidden text-zinc-900">
      {drawerOpen ? (
        <button
          type="button"
          aria-label="关闭侧栏"
          onClick={() => setDrawerOpen(false)}
          className="fixed inset-0 z-30 bg-black/25 backdrop-blur-sm md:hidden"
        />
      ) : null}

      <aside
        className={
          "fixed inset-y-0 left-0 z-40 flex w-[286px] shrink-0 flex-col border-r border-black/[0.07] bg-[#fcfcfc]/90 backdrop-blur-2xl transition-all duration-300 ease-out md:static md:z-auto md:translate-x-0 md:bg-[#fcfcfc]/70 " +
          (rail ? "md:w-[60px]" : "md:w-[286px]") +
          " " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full")
        }
      >
        <div className="flex items-center gap-2 px-3 pb-4 pt-5">
          {!rail ? (
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium tracking-[0.18em] text-zinc-500">
              BOTS
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:flex"
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
          >
            {collapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
          </button>
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:hidden"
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
                className="relative mx-auto mb-1 flex h-10 w-10 items-center justify-center rounded-2xl border border-black/[0.14] bg-black/[0.05]"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar name={mainBotEntry.name} size={32} working={mainBotEntry.runtime === "running"} />
                </span>
                <span
                  className={
                    "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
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
                  "group relative mb-1 w-full rounded-xl px-2.5 py-2.5 text-left transition " +
                  (mainBotEntry.id === botId ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-full">
                  <BotAvatar name={mainBotEntry.name} size={36} working={mainBotEntry.runtime === "running"} />
                </div>
                    <span
                      className={
                        "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
                        runtimeDot(mainBotEntry.runtime)
                      }
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14px] font-semibold">
                        {mainBotEntry.name}
                      </span>
                      <span className="rounded-full bg-black/[0.08] px-1.5 py-px text-[10px] text-zinc-700">
                        主
                      </span>
                    </div>
                    <div className="truncate text-[13px] text-zinc-500">
                      {statusLabel(mainBotEntry.runtime)} · 和你的主对话
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      openBotSettings(mainBotEntry.id);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-0 transition hover:bg-black/[0.05] hover:text-zinc-700 group-hover:opacity-100"
                    aria-label={"配置 " + mainBotEntry.name}
                    title="Bot 配置（右键）"
                  >
                    <SettingsIcon size={12} />
                  </button>
                </div>
                <div className="mt-2 flex items-center gap-2 text-[11px] text-zinc-500">
                  {mainBotEntry.currentActivity ? (
                    <span className="min-w-0 flex-1 truncate text-zinc-600">
                      · {mainBotEntry.currentActivity.title}
                    </span>
                  ) : null}
                </div>
              </button>
            )
          ) : null}

          {!rail && meta.compat.multiMain ? (
            <div className="mb-2 flex items-center justify-between px-2">
              <span className="text-[12px] font-medium tracking-[0.18em] text-zinc-500">
                其他 BOT · {otherBots.length}
              </span>
              <button
                type="button"
                onClick={() => {
                  setCreatingBot(true);
                  setNewBotName("");
                }}
                className="flex h-6 w-6 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
                aria-label="新建 Bot"
                title="新建 Bot"
              >
                <PlusIcon size={12} />
              </button>
            </div>
          ) : null}
          {creatingBot && !rail && meta.compat.multiMain ? (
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
                className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
              />
              <button
                type="submit"
                disabled={!newBotName.trim()}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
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
                    (item.id === botId ? "ring-2 ring-black/25" : "")
                  }
                >
                  <BotAvatar name={item.name} size={36} working={item.runtime === "running"} />
                </span>
                <span
                  className={
                    "absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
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
                  "group relative mb-0.5 cursor-pointer rounded-xl px-2.5 py-2 text-left transition " +
                  (item.id === botId ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <div className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar name={item.name} size={32} working={item.runtime === "running"} />
                </div>
                    <span
                      className={
                        "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
                        runtimeDot(item.runtime)
                      }
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14px] font-medium">{item.name}</span>
                    </div>
                    <div className="truncate text-[13px] text-zinc-500">
                      {statusLabel(item.runtime)} · {item.purpose ?? item.roleId}
                    </div>
                  </div>
                  {item.id !== botId ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openPanel(item.id);
                      }}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-0 transition hover:bg-black/[0.05] hover:text-zinc-700 group-hover:opacity-100"
                      aria-label={"打开与 " + item.name + " 的侧边对话"}
                      title="侧边对话"
                    >
                      <ChatIcon size={12} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      openBotSettings(item.id);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-0 transition hover:bg-black/[0.05] hover:text-zinc-700 group-hover:opacity-100"
                    aria-label={"配置 " + item.name}
                    title="Bot 配置（右键）"
                  >
                    <SettingsIcon size={12} />
                  </button>
                </div>
              </div>
            ),
          )}
        </div>

        <div className="mt-auto border-t border-black/[0.07] px-3 py-3">
          {rail ? (
            <>
              <button
                type="button"
                onClick={() => openTeam()}
                className="mx-auto mb-1.5 flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="专助手团队"
                title={"专助手团队 · " + specialists.length}
              >
                <ListChecksIcon size={15} />
              </button>
              <button
                type="button"
                onClick={openSettings}
                className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="全局设置"
                title="全局设置"
              >
                <SettingsIcon size={15} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => openTeam()}
                className="mb-1 flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-black/[0.045]"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.03] text-zinc-500">
                  <ListChecksIcon size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-700">
                  专助手团队
                </span>
                <span className="rounded-full bg-black/[0.06] px-1.5 py-px text-[10px] text-zinc-600">
                  {specialists.length}
                </span>
              </button>
              <button
                type="button"
                onClick={openSettings}
                className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-black/[0.045]"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.03] text-zinc-500">
                  <SettingsIcon size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-700">全局设置</span>
                <span className="text-[11px] text-zinc-500">›</span>
              </button>
            </>
          )}
        </div>
      </aside>

      <main className="relative flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center border-b border-black/[0.06] px-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-600 hover:bg-black/[0.05] hover:text-zinc-900 md:hidden"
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
                "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
                runtimeDot(bot.runtime)
              }
            />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[16px] font-semibold tracking-tight">{bot.name}</h1>
              <span className={"status-pill " + statusPillClass(bot.runtime)}>
                {statusLabel(bot.runtime)}
              </span>
            </div>
            <p className="hidden truncate text-[13px] text-zinc-500 sm:block">
              持续对话 · {bot.purpose ?? bot.roleId}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-full bg-black/[0.03] px-2 py-1 text-[11px] text-zinc-500 sm:flex">
              <span className={"h-1.5 w-1.5 rounded-full " + connectionDot(connection)} />
              {connectionLabel(connection)}
            </span>
            <button
              type="button"
              onClick={() => openBotSettings(botId, "memory")}
              aria-label="长期记忆"
              title="长期记忆"
              className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <SparkleIcon size={15} />
              <span className="hidden text-[11px] sm:inline">记忆</span>
            </button>
            <button
              type="button"
              onClick={() => setDockOpen((open) => !open)}
              aria-label="Bot 面板"
              title="Bot 面板"
              className={
                "flex h-8 w-8 items-center justify-center rounded-lg transition " +
                (dockOpen
                  ? "bg-black/[0.07] text-zinc-900"
                  : "text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800")
              }
            >
              <ListChecksIcon size={16} />
            </button>
          </div>
          </div>
        </header>

        {error ? (
          <div className="px-3 pt-3 sm:px-6">
            <div className="flex items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400" />
              <span className="min-w-0 flex-1 truncate">{error}</span>
              {pendingRef.current ? (
                <button
                  type="button"
                  onClick={() => void retry()}
                  className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[12px] hover:bg-rose-500/10"
                >
                  重试发送
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[12px] hover:bg-rose-500/10"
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
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 pb-8 pt-6 sm:gap-7 sm:px-6 sm:pb-10 sm:pt-10">
              {turns.length === 0 && !active ? (
                <EmptyState bot={bot} onPrompt={(text) => setInput(text)}>
                  {composerBlock}
                </EmptyState>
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
                  forwardedFromName={
                    turn.forwardedBy
                      ? (bots.find((entry) => entry.id === turn.forwardedBy)?.name ??
                        turn.forwardedBy)
                      : undefined
                  }
                  onOpenDelegation={openPanel}
                  onOpenTask={(taskId) => openTeam(taskId)}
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
                  forwardedFromName={
                    active.forwardedBy
                      ? (bots.find((entry) => entry.id === active.forwardedBy)?.name ??
                        active.forwardedBy)
                      : undefined
                  }
                  onOpenDelegation={openPanel}
                  onOpenTask={(taskId) => openTeam(taskId)}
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
              className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-black/10 bg-white/95 px-3 py-1.5 text-[12px] text-zinc-700 shadow-xl backdrop-blur transition hover:border-black/20 hover:text-black"
            >
              <ArrowDownIcon size={12} />
              回到底部
            </button>
          ) : null}
        </div>

        {emptyChat ? null : (
          <div className="shrink-0 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 sm:px-6">
            <div className="mx-auto w-full max-w-3xl">{composerBlock}</div>
          </div>
        )}
      </main>

      <BotDock
        open={dockOpen}
        bots={bots}
        currentBotId={botId}
        selectedBotId={panelBotId}
        onSelect={openPanel}
        onClose={closePanel}
        onToggle={() => setDockOpen(false)}
        currentTurns={turns}
        currentActive={active}
        targetTurns={panelSnapshot?.turns ?? []}
        targetActive={panelActive}
        input={panelInput}
        onInput={setPanelInput}
        sending={panelSending}
        onSend={() => void panelSend()}
        scrollRef={panelScrollRef}
      />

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
          initialTab={botSettingsTab}
          onClose={() => setBotSettingsId(null)}
          onSaved={() => void refreshAfterSettings()}
        />
      ) : null}
      {teamOpen ? (
        <TeamView
          specialists={specialists}
          initialTaskId={teamTaskId}
          onClose={() => {
            setTeamOpen(false);
            setTeamTaskId(null);
          }}
          onRefresh={() => void refreshSpecialists()}
        />
      ) : null}
    </div>
  );
}

/** 全局设置（左下角入口）：多供应商模型 + 通用默认值 + 远程连接 + 运行信息 */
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<"models" | "general" | "remote" | "about">("general");

  // 模型编辑草稿
  const [editingName, setEditingName] = useState<string | null>(null);
  const [mName, setMName] = useState("");
  const [mProvider, setMProvider] = useState<"deepseek" | "openai">("deepseek");
  const [mModel, setMModel] = useState("");
  const [mBaseUrl, setMBaseUrl] = useState("https://api.deepseek.com");
  const [mApiKey, setMApiKey] = useState("");

  // 通用默认值草稿
  const [gSteps, setGSteps] = useState("16");
  const [gTools, setGTools] = useState("32");
  const [gWorkspace, setGWorkspace] = useState("");
  const [gHostName, setGHostName] = useState("hl");

  // 远程
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  function applyView(next: SettingsView): void {
    setView(next);
    setGSteps(String(next.maxSteps));
    setGTools(String(next.maxToolCalls));
    setGWorkspace(next.defaultWorkspace);
    setGHostName(next.hostName);
  }

  useEffect(() => {
    api
      .settings()
      .then(applyView)
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function patch(input: Parameters<typeof api.updateSettings>[0]): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateSettings(input);
      applyView(updated);
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function loadRemote(): Promise<void> {
    setRemoteLoading(true);
    setError(null);
    try {
      const info = await api.remote();
      setRemote(info);
      if (info.pairingUrls[0]) {
        const data = await QRCode.toDataURL(info.pairingUrls[0], {
          margin: 1,
          width: 220,
          color: { dark: "#141414", light: "#ffffff" },
        });
        setQr(data);
      } else {
        setQr(null);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoteLoading(false);
    }
  }

  useEffect(() => {
    if (section === "remote") void loadRemote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // 剪贴板不可用时忽略
    }
  }

  function resetModelForm(): void {
    setEditingName(null);
    setMName("");
    setMProvider("deepseek");
    setMModel("");
    setMBaseUrl("https://api.deepseek.com");
    setMApiKey("");
  }

  function beginEdit(entry: SettingsView["models"][number]): void {
    setEditingName(entry.name);
    setMName(entry.name);
    setMProvider(entry.provider);
    setMModel(entry.model);
    setMBaseUrl(entry.baseUrl);
    setMApiKey("");
  }

  async function saveModel(): Promise<void> {
    if (!view) return;
    const name = mName.trim();
    const model = mModel.trim();
    const baseUrl = mBaseUrl.trim();
    if (!name || !model || !/^https?:\/\//.test(baseUrl)) {
      setError("请填写模型名字、模型 ID 与合法接口地址（http/https）");
      return;
    }
    const entry = {
      name,
      provider: mProvider,
      model,
      baseUrl,
      ...(mApiKey.trim() ? { apiKey: mApiKey.trim() } : {}),
    };
    const nextModels = editingName
      ? view.models.map((item) => (item.name === editingName ? entry : item))
      : view.models.some((item) => item.name === name)
        ? view.models.map((item) => (item.name === name ? entry : item))
        : [...view.models, entry];
    await patch({ models: nextModels });
    resetModelForm();
  }

  async function removeModel(name: string): Promise<void> {
    if (!view || view.models.length <= 1) return;
    await patch({ models: view.models.filter((item) => item.name !== name) });
  }

  function saveGeneral(): void {
    void patch({
      defaultMaxSteps: Number.parseInt(gSteps, 10) || 16,
      defaultMaxToolCalls: Number.parseInt(gTools, 10) || 32,
      defaultWorkspace: gWorkspace.trim(),
      hostName: gHostName.trim(),
    });
  }

  const navItems: Array<{ key: "models" | "general" | "remote" | "about"; label: string }> = [
    { key: "general", label: "通用" },
    { key: "models", label: "模型" },
    { key: "remote", label: "远程连接" },
    { key: "about", label: "关于" },
  ];

  const urlRow = (text: string): React.ReactNode => (
    <div
      key={text}
      className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-black/[0.07]"
    >
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700" title={text}>
        {text}
      </span>
      <button
        type="button"
        onClick={() => void copy(text)}
        className="shrink-0 rounded-md bg-black/[0.05] px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.09] hover:text-zinc-900"
      >
        {copied === text ? "已复制" : "复制"}
      </button>
    </div>
  );

  return (
    <DialogShell
      title="设置"
      subtitle="模型、通用配置、远程连接与运行信息"
      onClose={onClose}
      wide
    >
      <div className="grid gap-5 sm:grid-cols-[168px_minmax(0,1fr)]">
        <nav className="flex gap-1 overflow-x-auto sm:flex-col">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setSection(item.key)}
              className={
                "shrink-0 rounded-lg px-3 py-2 text-left text-[13px] transition sm:w-full " +
                (section === item.key
                  ? "bg-black/[0.06] font-medium text-zinc-900"
                  : "text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-900")
              }
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="min-w-0 space-y-4">
          {/* 模型：多供应商条目 */}
          {section === "models" ? (
            <>
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  模型
                </span>
                <span className="text-[11px] text-zinc-500">
                  {view?.models.length ?? 0} 个 · 默认 {view?.model ?? "…"}
                </span>
              </div>

              <div className="space-y-1.5">
                {(view?.models ?? []).map((entry) => {
                  const active = entry.name === view?.model;
                  return (
                    <div
                      key={entry.name}
                      className={
                        "rounded-xl px-3 py-2.5 transition " +
                        (active ? "bg-white ring-1 ring-black/[0.09]" : "bg-black/[0.02]")
                      }
                    >
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">
                          {entry.name}
                        </span>
                        <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[10px] text-zinc-500">
                          {entry.provider === "openai" ? "OpenAI 兼容" : "DeepSeek"}
                        </span>
                        {active ? (
                          <span className="shrink-0 rounded-full bg-black/[0.08] px-1.5 py-px text-[10px] text-zinc-700">
                            默认
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void patch({ model: entry.name })}
                            disabled={saving}
                            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 disabled:opacity-40"
                          >
                            设为默认
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => beginEdit(entry)}
                          className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeModel(entry.name)}
                          disabled={saving || (view?.models.length ?? 0) <= 1}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-30"
                          aria-label={"删除模型 " + entry.name}
                        >
                          <TrashIcon size={11} />
                        </button>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 truncate font-mono text-[10.5px] text-zinc-500">
                        <span className="truncate">{entry.model}</span>
                        <span>·</span>
                        <span className="truncate">{entry.baseUrl}</span>
                        <span>·</span>
                        <span>{entry.hasApiKey ? "密钥已配置" : "缺少密钥"}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  {editingName ? "编辑模型：" + editingName : "添加模型"}
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-[11px] text-zinc-500">名字（Bot 选用时的标识）</span>
                    <input
                      value={mName}
                      onChange={(event) => setMName(event.target.value)}
                      spellCheck={false}
                      placeholder="如 快速模型"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-zinc-500">供应商</span>
                    <select
                      value={mProvider}
                      onChange={(event) => {
                        const provider = event.target.value === "openai" ? "openai" : "deepseek";
                        setMProvider(provider);
                        if (provider === "openai" && mBaseUrl === "https://api.deepseek.com") {
                          setMBaseUrl("https://api.openai.com");
                        }
                        if (provider === "deepseek" && mBaseUrl === "https://api.openai.com") {
                          setMBaseUrl("https://api.deepseek.com");
                        }
                      }}
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                    >
                      <option value="deepseek">DeepSeek</option>
                      <option value="openai">OpenAI 兼容</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-zinc-500">模型 ID</span>
                    <input
                      value={mModel}
                      onChange={(event) => setMModel(event.target.value)}
                      spellCheck={false}
                      placeholder="deepseek-v4-flash"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-zinc-500">接口地址</span>
                    <input
                      value={mBaseUrl}
                      onChange={(event) => setMBaseUrl(event.target.value)}
                      spellCheck={false}
                      placeholder="https://api.deepseek.com"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block sm:col-span-2">
                    <span className="text-[11px] text-zinc-500">
                      API Key{editingName ? "（留空保持原密钥）" : ""}
                    </span>
                    <input
                      value={mApiKey}
                      onChange={(event) => setMApiKey(event.target.value)}
                      type="password"
                      spellCheck={false}
                      placeholder="sk-…"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void saveModel()}
                    disabled={saving}
                    className="h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    {editingName ? "保存修改" : "添加模型"}
                  </button>
                  {editingName ? (
                    <button
                      type="button"
                      onClick={resetModelForm}
                      className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                    >
                      取消
                    </button>
                  ) : null}
                  <p className="min-w-0 flex-1 text-[11px] leading-4 text-zinc-500">
                    DeepSeek 条目留空 Key 时使用全局配置里的 key；OpenAI 兼容需填写自己的 Key。
                  </p>
                </div>
              </section>
            </>
          ) : null}

          {/* 通用配置 */}
          {section === "general" ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  默认模型
                </div>
                <select
                  value={view?.model ?? ""}
                  onChange={(event) => void patch({ model: event.target.value })}
                  disabled={saving || !view}
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                >
                  {(view?.models ?? []).map((entry) => (
                    <option key={entry.name} value={entry.name}>
                      {entry.name}
                    </option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  新 Bot 默认使用；已有 Bot 在各自配置里选择。
                </p>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  运行默认值（新 Bot 继承）
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
                    <span className="text-[11px] text-zinc-500">每轮步数</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={gSteps}
                      onChange={(event) => setGSteps(event.target.value)}
                      className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
                    />
                  </label>
                  <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
                    <span className="text-[11px] text-zinc-500">工具调用上限</span>
                    <input
                      type="number"
                      min={0}
                      max={200}
                      value={gTools}
                      onChange={(event) => setGTools(event.target.value)}
                      className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
                    />
                  </label>
                </div>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  默认工作区
                </div>
                <input
                  value={gWorkspace}
                  onChange={(event) => setGWorkspace(event.target.value)}
                  spellCheck={false}
                  placeholder="/path/to/workspace"
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  新 Bot 的初始目录，必须是已存在的绝对路径。
                </p>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  主机名称
                </div>
                <input
                  value={gHostName}
                  onChange={(event) => setGHostName(event.target.value)}
                  maxLength={40}
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  显示在「关于」与 API 元信息里。
                </p>
              </section>

              <button
                type="button"
                onClick={saveGeneral}
                disabled={saving || !view}
                className="h-9 w-full rounded-lg bg-zinc-900 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 sm:w-auto sm:px-4"
              >
                {saving ? "保存中" : "保存通用配置"}
              </button>
            </>
          ) : null}

          {/* 远程连接 */}
          {section === "remote" ? (
            <div className="space-y-3">
              {remoteLoading && !remote ? (
                <p className="rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
                  正在检测网络状态…
                </p>
              ) : null}

              {remote && !remote.enabled ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-400/10 p-4">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber-600/50 text-[10px] text-amber-700">
                      !
                    </span>
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-amber-900">
                        当前地址无法用于跨设备登录
                      </div>
                      <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[12px] leading-5 text-amber-900/80">
                        <li>用 pnpm web --lan 重启服务，监听局域网地址</li>
                        <li>手机与电脑连接同一个 Wi-Fi</li>
                        <li>回到这里刷新二维码或复制链接</li>
                      </ol>
                    </div>
                  </div>
                </div>
              ) : null}

              {remote && remote.enabled ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      已开启局域网访问 · 仅同一网络可用
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadRemote()}
                      className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                    >
                      刷新二维码
                    </button>
                  </div>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      扫码连接
                    </div>
                    <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-start">
                      {qr ? (
                        <img
                          src={qr}
                          alt="配对二维码"
                          className="h-[148px] w-[148px] shrink-0 rounded-xl bg-white p-2 ring-1 ring-black/10 sm:h-[168px] sm:w-[168px]"
                        />
                      ) : (
                        <div className="h-[148px] w-[148px] shrink-0 animate-pulse rounded-xl bg-black/[0.05] sm:h-[168px] sm:w-[168px]" />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] leading-5 text-zinc-600">
                          手机扫码后自动完成一次性登录，链接 10 分钟内有效。
                        </p>
                        <p className="mt-1.5 text-[11px] leading-5 text-zinc-500">
                          也可以直接在手机浏览器打开下面的「配对链接」。
                        </p>
                        {remote.expiresAt ? (
                          <p className="mt-2 text-[11px] text-zinc-500">
                            过期时间 {new Date(remote.expiresAt).toLocaleTimeString()}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </section>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      访问地址
                    </div>
                    <div className="mt-2 space-y-1.5">{remote.urls.map((url) => urlRow(url))}</div>
                    <div className="mt-3 text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      配对链接（一次性）
                    </div>
                    <div className="mt-2 space-y-1.5">
                      {remote.pairingUrls.map((url) => urlRow(url))}
                    </div>
                  </section>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      配对说明
                    </div>
                    <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                      链接只能用一次；如果已被使用或超过 10 分钟，点「刷新二维码」重新生成。手机端登录后保持 cookie，无需重复配对。
                    </p>
                  </section>
                </>
              ) : null}
            </div>
          ) : null}

          {/* 关于：运行信息（默认值在通用页编辑） */}
          {section === "about" ? (
            <>
              <section className="grid grid-cols-2 gap-2">
                <InfoTile label="供应商" value={view?.provider ?? "deepseek"} />
                <InfoTile label="API 版本" value={"v" + meta.apiVersion} />
                <InfoTile label="上下文" value="自动摘要" />
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="flex items-center gap-2 text-[12px] text-zinc-700">
                  <SparkleIcon size={12} className="text-zinc-500" />
                  持续对话与自动摘要
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">
                  每个 Bot 只有一条长期对话，不存在会话列表。完整交流日志保存在 host；历史超过上下文预算时，最早轮次会被压缩成摘要。
                </p>
              </section>

              <p className="-mt-1 text-[11px] leading-4 text-zinc-500">
                主机名称、默认模型、每轮步数、工具上限与工作区请在「通用」页修改。
              </p>

              <section className="flex items-center justify-between rounded-xl bg-black/[0.03] p-4">
                <div>
                  <div className="text-[12px] text-zinc-700">本机认证</div>
                  <p className="mt-0.5 text-[11px] text-zinc-500">退出后需要重新打开 bootstrap URL</p>
                </div>
                <button
                  type="button"
                  onClick={onLogout}
                  className="flex items-center gap-1.5 rounded-lg border border-black/10 px-2.5 py-1.5 text-[12px] text-zinc-600 transition hover:border-rose-400/30 hover:text-rose-600"
                >
                  <LogOutIcon size={12} />
                  退出
                </button>
              </section>
            </>
          ) : null}

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}
        </div>
      </div>
    </DialogShell>
  );
}

/** Bot 专属设置（右键 Bot 卡片）：名字、工作目录、选用模型 */
function BotSettingsDialog({
  botId,
  initialTab = "general",
  onClose,
  onSaved,
}: {
  botId: string;
  initialTab?: BotSettingsTab;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [view, setView] = useState<BotSettingsView | null>(null);
  const [name, setName] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [soul, setSoul] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<BotSettingsTab>(initialTab);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [stepsDraft, setStepsDraft] = useState("16");
  const [toolsDraft, setToolsDraft] = useState("32");
  const [commits, setCommits] = useState<MemoryCommit[]>([]);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [diff, setDiff] = useState<{ hash: string; diff: string } | null>(null);

  const loadSettings = useCallback(() => {
    setLoadError(null);
    api
      .botSettings(botId)
      .then((loaded) => {
        setView(loaded);
        setName(loaded.name);
        setWorkspace(loaded.workspace);
        setSoul(loaded.soul);
      })
      .catch((caught) => {
        setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
  }, [botId]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (!view) return;
    setStepsDraft(String(view.maxSteps));
    setToolsDraft(String(view.maxToolCalls));
  }, [view?.maxSteps, view?.maxToolCalls]);

  function commitLimit(field: "maxSteps" | "maxToolCalls", raw: string): void {
    const min = field === "maxSteps" ? 1 : 0;
    const max = field === "maxSteps" ? 50 : 200;
    const parsed = Number.parseInt(raw, 10);
    const value = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : min;
    if (!view) return;
    if (value === view[field]) {
      if (field === "maxSteps") setStepsDraft(String(view.maxSteps));
      else setToolsDraft(String(view.maxToolCalls));
      return;
    }
    void patch({ [field]: value });
  }

  function insertSoulBlock(key: "role" | "voice" | "principle" | "boundary"): void {
    setSoul((prev) => (prev.trimEnd() ? prev.trimEnd() + "\n\n" : "") + SOUL_BLOCKS[key] + "\n");
  }

  function setAllTools(enabled: boolean): void {
    if (!view) return;
    void patch({
      enabledTools: enabled ? view.availableTools.map((tool) => tool.name) : [],
    });
  }

  function toggleTool(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledTools ?? view.availableTools.map((tool) => tool.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledTools: next });
  }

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
    maxSteps?: number;
    maxToolCalls?: number;
    enabledTools?: string[];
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
        { key: "tools", label: "工具" },
        { key: "soul", label: "人格" },
        { key: "memory", label: "长期记忆" },
      ]}
      activeTab={tab}
      onTab={(key) => setTab(key as typeof tab)}
    >
      {!view && loadError ? (
        <div className="mb-4 flex items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-[12px] text-rose-700">
          <span className="min-w-0 flex-1">配置加载失败：{loadError}</span>
          <button
            type="button"
            onClick={() => loadSettings()}
            className="shrink-0 rounded-lg bg-rose-500/10 px-2.5 py-1 text-[12px] text-rose-700 hover:bg-rose-500/20"
          >
            重试
          </button>
        </div>
      ) : null}
      {!view && !loadError ? (
        <p className="py-12 text-center text-[12px] text-zinc-500">正在加载配置…</p>
      ) : null}

      {tab === "general" ? (
        <div className="space-y-4">
          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              身份
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="text-[12px] text-zinc-600">名字</span>
                <div className="mt-1 flex gap-2">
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
                    className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void patch({ name })}
                    disabled={saving || !name.trim()}
                    className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    保存
                  </button>
                </div>
              </label>
              <label className="block">
                <span className="text-[12px] text-zinc-600">模型</span>
                <select
                  value={view?.model ?? ""}
                  disabled={saving || !view}
                  onChange={(event) => void patch({ model: event.target.value })}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                >
                  {(view?.models ?? []).map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-[11px] text-zinc-500">
              <span className="font-mono text-zinc-600">{botId}</span>
              <span>·</span>
              <span>上下文自动摘要</span>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              工作区
            </div>
            <div className="mt-2 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500"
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
                  className="h-9 w-full min-w-0 rounded-lg border border-black/[0.08] bg-white pl-9 pr-3 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => void patch({ workspace })}
                disabled={saving || !workspace.trim()}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                保存
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-4 text-zinc-500">
              只接受已存在的绝对路径；多个 Bot 可指向同一目录，运行中不可切换。
            </p>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                运行限制
              </span>
              <span className="text-[11px] text-zinc-500">修改后对新 Turn 生效</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">每轮步数</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={stepsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setStepsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxSteps", stepsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[10px] text-zinc-500">1–50</span>
                </div>
              </label>
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">工具调用上限</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={0}
                    max={200}
                    value={toolsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setToolsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxToolCalls", toolsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[10px] text-zinc-500">0–200</span>
                </div>
              </label>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "tools" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={toolQuery}
              onChange={(event) => setToolQuery(event.target.value)}
              spellCheck={false}
              placeholder="搜索工具名或说明…"
              className="h-9 min-w-[180px] flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setAllTools(true)}
              disabled={saving || !view}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              全部开启
            </button>
            <button
              type="button"
              onClick={() => setAllTools(false)}
              disabled={saving || !view}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              全部关闭
            </button>
          </div>

          {(() => {
            const all = view?.availableTools ?? [];
            const enabledNames = new Set(view?.enabledTools ?? all.map((tool) => tool.name));
            const enabledCount = all.filter((tool) => enabledNames.has(tool.name)).length;
            const query = toolQuery.trim().toLowerCase();
            const matches = (tool: { name: string; description: string }): boolean =>
              !query ||
              tool.name.toLowerCase().includes(query) ||
              toolLabel(tool.name).includes(query) ||
              toolDescription(tool.name, tool.description).includes(query);
            const groups = [
              {
                title: "文件与命令",
                tools: all.filter((tool) => !tool.name.startsWith("bot_")).filter(matches),
              },
              {
                title: "协作与委派",
                tools: all.filter((tool) => tool.name.startsWith("bot_")).filter(matches),
              },
            ];
            return (
              <>
                <div className="flex items-center justify-between px-0.5 text-[11px] text-zinc-500">
                  <span>
                    已启用 {enabledCount} / {all.length}
                  </span>
                  <span>关闭后模型无法调用该工具</span>
                </div>

                {groups.map((group) => (
                  <section key={group.title} className="overflow-hidden rounded-xl bg-black/[0.03]">
                    <div className="flex items-center justify-between px-3.5 pb-1.5 pt-2.5">
                      <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                        {group.title}
                      </span>
                      <span className="text-[10px] text-zinc-500">
                        {group.tools.filter((tool) => enabledNames.has(tool.name)).length}/
                        {group.tools.length}
                      </span>
                    </div>
                    <div className="p-1.5 pt-0">
                      {group.tools.length === 0 ? (
                        <p className="px-2 py-2 text-[12px] text-zinc-500">无匹配工具</p>
                      ) : null}
                      {group.tools.map((tool) => (
                        <div
                          key={tool.name}
                          className="flex h-9 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                        >
                          <span className="w-[104px] shrink-0 truncate text-[13px] text-zinc-900">
                            {toolLabel(tool.name)}
                          </span>
                          <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                            {toolDescription(tool.name, tool.description)}
                          </span>
                          <Toggle
                            checked={enabledNames.has(tool.name)}
                            disabled={saving || !view}
                            label={toolLabel(tool.name)}
                            onChange={(next) => toggleTool(tool.name, next)}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                ))}

                <div className="flex items-center justify-between rounded-xl bg-black/[0.03] px-3.5 py-2.5 text-[12px] text-zinc-500">
                  <span>Skills</span>
                  <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px]">未接入</span>
                </div>
                <div className="flex items-center justify-between rounded-xl bg-black/[0.03] px-3.5 py-2.5 text-[12px] text-zinc-500">
                  <span>MCP</span>
                  <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px]">未接入</span>
                </div>
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "soul" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">人格（SOUL.md）</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                保存后注入 system prompt，对新 Turn 生效
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-zinc-500">{soul.length} 字符</span>
              {soul !== (view?.soul ?? "") ? (
                <span className="rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] text-amber-800">
                  未保存
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void patch({ soul })}
                disabled={saving || !soul.trim() || soul === (view?.soul ?? "")}
                className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? "保存中" : "保存"}
              </button>
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_208px]">
            <div className="rounded-xl bg-black/[0.03] ring-1 ring-black/[0.06] transition focus-within:ring-black/[0.16]">
              <textarea
                id="bot-soul-input"
                value={soul}
                onChange={(event) => setSoul(event.target.value)}
                rows={18}
                spellCheck={false}
                placeholder={"# 名字\n一句话说明你是谁…\n\n## 表达\n- 先说结论，再给细节\n\n## 工作原则\n- 动手前先确认目标"}
                className="thin-scroll block min-h-[320px] w-full resize-y rounded-xl bg-transparent px-4 py-3 font-mono text-[12.5px] leading-6 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
            </div>

            <aside className="space-y-3">
              <div className="rounded-xl bg-black/[0.03] p-3">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  快速插入
                </div>
                <div className="mt-2 flex flex-col gap-1.5">
                  {(
                    [
                      ["role", "角色定位"],
                      ["voice", "表达风格"],
                      ["principle", "工作原则"],
                      ["boundary", "边界与禁止"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => insertSoulBlock(key)}
                      className="rounded-lg bg-white/70 px-2.5 py-1.5 text-left text-[12px] text-zinc-700 ring-1 ring-black/[0.06] transition hover:bg-white hover:text-zinc-900"
                    >
                      + {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="rounded-xl bg-black/[0.03] p-3">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  结构建议
                </div>
                <div className="mt-2 space-y-0.5 font-mono text-[10.5px] leading-5 text-zinc-500">
                  <div># 名字</div>
                  <div>一句话角色…</div>
                  <div className="h-1" />
                  <div>## 表达</div>
                  <div>- 先说结论</div>
                  <div className="h-1" />
                  <div>## 工作原则</div>
                  <div>- 确认目标再动手</div>
                </div>
              </div>
            </aside>
          </div>
        </div>
      ) : null}

      {tab === "memory" ? (
        <div className="space-y-4">
          <MemoryPanel botId={botId} onError={setError} />
          <div className="space-y-3 border-t border-black/[0.06] pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">MEMORY.md 提交历史</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                手写记忆与自动投影的变更记录 · 共 {commits.length} 次
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadMemory()}
              className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
            >
              刷新
            </button>
          </div>

          {commitsLoading ? (
            <p className="rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
              正在加载提交记录…
            </p>
          ) : commits.length === 0 ? (
            <div className="rounded-xl bg-black/[0.03] px-4 py-10 text-center">
              <p className="text-[13px] text-zinc-700">还没有记忆提交</p>
              <p className="mt-1 text-[11px] leading-5 text-zinc-500">
                Bot 在对话中更新 MEMORY.md 后，每个 Turn 会自动留下一条记录。
              </p>
            </div>
          ) : (
            <div className="grid gap-3 lg:grid-cols-[280px_minmax(0,1fr)]">
              <section className="rounded-xl bg-black/[0.03] p-1.5">
                <div className="thin-scroll max-h-[440px] space-y-0.5 overflow-y-auto">
                  {commits.map((commit, index) => {
                    const selected = diff?.hash === commit.hash;
                    return (
                      <button
                        key={commit.hash}
                        type="button"
                        onClick={() => {
                          if (selected) {
                            setDiff(null);
                            return;
                          }
                          void showDiff(commit.hash);
                        }}
                        className={
                          "relative flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition " +
                          (selected ? "bg-white shadow-sm ring-1 ring-black/[0.06]" : "hover:bg-black/[0.04]")
                        }
                      >
                        <span
                          className={
                            "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full " +
                            (selected ? "bg-zinc-900" : "bg-black/25")
                          }
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-900">
                              {commit.subject}
                            </span>
                            {index === 0 ? (
                              <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[9px] text-zinc-500">
                                最新
                              </span>
                            ) : null}
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-zinc-500">
                            <span>{commit.hash.slice(0, 7)}</span>
                            <span>·</span>
                            <span>{new Date(commit.date).toLocaleString()}</span>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="flex min-h-[240px] flex-col overflow-hidden rounded-xl bg-black/[0.03]">
                {diff ? (
                  <>
                    <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-3 py-2">
                      <span className="font-mono text-[11px] text-zinc-600">
                        {diff.hash.slice(0, 7)}
                      </span>
                      <span className="text-[11px] text-zinc-500">
                        {(() => {
                          const commit = commits.find((entry) => entry.hash === diff.hash);
                          return commit ? new Date(commit.date).toLocaleString() : "";
                        })()}
                      </span>
                      <span className="ml-auto">
                        <CopyButton text={diff.diff} />
                      </span>
                    </div>
                    <pre className="thin-scroll max-h-[400px] flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-[11px] leading-5 text-zinc-600">
                      {diff.diff}
                    </pre>
                  </>
                ) : (
                  <div className="flex flex-1 items-center justify-center px-4 text-center text-[12px] text-zinc-500">
                    选择左侧一次提交，查看当次记忆变化
                  </div>
                )}
              </section>
            </div>
          )}
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="mt-4 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}
    </DialogShell>
  );
}

const SOUL_BLOCKS: Record<"role" | "voice" | "principle" | "boundary", string> = {
  role: "## 角色\n- 你负责…",
  voice: "## 表达\n- 先说结论，再给细节\n- 不确定就直说不确定",
  principle: "## 工作原则\n- 动手前先确认目标\n- 完成后报告结果与依据",
  boundary: "## 边界\n- 不执行未经确认的破坏性操作\n- 不编造事实",
};

function DialogShell({
  title,
  subtitle,
  onClose,
  children,
  tabs,
  activeTab,
  onTab,
  wide = false,
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: React.ReactNode;
  tabs?: Array<{ key: string; label: string }>;
  activeTab?: string;
  onTab?: (key: string) => void;
  wide?: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <button
        type="button"
        aria-label="关闭设置"
        onClick={onClose}
        className="absolute inset-0 bg-black/30 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={
          "relative flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_40px_120px_-24px_rgba(0,0,0,0.18)] " +
          (wide ? "max-w-3xl" : "max-w-2xl")
        }
      >
        {/* 固定头部：标题 + Tab + 关闭 */}
        <div className="shrink-0 border-b border-black/[0.07] bg-white/95 px-5 pb-3 pt-4">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600">
              <SettingsIcon size={17} />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-[20px] font-semibold tracking-tight text-zinc-900">{title}</h2>
              <p className="mt-0.5 text-[13px] text-zinc-500">{subtitle}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
              aria-label="关闭"
            >
              <XIcon size={15} />
            </button>
          </div>
          {tabs && tabs.length > 0 ? (
            <div className="mt-3 flex gap-1 overflow-x-auto pb-0.5">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => onTab?.(tab.key)}
                  className={
                    "shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[12px] font-medium transition " +
                    (activeTab === tab.key
                      ? "bg-black/[0.07] text-zinc-900"
                      : "text-zinc-500 hover:bg-black/[0.04] hover:text-zinc-700")
                  }
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {/* 内容区独立滚动 */}
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">{children}</div>
      </div>
    </div>
  );
}

function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-5 w-9 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className={
          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all " +
          (checked ? "left-[18px]" : "left-0.5")
        }
      />
    </button>
  );
}

const TOOL_LABELS_CLIENT: Record<string, string> = {
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
};

const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取 workspace 内的文件",
  write: "写入或覆盖文件",
  edit: "按唯一 old_string 编辑文件",
  bash: "在 workspace 内执行 shell 命令",
  bot_list: "列出所有 Bot 及运行状态",
  bot_create: "创建新的 Bot",
  bot_configure: "修改 Bot 的名字 / 目录 / 模型",
  bot_delegate: "把任务交给另一个 Bot 并等待回复",
};

function toolLabel(name: string): string {
  return TOOL_LABELS_CLIENT[name] ?? name;
}

function toolDescription(name: string, fallback: string): string {
  return TOOL_DESCRIPTIONS_CLIENT[name] ?? fallback;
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
        "rounded-xl bg-black/[0.03] px-3 py-2 " +
        (wide ? "col-span-2" : "")
      }
    >
      <div className="text-[10px] uppercase tracking-[0.12em] text-zinc-500">{label}</div>
      <div
        className={
          "mt-0.5 truncate text-[12px] text-zinc-600 " + (mono ? "font-mono" : "")
        }
        title={value}
      >
        {value}
      </div>
    </div>
  );
}

/** 右上角 Bot 面板（悬浮列表）+ 详情浮层：显示该 Bot 与当前 Bot 的委托往来 */
function BotDock({
  open,
  bots,
  currentBotId,
  selectedBotId,
  onSelect,
  onClose,
  onToggle,
  currentTurns,
  currentActive,
  targetTurns,
  targetActive,
  input,
  onInput,
  sending,
  onSend,
  scrollRef,
}: {
  open: boolean;
  bots: BotSummary[];
  currentBotId: string;
  selectedBotId: string | null;
  onSelect: (botId: string) => void;
  onClose: () => void;
  onToggle: () => void;
  currentTurns: TurnView[];
  currentActive: TurnView | null;
  targetTurns: TurnView[];
  targetActive: TurnView | null;
  input: string;
  onInput: (value: string) => void;
  sending: boolean;
  onSend: () => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const allTurns =
    currentActive && !currentTurns.some((turn) => turn.id === currentActive.id)
      ? [...currentTurns, currentActive]
      : currentTurns;
  const outFor = (botId: string): TurnView[] =>
    allTurns.filter((turn) => turn.forwardedTo === botId);
  const inFor = (botId: string): TurnView[] =>
    allTurns.filter((turn) => turn.forwardedBy === botId);
  const countFor = (botId: string): number => outFor(botId).length + inFor(botId).length;
  // 双向有过往来（我 @ 它，或它 @ 我）就列出
  const others = bots.filter((bot) => bot.id !== currentBotId && countFor(bot.id) > 0);
  const selected = others.find((bot) => bot.id === selectedBotId) ?? null;

  type Exchange = { kind: "out" | "in"; turn: TurnView };
  const exchanges: Exchange[] = selectedBotId
    ? [
        ...outFor(selectedBotId).map((turn) => ({ kind: "out" as const, turn })),
        ...inFor(selectedBotId).map((turn) => ({ kind: "in" as const, turn })),
      ].sort((a, b) => a.turn.startedAt - b.turn.startedAt)
    : [];

  const replyFor = (clientTurnId: string): TurnView | null => {
    if (targetActive?.clientTurnId === clientTurnId) return targetActive;
    return targetTurns.find((turn) => turn.clientTurnId === clientTurnId) ?? null;
  };

  if (!open) return null;

  return (
    <>
      {/* 点击空白处收起 */}
      <button
        type="button"
        aria-label="收起 Bot 面板"
        onClick={onToggle}
        className="fixed inset-0 z-30 bg-black/[0.12] sm:bg-transparent"
      />

      {/* Bot 列表浮层（右上角下拉） */}
      <div
        className={
          "fixed right-3 top-[68px] z-40 max-h-[70dvh] w-[calc(100vw-24px)] max-w-[340px] flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_24px_60px_-20px_rgba(0,0,0,0.3)] sm:right-6 sm:flex sm:w-[320px] " +
          (selected ? "hidden" : "flex")
        }
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-3.5 py-2.5">
          <span className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">Bot 面板</span>
          <span className="text-[11px] text-zinc-500">{others.length} 个 Bot</span>
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
          {others.length === 0 ? (
            <p className="px-3 py-6 text-center text-[12px] leading-5 text-zinc-500">
              还没有委托记录。在主对话里 @ 某个 Bot，或从 Bot 卡片的「侧边对话」开始。
            </p>
          ) : null}
          {others.map((bot) => {
            const count = countFor(bot.id);
            const active = bot.runtime === "running";
            return (
              <button
                key={bot.id}
                type="button"
                onClick={() => onSelect(bot.id)}
                className={
                  "flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition " +
                  (selectedBotId === bot.id ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <BotAvatar name={bot.name} size={28} working={active} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-zinc-900">
                    {bot.name}
                  </span>
                  <span className="block truncate text-[11px] text-zinc-500">
                    {active ? "回复中…" : statusLabel(bot.runtime)}
                    {count > 0 ? " · " + count + " 次往来" : ""}
                  </span>
                </span>
                <ChevronDownIcon size={13} className="shrink-0 -rotate-90 text-zinc-400" />
              </button>
            );
          })}
        </div>
      </div>

      {/* 详情浮层（列表左侧） */}
      {selected ? (
        <div className="fixed inset-x-3 bottom-3 z-40 flex max-h-[72dvh] flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_30px_80px_-24px_rgba(0,0,0,0.35)] md:inset-x-auto md:bottom-auto md:right-[344px] md:top-[68px] md:h-[520px] md:w-[360px] md:max-h-[74dvh]">
          <header className="flex shrink-0 items-center gap-2.5 border-b border-black/[0.06] px-4 py-3">
            <BotAvatar name={selected.name} size={26} working={selected.runtime === "running"} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-zinc-900">
                {selected.name}
              </div>
              <div className="truncate text-[11px] text-zinc-500">与当前 Bot 的往来记录</div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
              aria-label="关闭"
            >
              <XIcon size={14} />
            </button>
          </header>

          <div
            ref={scrollRef}
            className="thin-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3.5"
          >
            {exchanges.length === 0 && !targetActive ? (
              <div className="rounded-xl bg-black/[0.03] px-3.5 py-5 text-center text-[12px] leading-5 text-zinc-500">
                还没有与 {selected.name} 的往来。在下面发消息，等同于在主对话里 @{selected.name}。
              </div>
            ) : null}
            {exchanges.map(({ kind, turn }) => {
              const failed =
                turn.status === "failed" ||
                turn.status === "aborted" ||
                turn.status === "interrupted";
              if (kind === "out") {
                const reply = replyFor(turn.clientTurnId);
                return (
                  <div key={turn.id} className="space-y-2">
                    <div className="flex justify-end">
                      <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-black/[0.06] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                        {turn.user.content}
                      </div>
                    </div>
                    <div className="flex items-start gap-2">
                      <BotAvatar name={selected.name} size={20} working={turn.status === "running"} />
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex items-center gap-1.5 text-[10px] text-zinc-500">
                          <span>{selected.name}</span>
                          <span>·</span>
                          <span>{formatClock(turn.startedAt)}</span>
                          {turn.status === "running" ? (
                            <span className="text-[#c2410c]">处理中</span>
                          ) : null}
                          {failed ? (
                            <span className="text-rose-600">{turn.errorCode ?? "失败"}</span>
                          ) : null}
                        </div>
                        <div className="thin-scroll max-h-56 overflow-y-auto whitespace-pre-wrap rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                          {reply?.assistant?.content?.trim() ||
                            turn.assistant?.content?.trim() ||
                            (turn.status === "running" ? "正在处理…" : "（无回复）")}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              }
              return (
                <div key={turn.id} className="space-y-2">
                  <div className="flex items-start gap-2">
                    <BotAvatar name={selected.name} size={20} />
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex items-center gap-1.5 text-[10px] text-zinc-500">
                        <span>{selected.name}</span>
                        <span>·</span>
                        <span>委托给我</span>
                        <span>·</span>
                        <span>{formatClock(turn.startedAt)}</span>
                        {failed ? (
                          <span className="text-rose-600">{turn.errorCode ?? "失败"}</span>
                        ) : null}
                      </div>
                      <div className="whitespace-pre-wrap rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                        {turn.user.content}
                      </div>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <div className="thin-scroll max-h-56 max-w-[88%] overflow-y-auto whitespace-pre-wrap rounded-2xl rounded-br-md bg-black/[0.06] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                      {turn.assistant?.content?.trim() ||
                        (turn.status === "running" ? "正在处理…" : "（无回复）")}
                    </div>
                  </div>
                </div>
              );
            })}
            {targetActive &&
            !exchanges.some(
              (entry) => entry.kind === "out" && entry.turn.clientTurnId === targetActive.clientTurnId,
            ) ? (
              <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                <BotAvatar name={selected.name} size={20} working />
                正在处理新的委托…
              </div>
            ) : null}
          </div>

          <div className="shrink-0 border-t border-black/[0.06] px-3 pb-3 pt-2.5">
            <div className="rounded-xl bg-black/[0.03] ring-1 ring-black/[0.06] transition focus-within:ring-black/[0.16]">
              <textarea
                value={input}
                onChange={(event) => onInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    onSend();
                  }
                }}
                rows={1}
                placeholder={"继续委托给 " + selected.name + "…"}
                className="thin-scroll max-h-24 min-h-[40px] w-full resize-none bg-transparent px-3 py-[11px] text-[13px] leading-5 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
              <div className="flex items-center justify-end px-2 pb-2">
                <button
                  type="button"
                  onClick={onSend}
                  disabled={!input.trim() || sending}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-zinc-900 text-white transition hover:scale-105 disabled:cursor-not-allowed disabled:opacity-30 sm:h-7 sm:w-7"
                  aria-label="发送"
                >
                  <ArrowUpIcon size={13} />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function TurnBlock({
  turn,
  botId,
  botName,
  forwardedName,
  forwardedFromName,
  active = false,
  onStop,
  onOpenDelegation,
  onOpenTask,
}: {
  turn: TurnView;
  botId: string;
  botName?: string;
  forwardedName?: string;
  forwardedFromName?: string;
  active?: boolean;
  onStop?: () => void;
  onOpenDelegation?: (botId: string) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const assistant = turn.assistant;
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  const streaming = active || turn.status === "running";
  const name = botName ?? "hl";
  const replyName = turn.forwardedTo ? (forwardedName ?? turn.forwardedTo) : name;
  return (
    <article id={"turn-" + turn.id} className="fade-in group flex flex-col gap-5">
      {turn.forwardedBy ? (
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <BotAvatar name={forwardedFromName ?? turn.forwardedBy} size={28} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex items-center gap-1.5 text-[12px] text-zinc-500">
              <span className="font-medium text-zinc-800">
                {forwardedFromName ?? turn.forwardedBy}
              </span>
              <span>· 发起委托</span>
              <span>·</span>
              <span>{formatClock(turn.startedAt)}</span>
            </div>
            <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-black/[0.05] px-4 py-2.5 text-[15px] leading-7 text-zinc-900">
              {turn.user.content}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-end gap-1.5">
          {turn.user.content ? (
            <div className="max-w-[85%] rounded-[24px] rounded-br-lg bg-black/[0.07] px-4 py-2.5 text-[16px] leading-7 text-zinc-900">
              {turn.user.content}
            </div>
          ) : null}
          {turn.user.attachments && turn.user.attachments.length > 0 ? (
            <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
              {turn.user.attachments.map((attachment) => (
                <AttachmentChip key={attachment.id} botId={turn.botId} attachment={attachment} />
              ))}
            </div>
          ) : null}
          {turn.forwardedTo ? (
            <span className="rounded-full border border-black/[0.14] bg-black/[0.07] px-2 py-0.5 text-[11px] text-zinc-800">
              转发给 {forwardedName ?? turn.forwardedTo}
            </span>
          ) : null}
        </div>
      )}

      {turn.forwardedTo ? (
        <div className="rounded-2xl border border-black/[0.08] bg-black/[0.025] px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <BotAvatar name={replyName} size={24} working={streaming} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-zinc-500">
                委托给 <span className="font-medium text-zinc-900">{replyName}</span>
              </div>
            </div>
            <span
              className={
                "shrink-0 rounded-full px-2 py-0.5 text-[11px] " +
                (failed
                  ? "bg-rose-500/10 text-rose-600"
                  : streaming
                    ? "bg-[#ff6b35]/10 text-[#c2410c]"
                    : "bg-black/[0.05] text-zinc-600")
              }
            >
              {failed ? (turn.errorCode ?? "失败") : streaming ? "处理中" : "已完成"}
            </span>
          </div>
          <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-[15px] leading-6 text-zinc-800">
            {assistant?.content?.trim() || (streaming ? "正在处理…" : "（暂无结论）")}
          </p>
          <div className="mt-3 flex items-center justify-between">
            <span className="text-[11px] text-zinc-500">{formatClock(turn.startedAt)}</span>
            <button
              type="button"
              onClick={() => onOpenDelegation?.(turn.forwardedTo as string)}
              className="rounded-full bg-black/[0.05] px-3 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] hover:text-zinc-900"
            >
              打开完整对话 →
            </button>
          </div>
        </div>
      ) : (
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar name={replyName} size={28} working={streaming} />
                </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-4 items-center gap-1.5 text-[13px] text-zinc-500">
            <span className="font-medium text-zinc-800">{replyName}</span>
            {turn.forwardedTo ? (
              <span className="text-zinc-600">· 来自 {replyName}</span>
            ) : null}
            <span className="text-zinc-700">·</span>
            <span>{formatClock(turn.startedAt)}</span>
            {assistant?.content ? (
              <CopyButton text={assistant.content} />
            ) : null}
          </div>

          {assistant?.thinking ? (
            <details className="think-box mb-3 rounded-xl bg-black/[0.03]">
              <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2 text-[13px] text-zinc-500 transition hover:text-zinc-700">
                <SparkleIcon size={11} className="text-zinc-500" />
                <span>思考过程</span>
                <ChevronDownIcon size={11} className="think-chevron ml-auto" />
              </summary>
              <pre className="thin-scroll max-h-64 overflow-y-auto whitespace-pre-wrap break-words border-t border-black/[0.06] px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-500">
                {assistant.thinking}
              </pre>
            </details>
          ) : null}

          {assistant?.content ? (
            <div className="markdown text-[16px] leading-7 text-zinc-900">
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
            <div className="flex items-center gap-2 py-1 text-[13px] text-zinc-500">
              <span className="typing-dots">
                <i />
                <i />
                <i />
              </span>
              <span className="pulse-soft">
                {turn.tools.some((tool) => tool.state === "running")
                  ? "正在执行任务…"
                  : "正在思考"}
              </span>
            </div>
          ) : null}

          {turn.legacy ? (
            <div className="mt-2 rounded-xl border border-black/[0.07] bg-black/[0.03] px-3 py-2 text-[12px] leading-5 text-zinc-500">
              历史记录只读：{turn.legacy}
            </div>
          ) : null}

          {turn.taskIds && turn.taskIds.length > 0 ? (
            <div className="mt-2.5 flex flex-col gap-2">
              {turn.taskIds.map((taskId) => (
                <TaskCard key={taskId} taskId={taskId} onOpen={onOpenTask} />
              ))}
            </div>
          ) : null}

          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-500">
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-600" : "text-zinc-500"}>
                {failed ? turn.errorCode ?? turn.status : turn.status}
              </span>
            ) : null}
            {active && onStop ? (
              <button
                type="button"
                onClick={onStop}
                className="ml-auto rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:border-black/20 hover:text-zinc-800"
              >
                停止本轮
              </button>
            ) : null}
          </div>
        </div>
      </div>
      )}
    </article>
  );
}

/** 主对话里的任务卡：只显示任务摘要，点开进入只读任务详情 */
function TaskCard({ taskId, onOpen }: { taskId: string; onOpen?: (taskId: string) => void }) {
  const [task, setTask] = useState<TaskView | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .task(taskId)
      .then((next) => {
        if (!cancelled) setTask(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [taskId]);
  return (
    <button
      type="button"
      onClick={() => onOpen?.(taskId)}
      className="flex w-full items-center gap-3 rounded-2xl border border-black/[0.08] bg-white px-3.5 py-2.5 text-left transition hover:border-black/[0.16] hover:bg-black/[0.02]"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-black/[0.04] text-zinc-600">
        <ListChecksIcon size={15} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-zinc-900">
          {task?.goal ?? "任务 " + taskId}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span>{task ? task.domain : "任务"}</span>
          {task ? <span>· {task.assigneeId}</span> : null}
          {task ? (
            <span className={"rounded-full px-1.5 py-px " + taskStatusClass(task.status)}>
              {taskStatusLabel(task.status)}
            </span>
          ) : null}
        </span>
      </span>
      <span className="shrink-0 text-[11px] text-zinc-400">查看 →</span>
    </button>
  );
}

/** 专助手团队：只读列表 + 任务详情，没有任何发消息入口 */
function TeamView({
  specialists,
  initialTaskId,
  onClose,
  onRefresh,
}: {
  specialists: SpecialistView[];
  initialTaskId: string | null;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SpecialistDetailView | null>(null);
  const [task, setTask] = useState<TaskView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);

  const activeId = selectedId ?? specialists[0]?.id ?? null;

  async function openTask(taskId: string): Promise<void> {
    try {
      const next = await api.task(taskId);
      setTask(next);
      setSelectedId(next.assigneeId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  useEffect(() => {
    if (initialTaskId) void openTask(initialTaskId);
    // 只在打开弹层或外部任务变化时处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTaskId]);

  useEffect(() => {
    if (!activeId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .specialist(activeId)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#fcfcfc]" data-testid="team-view">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-black/[0.07] px-4 sm:px-6">
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
          aria-label="关闭团队"
        >
          <XIcon size={16} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[16px] font-semibold tracking-tight">专助手团队</h2>
            <span className="rounded-full bg-black/[0.06] px-2 py-px text-[11px] text-zinc-600">
              {specialists.length}
            </span>
            <span className="rounded-full border border-black/[0.08] px-2 py-px text-[11px] text-zinc-500">
              只读
            </span>
          </div>
          <p className="truncate text-[12px] text-zinc-500">
            专助手只向主助手回报，不直接与你对话
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="flex h-8 items-center gap-1.5 rounded-lg border border-black/[0.1] bg-white px-2.5 text-[12px] text-zinc-700 transition hover:border-black/[0.2] hover:text-zinc-900"
        >
          <PlusIcon size={12} />
          <span className="hidden sm:inline">新建专助手</span>
        </button>
      </header>

      {error ? (
        <div className="border-b border-rose-500/20 bg-rose-500/10 px-4 py-2 text-[12px] text-rose-700 sm:px-6">
          {error}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside className="thin-scroll shrink-0 overflow-y-auto border-b border-black/[0.07] p-3 md:w-72 md:border-b-0 md:border-r">
          {specialists.length === 0 ? (
            <p className="px-2 py-6 text-[13px] leading-6 text-zinc-500">
              还没有专助手。主助手只在出现会反复出现、且现有档案都不覆盖的新领域时才建议建档。
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            {specialists.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTask(null);
                  setSelectedId(item.id);
                }}
                className={
                  "rounded-xl px-2.5 py-2 text-left transition " +
                  (item.id === activeId && !task
                    ? "bg-black/[0.06]"
                    : "hover:bg-black/[0.04]")
                }
              >
                <div className="flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <BotAvatar name={item.name} size={32} working={item.runtime === "running"} />
                    <span
                      className={
                        "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-[#fcfcfc] " +
                        runtimeDot(item.runtime)
                      }
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-zinc-900">
                        {item.name}
                      </span>
                      <span className="rounded-full bg-black/[0.05] px-1.5 py-px text-[10px] text-zinc-500">
                        {item.domain}
                      </span>
                    </div>
                    <div className="truncate text-[11px] text-zinc-500">
                      {statusLabel(item.runtime)} · 开放 {item.openTasks} · 共 {item.totalTasks}
                    </div>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </aside>

        <section className="thin-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          {task ? (
            <TaskDetailView
              task={task}
              onBack={() => setTask(null)}
            />
          ) : detail ? (
            <SpecialistPane
              detail={detail}
              loading={loading}
              onOpenTask={(taskId) => void openTask(taskId)}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-[13px] text-zinc-500">
              {loading ? "正在读取…" : "选择一名专助手查看档案"}
            </div>
          )}
        </section>
      </div>

      {creating ? (
        <SpecialistCreateDialog
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            setTask(null);
            setSelectedId(created.id);
            setDetail(created);
            onRefresh();
          }}
        />
      ) : null}
    </div>
  );
}

function SpecialistPane({
  detail,
  loading,
  onOpenTask,
}: {
  detail: SpecialistDetailView;
  loading: boolean;
  onOpenTask: (taskId: string) => void;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-5">
      <div className="flex items-start gap-3">
        <BotAvatar name={detail.name} size={44} working={detail.runtime === "running"} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[18px] font-semibold tracking-tight">{detail.name}</h3>
            <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] text-zinc-600">
              {detail.domain}
            </span>
            <span className="rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500">
              {detail.status === "active" ? statusLabel(detail.runtime) : detail.status}
            </span>
          </div>
          <p className="mt-1 text-[13px] text-zinc-500">
            {detail.purpose ?? "专助手档案"} · 不直接联系用户 · 不联络其他专助手
          </p>
        </div>
      </div>

      <InfoSection title="能力">
        {detail.capabilities.length === 0 ? (
          <p className="text-[13px] text-zinc-500">未声明能力</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {detail.capabilities.map((capability) => (
              <span
                key={capability}
                className="rounded-full bg-black/[0.04] px-2.5 py-1 text-[12px] text-zinc-700"
              >
                {capability}
              </span>
            ))}
          </div>
        )}
      </InfoSection>

      <InfoSection title="工具授权">
        {detail.tools.length === 0 ? (
          <p className="text-[13px] text-zinc-500">未声明额外工具授权</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {detail.tools.map((tool) => (
              <div key={tool.name} className="flex items-center gap-2 text-[12px]">
                <code className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-zinc-700">
                  {tool.name}
                </code>
                <span className="text-zinc-500">{tool.sideEffects}</span>
                {tool.purpose ? <span className="truncate text-zinc-500">{tool.purpose}</span> : null}
              </div>
            ))}
          </div>
        )}
      </InfoSection>

      <InfoSection title="记忆范围">
        <div className="space-y-2 text-[12px]">
          <KeyList label="可读" keys={detail.memoryScope.readKeys} />
          <KeyList label="可写" keys={detail.memoryScope.writeKeys} />
          <p className="text-zinc-500">
            私有笔记：{detail.memoryScope.privateNotes ? "允许" : "关闭"} · 共享事实写入：
            {detail.mayWriteSharedFacts ? "需审核建议" : "禁止直接写"}
          </p>
        </div>
      </InfoSection>

      <InfoSection title={"任务 · " + detail.tasks.length}>
        {detail.tasks.length === 0 ? (
          <p className="text-[13px] text-zinc-500">还没有任务</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {detail.tasks.map((item) => (
              <button
                key={item.taskId}
                type="button"
                onClick={() => onOpenTask(item.taskId)}
                className="flex items-center gap-3 rounded-xl border border-black/[0.07] px-3 py-2 text-left transition hover:border-black/[0.15] hover:bg-black/[0.02]"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] text-zinc-800">{item.goal}</span>
                  <span className="block text-[11px] text-zinc-500">
                    {item.taskId} · {formatClock(new Date(item.updatedAt).getTime())}
                  </span>
                </span>
                <span
                  className={
                    "shrink-0 rounded-full px-2 py-0.5 text-[11px] " + taskStatusClass(item.status)
                  }
                >
                  {taskStatusLabel(item.status)}
                </span>
              </button>
            ))}
          </div>
        )}
      </InfoSection>

      {loading ? <p className="text-[12px] text-zinc-400">正在读取…</p> : null}
    </div>
  );
}

function InfoSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-black/[0.07] bg-white px-4 py-3.5">
      <h4 className="mb-2.5 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        {title}
      </h4>
      {children}
    </section>
  );
}

function KeyList({ label, keys }: { label: string; keys: string[] }) {
  return (
    <div className="flex gap-2">
      <span className="w-8 shrink-0 text-zinc-500">{label}</span>
      {keys.length === 0 ? (
        <span className="text-zinc-400">无</span>
      ) : (
        <span className="flex flex-wrap gap-1">
          {keys.map((key) => (
            <code key={key} className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono">
              {key}
            </code>
          ))}
        </span>
      )}
    </div>
  );
}

function TaskDetailView({ task, onBack }: { task: TaskView; onBack: () => void }) {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-5">
      <button
        type="button"
        onClick={onBack}
        className="text-[12px] text-zinc-500 transition hover:text-zinc-800"
      >
        ← 返回专助手
      </button>

      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[18px] font-semibold leading-7 tracking-tight">{task.goal}</h3>
          <span className={"rounded-full px-2 py-0.5 text-[11px] " + taskStatusClass(task.status)}>
            {taskStatusLabel(task.status)}
          </span>
        </div>
        <p className="mt-1 font-mono text-[11px] text-zinc-500">
          {task.taskId} · {task.domain} · {task.assigneeId}
        </p>
        {task.legacy ? (
          <p className="mt-1 inline-flex rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] text-zinc-500">
            历史迁移记录 · 只读
          </p>
        ) : null}
      </div>

      {task.result ? (
        <>
          <InfoSection title="结果">
            <p className="whitespace-pre-wrap text-[14px] leading-7 text-zinc-900">
              {task.result.summary}
            </p>
            {task.result.nextSuggested ? (
              <p className="mt-2 text-[12px] text-zinc-500">下一步：{task.result.nextSuggested}</p>
            ) : null}
          </InfoSection>

          {task.result.caveats.length > 0 ? (
            <InfoSection title="保留意见">
              <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-6 text-amber-800">
                {task.result.caveats.map((caveat, index) => (
                  <li key={index}>{caveat}</li>
                ))}
              </ul>
            </InfoSection>
          ) : null}

          {task.result.userDecisionsNeeded && task.result.userDecisionsNeeded.length > 0 ? (
            <InfoSection title="需要你决定">
              <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-6 text-sky-800">
                {task.result.userDecisionsNeeded.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </InfoSection>
          ) : null}

          {task.result.deliverables.length > 0 ? (
            <InfoSection title="交付物">
              <div className="flex flex-col gap-1.5">
                {task.result.deliverables.map((item, index) => (
                  <div key={index} className="rounded-xl bg-black/[0.03] px-3 py-2">
                    <div className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-zinc-500">
                        {item.kind}
                      </span>
                      <span className="font-medium text-zinc-800">{item.label}</span>
                    </div>
                    {item.content ? (
                      <p className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-zinc-600">
                        {item.content}
                      </p>
                    ) : null}
                    {item.ref ? (
                      <p className="mt-1 break-all font-mono text-[11px] text-zinc-500">{item.ref}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </InfoSection>
          ) : null}
        </>
      ) : (
        <InfoSection title="结果">
          <p className="text-[13px] text-zinc-500">尚未回报结果</p>
        </InfoSection>
      )}

      <InfoSection title="任务简报">
        <div className="space-y-3 text-[13px] leading-6 text-zinc-700">
          <div>
            <p className="mb-1 text-[11px] uppercase tracking-[0.14em] text-zinc-500">验收标准</p>
            <ul className="list-disc space-y-1 pl-5">
              {task.brief.acceptance.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </div>
          {task.brief.constraints.length > 0 ? (
            <div>
              <p className="mb-1 text-[11px] uppercase tracking-[0.14em] text-zinc-500">约束</p>
              <ul className="list-disc space-y-1 pl-5">
                {task.brief.constraints.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {task.brief.doNot.length > 0 ? (
            <div>
              <p className="mb-1 text-[11px] uppercase tracking-[0.14em] text-zinc-500">
                不要做
              </p>
              <ul className="list-disc space-y-1 pl-5">
                {task.brief.doNot.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {task.brief.materials.length > 0 ? (
            <div>
              <p className="mb-1 text-[11px] uppercase tracking-[0.14em] text-zinc-500">材料</p>
              <div className="flex flex-col gap-1.5">
                {task.brief.materials.map((item, index) => (
                  <div key={index} className="rounded-xl bg-black/[0.03] px-3 py-2">
                    <div className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-zinc-500">
                        {item.kind}
                      </span>
                      <span className="font-medium text-zinc-800">{item.label}</span>
                    </div>
                    {item.content ? (
                      <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap text-[12px] leading-5 text-zinc-600">
                        {item.content}
                      </p>
                    ) : null}
                    {item.ref ? (
                      <p className="mt-1 break-all font-mono text-[11px] text-zinc-500">{item.ref}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500">
            <span>可读记忆：{task.brief.memoryScope.readKeys.join("、") || "无"}</span>
            <span>可写记忆：{task.brief.memoryScope.writeKeys.join("、") || "无"}</span>
          </div>
        </div>
      </InfoSection>

      <InfoSection title={"尝试 · " + task.attempts.length}>
        {task.attempts.length === 0 ? (
          <p className="text-[13px] text-zinc-500">还没有执行记录</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {task.attempts.map((attempt, index) => (
              <div
                key={attempt.turnId}
                className="flex items-center gap-2 rounded-xl bg-black/[0.03] px-3 py-2 text-[12px]"
              >
                <span className="text-zinc-500">#{index + 1}</span>
                <span
                  className={
                    "rounded-full px-2 py-0.5 text-[11px] " +
                    (attempt.status === "done"
                      ? "bg-emerald-500/10 text-emerald-700"
                      : attempt.status === "running"
                        ? "bg-amber-500/10 text-amber-700"
                        : "bg-rose-500/10 text-rose-700")
                  }
                >
                  {attempt.status}
                </span>
                <span className="text-zinc-500">
                  {new Date(attempt.startedAt).toLocaleString()}
                </span>
                {attempt.errorCode ? (
                  <span className="font-mono text-[11px] text-rose-600">{attempt.errorCode}</span>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </InfoSection>
    </div>
  );
}

function SpecialistCreateDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (created: SpecialistDetailView) => void;
}) {
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [purpose, setPurpose] = useState("");
  const [capabilities, setCapabilities] = useState("");
  const [readKeys, setReadKeys] = useState("");
  const [writeKeys, setWriteKeys] = useState("");
  const [mayWriteSharedFacts, setMayWriteSharedFacts] = useState(false);
  const [preview, setPreview] = useState<SpecialistCreatePreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function splitList(value: string): string[] {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  async function propose(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.previewSpecialist({
        name,
        domain,
        purpose: purpose.trim() || undefined,
        capabilities: splitList(capabilities),
        memoryScope: {
          readKeys: splitList(readKeys),
          writeKeys: splitList(writeKeys),
          privateNotes: true,
        },
        mayWriteSharedFacts,
      });
      setPreview(next);
      setConfirmed(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function create(): Promise<void> {
    if (busy || !preview || !confirmed) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.createSpecialist(preview.token));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex shrink-0 items-center gap-3 border-b border-black/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold">新建专助手</h3>
            <p className="text-[12px] text-zinc-500">先预览，再确认；domain 与记忆范围必填</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
            aria-label="关闭"
          >
            <XIcon size={14} />
          </button>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-5">
          {error ? (
            <div className="mb-4 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}

          {preview ? (
            <div className="space-y-4">
              <div className="rounded-2xl border border-black/[0.08] bg-black/[0.02] p-4">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-semibold">{preview.specialist.name}</span>
                  <span className="rounded-full bg-white px-2 py-0.5 text-[11px] text-zinc-600">
                    {preview.specialist.domain}
                  </span>
                </div>
                <p className="mt-1 text-[12px] text-zinc-600">
                  能力：{preview.specialist.capabilities.join("、")}
                </p>
                <p className="mt-1 text-[12px] text-zinc-600">
                  可读记忆：{preview.specialist.memoryScope.readKeys.join("、")}
                </p>
                <p className="mt-1 text-[12px] text-zinc-600">
                  可写记忆：{preview.specialist.memoryScope.writeKeys.join("、") || "无"}
                </p>
                <p className="mt-1 text-[12px] text-zinc-600">
                  工具授权：{preview.specialist.tools.map((tool) => tool.name).join("、") || "无"}
                </p>
              </div>
              <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2.5">
                <ul className="list-disc space-y-1 pl-4 text-[12px] leading-5 text-amber-800">
                  {preview.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
              {preview.related.length > 0 ? (
                <div className="rounded-xl border border-black/[0.08] px-3 py-2.5 text-[12px] text-zinc-600">
                  能力相近的现有专助手：
                  {preview.related.map((item) => item.name + "（" + item.domain + "）").join("、")}
                </div>
              ) : null}
              <label className="flex items-start gap-2 text-[12px] leading-5 text-zinc-700">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5"
                />
                <span>
                  我确认这是会反复出现的新领域，现有专助手都不覆盖，且不会用于一次性琐事。
                </span>
              </label>
            </div>
          ) : (
            <div className="space-y-3">
              <Field label="名字">
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={40}
                  placeholder="例如：健康助手"
                  className={fieldClass}
                />
              </Field>
              <Field label="领域 domain（必填）">
                <input
                  value={domain}
                  onChange={(event) => setDomain(event.target.value)}
                  placeholder="小写英文，例如 health"
                  className={fieldClass}
                />
              </Field>
              <Field label="目标">
                <input
                  value={purpose}
                  onChange={(event) => setPurpose(event.target.value)}
                  placeholder="一句话说明这个领域负责什么"
                  className={fieldClass}
                />
              </Field>
              <Field label="能力（逗号分隔，必填）">
                <input
                  value={capabilities}
                  onChange={(event) => setCapabilities(event.target.value)}
                  placeholder="预约挂号, 体检安排"
                  className={fieldClass}
                />
              </Field>
              <Field label="可读记忆键（逗号分隔，必填）">
                <input
                  value={readKeys}
                  onChange={(event) => setReadKeys(event.target.value)}
                  placeholder="user.health"
                  className={fieldClass}
                />
              </Field>
              <Field label="可写记忆键（必须是可读键的子集）">
                <input
                  value={writeKeys}
                  onChange={(event) => setWriteKeys(event.target.value)}
                  placeholder="user.health"
                  className={fieldClass}
                />
              </Field>
              <label className="flex items-center gap-2 text-[12px] text-zinc-700">
                <input
                  type="checkbox"
                  checked={mayWriteSharedFacts}
                  onChange={(event) => setMayWriteSharedFacts(event.target.checked)}
                  className="h-3.5 w-3.5"
                />
                允许提交共享事实建议（仍需审核）
              </label>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-black/[0.07] px-5 py-3">
          {preview ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setPreview(null);
                  setConfirmed(false);
                }}
                className="rounded-lg px-3 py-1.5 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              >
                返回修改
              </button>
              <button
                type="button"
                disabled={!confirmed || busy}
                onClick={() => void create()}
                className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[12px] text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy ? "创建中…" : "确认创建"}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy || !name.trim() || !domain.trim() || !capabilities.trim() || !readKeys.trim()}
              onClick={() => void propose()}
              className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[12px] text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? "预览中…" : "预览"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] tracking-[0.08em] text-zinc-500">{label}</span>
      {children}
    </label>
  );
}

const fieldClass =
  "h-9 w-full rounded-lg border border-black/[0.09] bg-white px-2.5 text-[13px] text-zinc-800 placeholder:text-zinc-400 focus:border-black/[0.2] focus:outline-none";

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
      className="ml-1 flex h-5 w-5 items-center justify-center rounded text-zinc-500 opacity-60 transition hover:bg-black/[0.045] hover:text-zinc-700 sm:opacity-0 sm:group-hover:opacity-100"
      aria-label="复制回复"
      title="复制回复"
    >
      {copied ? <CheckIcon size={11} className="text-emerald-400" /> : <CopyIcon size={11} />}
    </button>
  );
}

function EmptyState({
  bot,
  onPrompt,
  children,
}: {
  bot: BotSummary;
  onPrompt: (text: string) => void;
  children: React.ReactNode;
}) {
  const prompts = ["看看当前目录有什么", "总结一下这个项目", "帮我写一个待办清单"];
  return (
    <div className="flex h-full flex-col items-center justify-center px-4 pb-16 pt-4 text-center sm:pb-24 sm:pt-6">
      <div className="flex flex-col items-center">
        <BotAvatar name={bot.name} size={56} />
        <h2 className="mt-6 text-[28px] font-semibold leading-tight tracking-[-0.02em] text-zinc-900 sm:text-[32px]">
          有什么可以帮你？
        </h2>
        <p className="mt-2 text-[14px] text-zinc-500">
          {bot.name} · 持续对话，历史自动压缩成摘要
        </p>
      </div>

      <div className="mt-9 w-full max-w-2xl text-left">{children}</div>

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {prompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onPrompt(prompt)}
            className="rounded-full border border-black/[0.09] bg-black/[0.03] px-3.5 py-1.5 text-[13px] text-zinc-600 transition hover:border-black/[0.16] hover:bg-black/[0.05] hover:text-zinc-800"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}

function AuthRequired({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 py-10 text-zinc-800">
      <div className="w-full max-w-md">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-black/[0.05] text-base font-semibold text-zinc-800">
          hl
        </div>
        <div className="mt-7 rounded-2xl border border-black/[0.08] bg-black/[0.03] p-6 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.15)] backdrop-blur-xl">
          <div className="text-[11px] font-medium uppercase tracking-[0.22em] text-zinc-500">
            hl web
          </div>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-zinc-900">
            需要先完成本机认证
          </h1>
          <p className="mt-2.5 text-[13px] leading-6 text-zinc-500">
            hl-web 可以执行本机命令，所以默认不开放匿名访问。用终端里打印的 bootstrap
            URL 打开一次即可。
          </p>
          <ol className="mt-5 space-y-2.5 text-[12px] leading-5 text-zinc-500">
            <li className="flex gap-2.5">
              <span className="step-badge">1</span>
              在运行 <span className="font-mono text-zinc-700">hl-web</span> 的终端复制完整 URL
            </li>
            <li className="flex gap-2.5">
              <span className="step-badge">2</span>
              在浏览器打开一次，服务端会写入 HttpOnly cookie
            </li>
          </ol>
          <button
            type="button"
            onClick={onRetry}
            className="mt-6 w-full rounded-xl bg-zinc-900 py-2.5 text-[13px] font-medium text-white transition hover:bg-zinc-700"
          >
            我已打开，重试
          </button>
          <p className="mt-3 text-center text-[11px] text-zinc-500">
            token 只能用一次，10 分钟内有效
          </p>
        </div>
      </div>
    </div>
  );
}

function BootScreen() {
  return (
    <div className="app-shell flex h-[100dvh] items-center justify-center text-zinc-600">
      <div className="flex flex-col items-center gap-4">
        <div className="flex h-12 w-12 animate-pulse items-center justify-center rounded-2xl bg-black/[0.04] text-xs font-semibold text-zinc-700">
          hl
        </div>
        <p className="text-[12px] tracking-[0.18em] text-zinc-500">正在连接 hl host…</p>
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

function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

function AttachmentChip({
  botId,
  attachment,
  pending = false,
  onRemove,
}: {
  botId: string;
  attachment: PendingAttachment;
  pending?: boolean;
  onRemove?: () => void;
}) {
  const isImage = attachment.mime.startsWith("image/");
  const url =
    attachment.previewUrl ??
    (attachment.path ? api.attachmentUrl(botId, attachment.path) : undefined);
  return (
    <div className="flex max-w-[220px] items-center gap-2 rounded-xl border border-black/[0.08] bg-white p-1 pr-1.5 shadow-sm">
      {isImage && url ? (
        <img
          src={url}
          alt={attachment.name}
          className="h-9 w-9 shrink-0 rounded-lg object-cover"
        />
      ) : (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-500">
          <FileIcon size={16} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-[11px] leading-4 text-zinc-700"
          title={attachment.name}
        >
          {attachment.name}
        </span>
        <span className="block text-[10px] leading-4 text-zinc-400">
          {pending || attachment.uploading ? "上传中…" : formatBytes(attachment.size)}
        </span>
      </span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
          aria-label={"移除 " + attachment.name}
        >
          <XIcon size={10} />
        </button>
      ) : null}
    </div>
  );
}

function pendingTurn(
  clientTurnId: string,
  input: string,
  botId: string,
  attachments: AttachmentView[] = [],
): TurnView {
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
      attachments: attachments.length ? attachments : undefined,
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


function runtimeDot(runtime: string): string {
  if (runtime === "running") return "animate-pulse bg-[#ff6b35]";
  if (runtime === "waiting_input") return "bg-amber-400";
  if (runtime === "error") return "bg-rose-400";
  return "bg-zinc-600";
}

function statusLabel(runtime: string): string {
  if (runtime === "running") return "运行中";
  if (runtime === "waiting_input") return "等待输入";
  if (runtime === "error") return "异常";
  return "待命";
}

function statusPillClass(runtime: string): string {
  if (runtime === "running") return "border-black/[0.08] bg-black/[0.07] text-zinc-800";
  if (runtime === "waiting_input") return "border-amber-500/30 bg-amber-400/[0.18] text-amber-700";
  if (runtime === "error") return "border-rose-500/30 bg-rose-400/[0.08] text-rose-600";
  return "border-black/[0.08] bg-black/[0.03] text-zinc-500";
}

function taskStatusLabel(status: TaskView["status"]): string {
  switch (status) {
    case "draft":
      return "草稿";
    case "assigned":
      return "已分派";
    case "running":
      return "执行中";
    case "needs_user":
      return "等待决定";
    case "succeeded":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

function taskStatusClass(status: TaskView["status"]): string {
  if (status === "succeeded") return "bg-emerald-500/10 text-emerald-700";
  if (status === "failed" || status === "cancelled") return "bg-rose-500/10 text-rose-700";
  if (status === "needs_user") return "bg-amber-500/10 text-amber-700";
  if (status === "running") return "bg-[#ff6b35]/10 text-[#c2410c]";
  return "bg-black/[0.05] text-zinc-600";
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


