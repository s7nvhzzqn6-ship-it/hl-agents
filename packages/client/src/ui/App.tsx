import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import QRCode from "qrcode";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type {
  AttachmentView,
  BotSettingsView,
  BotSummary,
  CodeAgentConfigView,
  CodeAgentProviderView,
  CodeAgentSettings,
  CodeAgentProvider,
  ConversationSnapshot,
  HomeInfo,
  LanInfo,
  RemoteInfo,
  ReasoningEffortSetting,
  ServerEvent,
  SettingsView,
  TurnView,
  UpdateStatusView,
  WebMeta,
} from "@hl/protocol";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  MODEL_PROVIDER_PRESETS,
  type BotAvatarColor,
  type BotAvatarShape,
  type BotAvatarStyle,
  type ModelProvider,
} from "@hl/protocol";
import { api, ApiError, openConversationStream } from "../core/index.ts";
import { BotAvatar, defaultAvatar, type GrokPhase } from "./bot-avatar.tsx";
import { MemoryPage } from "./memory-panel.tsx";
import { KnowledgePage } from "./knowledge-panel.tsx";
import { VaultPage } from "./vault-panel.tsx";
import { SkillsPage } from "./skills-panel.tsx";
import { McpPage } from "./mcp-panel.tsx";
import { ConnectorsPage } from "./connectors-panel.tsx";
import { ScheduledTasksPage } from "./scheduled-tasks-panel.tsx";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  ListChecksIcon,
  LogOutIcon,
  MenuIcon,
  FileIcon,
  FileTextIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SparkleIcon,
  StopIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from "./icons.tsx";

type Connection = "connecting" | "open" | "reconnecting";
type BotSettingsTab =
  | "general"
  | "tools"
  | "skills"
  | "connectors"
  | "mcp"
  | "codeAgent"
  | "soul";

type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];
type PendingSend = { clientTurnId: string; input: string; attachments: AttachmentView[] };
type PendingAttachment = AttachmentView & { uploading?: boolean; previewUrl?: string };
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const INPUT_HISTORY_LIMIT = 100;

function inputHistoryKey(botId: string): string {
  return "hl.inputHistory." + botId;
}

function loadInputHistory(botId: string): string[] {
  try {
    const raw = localStorage.getItem(inputHistoryKey(botId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(-INPUT_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function saveInputHistory(botId: string, entries: string[]): void {
  try {
    localStorage.setItem(inputHistoryKey(botId), JSON.stringify(entries));
  } catch {
    // 隐私模式或存储满时忽略
  }
}

const BOT_DONE_TTL_MS = 5 * 60_000;
const BOT_SEEN_PREFIX = "hl.botSeen.";
function providerPreset(id: ModelProvider) {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === id) ?? MODEL_PROVIDER_PRESETS[0]!;
}

function providerLabel(provider: string): string {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider)?.label ?? "自定义";
}

function prettyModel(name: string): string {
  if (!name) return "模型";
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) =>
      part.length <= 4 && /^[a-z]+$/.test(part)
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("-");
}

// 界面只保留三档：Low / High / Max，对应供应商的 low / medium / high
const EFFORT_LEVELS: Array<{ value: ReasoningEffortSetting; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "High" },
  { value: "high", label: "Max" },
];

/** 上下文预算预设：到达 70% 触发自动摘要 */
const CONTEXT_PRESETS = [128_000, 200_000, 400_000, 600_000, 1_000_000];
/** 模型多时先渲染一部分，剩下的靠搜索缩小范围 */
const MODEL_RENDER_LIMIT = 80;

function formatChars(value: number): string {
  const chars = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (chars >= 1_000_000)
    return (chars / 1_000_000).toFixed(chars % 1_000_000 === 0 ? 0 : 1) + "M";
  if (chars >= 1_000) return Math.round(chars / 1_000) + "K";
  return String(chars);
}

interface PopupPos {
  right: number;
  bottom: number;
  width: number;
  maxHeight: number;
}

/** 悬浮面板贴着触发图标：底边在图标上方几像素，水平以图标中心对齐，窄屏钳制在视口内 */
function popupPosition(anchor: DOMRect, width: number, cap: number): PopupPos {
  const margin = 12;
  const gap = 6;
  const panelWidth = Math.max(200, Math.min(width, window.innerWidth - margin * 2));
  const anchorCenter = (anchor.left + anchor.right) / 2;
  const maxLeft = Math.max(margin, window.innerWidth - margin - panelWidth);
  const left = Math.min(Math.max(margin, anchorCenter - panelWidth / 2), maxLeft);
  const right = window.innerWidth - left - panelWidth;
  const available = Math.max(120, anchor.top - margin - gap);
  return {
    right,
    bottom: Math.max(margin, window.innerHeight - anchor.top + gap),
    width: panelWidth,
    maxHeight: Math.max(120, Math.min(available, cap, window.innerHeight - margin * 2)),
  };
}

function seenCompletionOf(botId: string): string | null {
  try {
    return localStorage.getItem(BOT_SEEN_PREFIX + botId);
  } catch {
    return null;
  }
}

function markCompletionSeen(bot: BotSummary | undefined): void {
  if (!bot?.lastTurn) return;
  try {
    localStorage.setItem(BOT_SEEN_PREFIX + bot.id, bot.lastTurn.id);
  } catch {
    // 忽略隐私模式
  }
}

/** 把宿主的活动态 + 最近终态折叠成侧栏头像要显示的六态。 */
function displayPhaseOf(bot: BotSummary): GrokPhase {
  const active = bot.phase ?? (bot.runtime === "running" ? "thinking" : "idle");
  if (active !== "idle") return active;
  const last = bot.lastTurn;
  if (!last) return "idle";
  if (last.status !== "done" && last.status !== "failed") return "idle";
  if (Date.now() - last.endedAt > BOT_DONE_TTL_MS) return "idle";
  if (seenCompletionOf(bot.id) === last.id) return "idle";
  return last.status === "done" ? "done" : "blocked";
}

export function App() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [active, setActive] = useState<TurnView | null>(null);
  const [input, setInput] = useState("");
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [modelPanelPos, setModelPanelPos] = useState<PopupPos | null>(null);
  const [modelInfoOpen, setModelInfoOpen] = useState(false);
  const [modelInfoPos, setModelInfoPos] = useState<PopupPos | null>(null);
  const modelInfoRef = useRef<HTMLDivElement | null>(null);
  const modelInfoTimer = useRef<number | null>(null);
  const modelChipRef = useRef<HTMLButtonElement | null>(null);
  const [modelCatalog, setModelCatalog] = useState<
    Record<string, { provider: string; model: string; baseUrl: string }>
  >({});
  const [modelSearch, setModelSearch] = useState("");
  const [contextChars, setContextChars] = useState(200_000);
  const savedContextRef = useRef(200_000);
  const pendingContextRef = useRef<number | null>(null);
  const [contextDraft, setContextDraft] = useState("200");
  const [contextDraftError, setContextDraftError] = useState<string | null>(null);
  const [contextPanelOpen, setContextPanelOpen] = useState(false);
  const [contextPanelPos, setContextPanelPos] = useState<PopupPos | null>(null);
  const contextBtnRef = useRef<HTMLButtonElement | null>(null);
  const contextPanelRef = useRef<HTMLDivElement | null>(null);
  const pointerTypeRef = useRef<string>("mouse");
  const modelPanelRef = useRef<HTMLDivElement | null>(null);
  const modelCloseTimer = useRef<number | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [botModel, setBotModel] = useState("");
  const [modelSaving, setModelSaving] = useState(false);
  const [effort, setEffort] = useState<ReasoningEffortSetting>("auto");
  const [effortSaving, setEffortSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [approval, setApproval] = useState<{
    id: string;
    botId: string;
    tool: string;
    risk: string;
    input: string;
  } | null>(null);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [authRequired, setAuthRequired] = useState(false);
  const [activeBotId, setActiveBotId] = useState<string>("main");
  const [creatingBot, setCreatingBot] = useState(false);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [pinned, setPinned] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [botSearch, setBotSearch] = useState("");
  const [otherCollapsed, setOtherCollapsed] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botSettingsId, setBotSettingsId] = useState<string | null>(null);
  const [botSettingsTab, setBotSettingsTab] = useState<BotSettingsTab>("general");
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [vaultVersion, setVaultVersion] = useState(0);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [scheduledVersion, setScheduledVersion] = useState(0);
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
  const draftInputRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const savedEffortRef = useRef<ReasoningEffortSetting>("auto");
  const botId = bots.some((entry) => entry.id === activeBotId)
    ? activeBotId
    : (bots[0]?.id ?? "main");
  const botIdRef = useRef(botId);

  useEffect(() => {
    botIdRef.current = botId;
  }, [botId]);

  useEffect(() => {
    setInputHistory(loadInputHistory(botId));
    setHistoryIndex(-1);
    draftInputRef.current = "";
  }, [botId]);

  useEffect(() => {
    try {
      setOtherCollapsed(localStorage.getItem("hl.sidebar.otherCollapsed") === "1");
      const raw = localStorage.getItem("hl.sidebar.collapsedGroups");
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          setCollapsedGroups(
            parsed.filter((item): item is string => typeof item === "string"),
          );
        }
      }
    } catch {
      // 存储不可用时使用默认展开
    }
  }, []);

  function toggleOtherCollapsed(): void {
    setOtherCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem("hl.sidebar.otherCollapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  function toggleGroup(name: string): void {
    setCollapsedGroups((current) => {
      const next = current.includes(name)
        ? current.filter((item) => item !== name)
        : [...current, name];
      try {
        localStorage.setItem("hl.sidebar.collapsedGroups", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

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
    document.documentElement.dataset.uiFont = meta?.uiFontSize ?? "md";
  }, [meta?.uiFontSize]);

  useEffect(() => {
    const onOnline = (): void => {
      setError(null);
      void loadInitial();
    };
    const onOffline = (): void => setError("网络已断开，恢复后会自动重连");
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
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
        setEffort(view.reasoningEffort);
        savedEffortRef.current = view.reasoningEffort;
        setContextChars(view.contextChars);
        savedContextRef.current = view.contextChars;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authRequired, botId, settingsOpen, botSettingsId]);

  const cancelModelPanelClose = useCallback((): void => {
    for (const timer of [modelCloseTimer, modelInfoTimer]) {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    }
  }, []);

  // 鼠标从按钮移到面板会经过一点空隙，给 300ms 缓冲，避免面板瞬间消失
  const scheduleModelPanelClose = useCallback((): void => {
    cancelModelPanelClose();
    modelCloseTimer.current = window.setTimeout(() => {
      modelCloseTimer.current = null;
      setModelPanelOpen(false);
      setModelInfoOpen(false);
    }, 300);
  }, [cancelModelPanelClose]);

  // 点击按钮：打开模型列表
  const openModelPanel = useCallback((): void => {
    const rect = modelChipRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextPanelOpen(false);
    setModelInfoOpen(false);
    if (!modelPanelOpen) setModelSearch("");
    cancelModelPanelClose();
    setModelPanelPos(popupPosition(rect, 380, 560));
    setModelPanelOpen(true);
  }, [cancelModelPanelClose, modelPanelOpen]);

  // 悬停按钮：打开模型详情 / 强度设置
  const openModelInfo = useCallback((): void => {
    if (modelPanelOpen) return;
    const rect = modelChipRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextPanelOpen(false);
    cancelModelPanelClose();
    setModelInfoPos(popupPosition(rect, 320, 360));
    setModelInfoOpen(true);
  }, [cancelModelPanelClose, modelPanelOpen]);

  useEffect(() => () => cancelModelPanelClose(), [cancelModelPanelClose]);

  const toggleContextPanel = useCallback((): void => {
    const rect = contextBtnRef.current?.getBoundingClientRect();
    if (!rect) return;
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    setContextPanelPos(popupPosition(rect, 300, 470));
    setContextPanelOpen((open) => !open);
  }, []);

  useEffect(() => {
    setContextDraft(String(Math.round(contextChars / 1000)));
    setContextDraftError(null);
  }, [contextChars]);

  useEffect(() => {
    if (!contextPanelOpen) {
      // 面板关闭时补一次提交，避免拖动滑杆后直接切 Bot 丢失设置
      const pending = pendingContextRef.current;
      if (pending !== null) void commitContext(pending);
      return;
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setContextPanelOpen(false);
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) {
        setContextPanelOpen(false);
        return;
      }
      if (contextPanelRef.current?.contains(target)) return;
      if (contextBtnRef.current?.contains(target)) return;
      setContextPanelOpen(false);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && contextPanelRef.current?.contains(target)) return;
      setContextPanelOpen(false);
    };
    const onResize = (): void => setContextPanelOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [contextPanelOpen]);

  useEffect(() => {
    if (!modelPanelOpen && !modelInfoOpen) return;
    const closeBoth = (): void => {
      setModelPanelOpen(false);
      setModelInfoOpen(false);
    };
    const isInside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      return Boolean(
        modelPanelRef.current?.contains(target) ||
          modelInfoRef.current?.contains(target) ||
          modelChipRef.current?.contains(target),
      );
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (modelPanelOpen && modelSearch) {
        setModelSearch("");
        return;
      }
      closeBoth();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (!isInside(event.target)) closeBoth();
    };
    const onScroll = (event: Event): void => {
      if (!isInside(event.target)) closeBoth();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", closeBoth);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", closeBoth);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [modelPanelOpen, modelInfoOpen, modelSearch]);

  useEffect(() => {
    if (!modelPanelOpen && !modelInfoOpen) return;
    let cancelled = false;
    api
      .settings()
      .then((view) => {
        if (cancelled) return;
        const next: Record<string, { provider: string; model: string; baseUrl: string }> = {};
        for (const entry of view.models) {
          next[entry.name] = {
            provider: entry.provider,
            model: entry.model,
            baseUrl: entry.baseUrl,
          };
        }
        setModelCatalog(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [modelPanelOpen, modelInfoOpen]);

  useEffect(() => {
    if (!botId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventAt = Date.now();

    function refreshBotsSoon(): void {
      void api.bots().then(setBots).catch(() => undefined);
    }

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
        onHostEvent: (event) => {
          if (cancelled) return;
          if (event.type === "bot.changed") {
            refreshBotsSoon();
            if (event.id === botId && event.action === "turn.ended") {
              void refreshSnapshot();
            }
          } else if (event.type === "inbox.changed") {
            refreshBotsSoon();
          } else if (event.type === "vault.changed") {
            setVaultVersion((value) => value + 1);
          } else if (event.type === "mcp.changed") {
            // MCP 连接/工具变化：刷新 Bot 快照，打开中的设置页下次读取即为最新
            refreshBotsSoon();
          } else if (event.type === "connector.changed") {
            refreshBotsSoon();
          } else if (event.type === "scheduled.changed") {
            setScheduledVersion((value) => value + 1);
          } else if (event.type === "approval.requested") {
            setApproval({
              id: event.id,
              botId: event.botId,
              tool: event.tool,
              risk: event.risk,
              input: event.input,
            });
          } else if (event.type === "approval.resolved") {
            setApproval((current) => (current?.id === event.id ? null : current));
          } else if (event.type === "connector.notify") {
            const isWindows = /Windows/i.test(navigator.userAgent);
            if (isWindows && typeof Notification !== "undefined" && Notification.permission === "granted") {
              try {
                new Notification(event.title, { body: event.message });
              } catch {
                // 浏览器拒绝或页面无权限时静默忽略
              }
            }
          }
        },
        onError: () => {
          scheduleResync();
        },
      }, true);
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

      if (event.type === "steer") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        const applySteer = (turn: TurnView): TurnView => {
          if (turn.id !== event.turnId) return turn;
          if (turn.userMessages?.some((message) => message.id === event.message.id)) {
            return turn;
          }
          return {
            ...turn,
            userMessages: [...(turn.userMessages ?? []), event.message],
          };
        };
        setActive((current) => (current ? applySteer(current) : current));
        setSnapshot((current) =>
          current ? { ...current, turns: current.turns.map(applySteer) } : current,
        );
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
      if (document.visibilityState === "hidden") {
        // 后台标签页主动断流，避免同一浏览器多个标签页把 HTTP 连接占满
        setConnection("reconnecting");
        stop?.();
        stop = null;
        return;
      }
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
      if (result.steered) {
        // 插话不产生 turn.start，发送状态在这里收尾
        pendingRef.current = null;
        setSending(false);
        return;
      }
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
        setInput(pending.input);
        restoreAttachments(pending);
        setError("Bot 正在处理上一条消息");
        return;
      }
      if (caught instanceof ApiError && caught.code === "STEER_ATTACHMENTS_UNSUPPORTED") {
        setSending(false);
        setInput(pending.input);
        restoreAttachments(pending);
        setError(caught.message);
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
    setModelPanelOpen(false);
    setModelInfoOpen(false);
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

  async function commitContext(next: number): Promise<void> {
    const safe = Math.min(2_000_000, Math.max(32_000, Math.floor(next)));
    const targetBotId = botId;
    pendingContextRef.current = null;
    if (safe === savedContextRef.current) {
      setContextChars(safe);
      return;
    }
    const previous = savedContextRef.current;
    savedContextRef.current = safe;
    setContextChars(safe);
    try {
      const view = await api.updateBotSettings(targetBotId, { contextChars: safe });
      if (targetBotId !== botIdRef.current) return;
      savedContextRef.current = view.contextChars;
      setContextChars(view.contextChars);
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
      savedContextRef.current = previous;
      setContextChars(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  /** 滑杆拖动/键盘调整后统一提交，避免中途关掉面板丢设置 */
  function flushContext(): void {
    const pending = pendingContextRef.current;
    if (pending !== null) void commitContext(pending);
  }

  function applyCustomContext(): void {
    const k = Number(contextDraft);
    const rounded = Math.round(k);
    if (!Number.isFinite(k) || rounded < 32 || rounded > 2000) {
      setContextDraftError("请输入 32–2000 之间的数值");
      return;
    }
    setContextDraftError(null);
    void commitContext(rounded * 1000);
  }

  async function commitEffort(nextEffort: ReasoningEffortSetting = effort): Promise<void> {
    if (effortSaving || nextEffort === savedEffortRef.current) return;
    const previous = savedEffortRef.current;
    const next = nextEffort;
    setEffort(next);
    setEffortSaving(true);
    try {
      const view = await api.updateBotSettings(botId, { reasoningEffort: next });
      setEffort(view.reasoningEffort);
      savedEffortRef.current = view.reasoningEffort;
    } catch (caught) {
      setEffort(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setEffortSaving(false);
    }
  }

  function restoreAttachments(pending: PendingSend): void {
    if (pending.attachments.length === 0) return;
    setAttachments(pending.attachments.map((item) => ({ ...item })));
  }

  function rememberInput(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    setHistoryIndex(-1);
    draftInputRef.current = "";
    if (inputHistory[inputHistory.length - 1] === trimmed) return;
    const next = [...inputHistory, trimmed].slice(-INPUT_HISTORY_LIMIT);
    setInputHistory(next);
    saveInputHistory(botId, next);
  }

  /** ↑/↓ 翻阅当前 Bot 的输入历史；-1 表示未进入历史，回到草稿 */
  function recallInput(direction: -1 | 1): void {
    if (inputHistory.length === 0) return;
    if (direction === -1) {
      if (historyIndex === -1) {
        draftInputRef.current = input;
        const nextIndex = inputHistory.length - 1;
        setHistoryIndex(nextIndex);
        setInput(inputHistory[nextIndex] ?? "");
      } else if (historyIndex > 0) {
        setHistoryIndex(historyIndex - 1);
        setInput(inputHistory[historyIndex - 1] ?? "");
      }
    } else if (historyIndex === -1) {
      return;
    } else if (historyIndex < inputHistory.length - 1) {
      setHistoryIndex(historyIndex + 1);
      setInput(inputHistory[historyIndex + 1] ?? "");
    } else {
      setHistoryIndex(-1);
      setInput(draftInputRef.current);
    }
    setMention(null);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }

  async function send(): Promise<void> {
    const text = input.trim();
    const ready = attachments.filter((item) => !item.uploading && item.path);
    if ((!text && ready.length === 0) || !botId || sending) return;
    if (attachments.some((item) => item.uploading)) {
      setError("附件还在上传中，请稍候");
      return;
    }
    const steering = Boolean(active);
    if (steering && ready.length > 0) {
      setError("执行中暂不支持附件，请等本轮结束或先发文字");
      return;
    }
    const clientTurnId = newClientTurnId();
    const sent = ready.map(({ uploading: _uploading, previewUrl: _preview, ...item }) => item);
    const pending: PendingSend = { clientTurnId, input: text, attachments: sent };
    pendingRef.current = pending;
    rememberInput(text);
    setInput("");
    setMention(null);
    for (const item of attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
    if (!steering) {
      setActive(pendingTurn(clientTurnId, text, botId, sent));
    }
    await postTurn(pending);
  }

  function onInputChange(value: string): void {
    if (historyIndex !== -1) {
      setHistoryIndex(-1);
      draftInputRef.current = "";
    }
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

  async function decideApproval(approved: boolean): Promise<void> {
    if (!approval || approvalBusy) return;
    setApprovalBusy(true);
    try {
      await api.resolveApproval(approval.id, approved);
      setApproval(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApprovalBusy(false);
    }
  }

  // 这些页面都是整屏覆盖层，互斥：打开一个必须先关掉其余的，否则会堆叠。
  function closePages(): void {
    setKnowledgeOpen(false);
    setMemoryOpen(false);
    setVaultOpen(false);
    setSkillsOpen(false);
    setMcpOpen(false);
    setConnectorsOpen(false);
    setScheduledOpen(false);
  }

  function openPage(
    page: "knowledge" | "memory" | "vault" | "skills" | "mcp" | "connectors" | "scheduled",
  ): void {
    closePages();
    setSettingsOpen(false);
    setBotSettingsId(null);
    if (page === "knowledge") setKnowledgeOpen(true);
    if (page === "memory") setMemoryOpen(true);
    if (page === "vault") setVaultOpen(true);
    if (page === "skills") setSkillsOpen(true);
    if (page === "mcp") setMcpOpen(true);
    if (page === "connectors") setConnectorsOpen(true);
    if (page === "scheduled") setScheduledOpen(true);
  }

  function openSettings(): void {
    closePages();
    setDrawerOpen(false);
    setSettingsOpen(true);
  }

  function openBotSettings(
    botSettingsBotId: string,
    tab: BotSettingsTab = "general",
  ): void {
    closePages();
    setSettingsOpen(false);
    setDrawerOpen(false);
    setBotSettingsTab(tab);
    setBotSettingsId(botSettingsBotId);
  }

  function switchBot(nextBotId: string): void {
    closePages();
    if (nextBotId === botId) {
      setDrawerOpen(false);
      return;
    }
    markCompletionSeen(bots.find((entry) => entry.id === botId));
    setDockOpen(false);
    setPanelBotId(null);
    setAttachments([]);
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    setContextPanelOpen(false);
    setModelSearch("");
    flushContext();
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

  const bot = bots.find((entry) => entry.id === botId) ?? bots[0];
  const avatarOf = (id?: string): BotAvatarStyle | undefined =>
    id ? bots.find((entry) => entry.id === id)?.avatar : undefined;
  const mainBotEntry = bots.find((entry) => entry.id === "main") ?? null;
  const otherBots = bots.filter((entry) => entry.id !== "main");
  const botPhase = displayPhaseOf(bot);
  const mainPhase = mainBotEntry ? displayPhaseOf(mainBotEntry) : "idle";
  const savedEffortIndex = EFFORT_LEVELS.findIndex((level) => level.value === effort);
  // 旧设置 auto / off 不在三档里：auto 按 High 展示，off 按 Low 展示；动滑杆后才落成新值
  const effortIndex = savedEffortIndex >= 0 ? savedEffortIndex : effort === "off" ? 0 : 1;
  const effortLabel = EFFORT_LEVELS[effortIndex]?.label ?? "High";
  const contextUsage = snapshot?.contextUsage;
  const contextLimit = contextChars > 0 ? contextChars : contextUsage?.limit ?? 200_000;
  const contextUsed = contextUsage?.used ?? 0;
  const contextRatio = Math.max(0, Math.min(1, contextUsed / Math.max(1, contextLimit)));
  const contextColor =
    contextRatio >= 0.8 ? "#f43f5e" : contextRatio >= 0.5 ? "#f59e0b" : "#10b981";
  // 分段条按「预算」铺：只占用已用量对应的宽度，剩余部分留白
  const contextBarTotal = Math.max(contextLimit, contextUsed, 1);
  const contextIndex = (() => {
    const index = CONTEXT_PRESETS.findIndex((preset) => preset >= contextChars);
    return index < 0 ? CONTEXT_PRESETS.length - 1 : index;
  })();
  const contextCustom = !CONTEXT_PRESETS.includes(contextChars);
  const modelTerm = modelSearch.trim().toLowerCase();
  const visibleModels = modelOptions.filter(
    (name) => !modelTerm || (name + " " + prettyModel(name)).toLowerCase().includes(modelTerm),
  );
  const renderedModels = visibleModels.slice(0, MODEL_RENDER_LIMIT);
  const modelOverflow = visibleModels.length - renderedModels.length;
  const modelGroups = (() => {
    const groups = new Map<string, string[]>();
    for (const name of renderedModels) {
      const provider = modelCatalog[name]?.provider ?? "custom";
      const list = groups.get(provider) ?? [];
      list.push(name);
      groups.set(provider, list);
    }
    const currentProvider = modelCatalog[botModel || meta.model]?.provider ?? "";
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === currentProvider) return -1;
      if (b === currentProvider) return 1;
      return 0;
    });
  })();
  const contextRows = [
    { label: "系统提示词", value: contextUsage?.breakdown.system ?? 0, color: "bg-emerald-400" },
    { label: "工具及 MCP", value: contextUsage?.breakdown.tools ?? 0, color: "bg-amber-400" },
    { label: "对话消息", value: contextUsage?.breakdown.messages ?? 0, color: "bg-violet-400" },
  ];
  const search = botSearch.trim().toLowerCase();
  const filteredOtherBots = search
    ? otherBots.filter(
        (entry) =>
          entry.name.toLowerCase().includes(search) ||
          entry.id.toLowerCase().includes(search) ||
          (entry.group ?? "").toLowerCase().includes(search),
      )
    : otherBots;
  const hasBotGroups = otherBots.some((entry) => Boolean(entry.group?.trim()));
  const groupedOtherBots: Array<[string, BotSummary[]]> = (() => {
    const groups = new Map<string, BotSummary[]>();
    for (const entry of filteredOtherBots) {
      const key = entry.group?.trim() || "未分组";
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === "未分组") return 1;
      if (b === "未分组") return -1;
      return a.localeCompare(b, "zh-CN");
    });
  })();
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

  const emptyChat = turns.length === 0 && !active;
  const composerBlock = (
            <div
              className={
                "relative rounded-[24px] bg-[#f6f6f4] ring-1 ring-black/[0.08] transition focus-within:bg-[#f4f4f2] focus-within:ring-black/[0.16]" +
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
                  <BotAvatar
                    name={candidate.name}
                    seed={candidate.id}
                    avatar={candidate.avatar}
                    phase={displayPhaseOf(candidate)}
                    size={24}
                  />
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
              <div className="rounded-[24px]">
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
                    const target = event.currentTarget;
                    const atStart =
                      target.selectionStart === 0 && target.selectionEnd === 0;
                    const singleLine = !input.includes("\n");
                    if (
                      event.key === "ArrowUp" &&
                      !event.shiftKey &&
                      inputHistory.length > 0 &&
                      (input.length === 0 || atStart || singleLine)
                    ) {
                      event.preventDefault();
                      recallInput(-1);
                      return;
                    }
                    if (
                      event.key === "ArrowDown" &&
                      !event.shiftKey &&
                      historyIndex >= 0
                    ) {
                      event.preventDefault();
                      recallInput(1);
                      return;
                    }
                    if (event.key === "Escape" && historyIndex >= 0) {
                      event.preventDefault();
                      setHistoryIndex(-1);
                      setInput(draftInputRef.current);
                      return;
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
                  placeholder={
                    active
                      ? "插话：主 Bot 会在下一步看到，不会中断当前任务…"
                      : "给 " + bot.name + " 发消息…"
                  }
                  className="thin-scroll max-h-48 min-h-[52px] w-full resize-none bg-transparent px-5 py-[15px] text-[16px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                />
                <div className="relative flex items-center gap-1 px-2.5 pb-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    aria-label="添加附件"
                    title="添加文件或图片"
                  >
                    <PlusIcon size={18} />
                  </button>

                  <div className="ml-auto flex min-w-0 items-center gap-1">
                    <button
                      ref={contextBtnRef}
                      type="button"
                      onClick={toggleContextPanel}
                      aria-label={"上下文用量 " + Math.round(contextRatio * 100) + "%"}
                      title={
                        "上下文 " +
                        Math.round(contextRatio * 100) +
                        "% · " +
                        formatChars(contextUsed) +
                        " / " +
                        formatChars(contextLimit) +
                        " · 点击调整上下文预算"
                      }
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition hover:bg-black/[0.05]"
                    >
                      <svg
                        viewBox="0 0 22 22"
                        className="h-[22px] w-[22px] -rotate-90"
                        aria-hidden="true"
                      >
                        <circle
                          cx="11"
                          cy="11"
                          r="8"
                          fill="none"
                          stroke="rgba(0,0,0,0.1)"
                          strokeWidth="3"
                        />
                        {contextRatio > 0 ? (
                          <circle
                            cx="11"
                            cy="11"
                            r="8"
                            fill="none"
                            stroke={contextColor}
                            strokeWidth="3"
                            strokeLinecap="round"
                            pathLength={1}
                            strokeDasharray={contextRatio + " 1"}
                          />
                        ) : null}
                      </svg>
                    </button>
                    <div
                      className="relative min-w-0"
                      ref={modelPanelRef}
                      onMouseEnter={() => {
                        if (!modelPanelOpen) openModelInfo();
                      }}
                      onMouseLeave={scheduleModelPanelClose}
                    >
                      <button
                        ref={modelChipRef}
                        type="button"
                        onPointerDown={(event) => {
                          pointerTypeRef.current = event.pointerType;
                        }}
                        onClick={() => {
                          if (pointerTypeRef.current === "touch" && modelPanelOpen) {
                            setModelPanelOpen(false);
                          } else {
                            openModelPanel();
                          }
                        }}
                        disabled={modelSaving}
                        className="flex h-8 max-w-[180px] min-w-0 items-center gap-1.5 rounded-full px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-50 sm:max-w-[240px]"
                        aria-label="模型与思考强度"
                        aria-haspopup="dialog"
                        aria-expanded={modelPanelOpen || modelInfoOpen}
                        title={
                          prettyModel(botModel || meta.model) +
                          " · 点击切换模型 / 悬停查看强度与上下文"
                        }
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white">
                          <SparkleIcon size={9} />
                        </span>
                        <span className="truncate font-medium">
                          {prettyModel(botModel || meta.model)}
                        </span>
                        <ChevronDownIcon
                          size={10}
                          className={
                            "shrink-0 text-zinc-400 transition " +
                            (modelPanelOpen ? "rotate-180" : "")
                          }
                        />
                      </button>

                      {modelPanelOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelPanelPos?.right ?? 12,
                            bottom: modelPanelPos?.bottom ?? 80,
                            width: modelPanelPos?.width ?? 380,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <div
                            role="dialog"
                            aria-label="模型设置"
                            className="thin-scroll overflow-y-auto rounded-2xl border border-black/[0.08] bg-white shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                            style={{ maxHeight: modelPanelPos?.maxHeight ?? 560 }}
                          >
                            <div className="px-3.5 pb-3 pt-3">
                              <div className="flex items-center gap-2">
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white">
                                  <SparkleIcon size={12} />
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900">
                                  {prettyModel(botModel || meta.model)}
                                </span>
                                <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-500">
                                  <span
                                    className={
                                      "h-1.5 w-1.5 rounded-full " +
                                      (active ? "bg-amber-400" : "bg-emerald-400")
                                    }
                                  />
                                  {active ? "生成中" : "空闲"}
                                </span>
                              </div>

                              <p className="mt-1 truncate text-[10.5px] text-zinc-500">
                                {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}{" "}
                                ·{" "}
                                <span className="font-mono">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </p>

                              <div className="mt-3 border-t border-black/[0.06] pt-2">
                                <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-400">
                                  <span>切换模型</span>
                                  <span className="tabular-nums">
                                    {modelTerm ? visibleModels.length + " / " : ""}
                                    {modelOptions.length}
                                  </span>
                                </div>
                                {modelOptions.length > 5 ? (
                                  <div className="relative mt-1.5">
                                    <SearchIcon
                                      size={12}
                                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                                    />
                                    <input
                                      value={modelSearch}
                                      onChange={(event) => setModelSearch(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Escape" && modelSearch) {
                                          event.stopPropagation();
                                          setModelSearch("");
                                        }
                                      }}
                                      placeholder="搜索模型名或 ID…"
                                      aria-label="搜索模型"
                                      className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2 text-[11.5px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                                    />
                                  </div>
                                ) : null}
                                <div
                                  data-testid="model-list"
                                  className="thin-scroll mt-1.5 max-h-72 space-y-2 overflow-y-auto pr-0.5"
                                >
                                  {modelOptions.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[11px] text-zinc-500">
                                      模型池为空，请到全局设置里添加
                                    </p>
                                  ) : null}
                                  {modelOptions.length > 0 && visibleModels.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[11px] text-zinc-500">
                                      没有匹配的模型
                                    </p>
                                  ) : null}
                                  {modelGroups.map(([provider, names]) => (
                                    <div key={provider}>
                                      <div className="sticky top-0 z-10 mb-0.5 flex items-center gap-1.5 bg-white/95 px-1 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-400 backdrop-blur">
                                        <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                                        {providerLabel(provider)}
                                        <span className="font-normal normal-case tabular-nums text-zinc-300">
                                          {names.length}
                                        </span>
                                      </div>
                                      <div className="space-y-0.5">
                                        {names.map((name) => {
                                          const current = name === (botModel || meta.model);
                                          return (
                                            <button
                                              key={name}
                                              data-testid="model-option"
                                              type="button"
                                              onClick={() => void changeModel(name)}
                                              aria-current={current ? "true" : undefined}
                                              title={name + " · " + prettyModel(name)}
                                              className={
                                                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition " +
                                                (current
                                                  ? "bg-zinc-900/[0.055] ring-1 ring-inset ring-black/[0.05]"
                                                  : "hover:bg-black/[0.04]")
                                              }
                                            >
                                              <span
                                                className={
                                                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold " +
                                                  (current
                                                    ? "bg-zinc-900 text-white"
                                                    : "bg-black/[0.04] text-zinc-500")
                                                }
                                              >
                                                {prettyModel(name).charAt(0)}
                                              </span>
                                              <span className="min-w-0 flex-1">
                                                <span className="block truncate text-[12px] font-medium leading-4 text-zinc-800">
                                                  {prettyModel(name)}
                                                </span>
                                                <span className="block truncate font-mono text-[9.5px] leading-4 text-zinc-400">
                                                  {name}
                                                </span>
                                              </span>
                                              {current ? (
                                                <span className="flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-600">
                                                  <CheckIcon size={11} /> 当前
                                                </span>
                                              ) : null}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                                {modelOverflow > 0 ? (
                                  <p className="mt-1 px-1 text-[10px] text-zinc-400">
                                    还有 {modelOverflow} 个模型未显示，输入关键词筛选
                                  </p>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setModelPanelOpen(false);
                                    setModelInfoOpen(false);
                                    openSettings();
                                  }}
                                  className="mt-2 flex w-full items-center gap-1.5 border-t border-black/[0.06] pt-2 text-[11px] text-zinc-500 transition hover:text-zinc-900"
                                >
                                  <WrenchIcon size={12} />
                                  <span className="flex-1 text-left">配置自定义模型</span>
                                  <span>›</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : null}
                      {modelInfoOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelInfoPos?.right ?? 12,
                            bottom: modelInfoPos?.bottom ?? 80,
                            width: modelInfoPos?.width ?? 320,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <div
                            ref={modelInfoRef}
                            role="dialog"
                            aria-label="模型详情"
                            className="rounded-2xl border border-black/[0.08] bg-white p-3.5 shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                          >
                            <div className="text-[13px] font-semibold text-zinc-900">
                              {prettyModel(botModel || meta.model)}
                            </div>
                            <div className="mt-2.5 space-y-1.5 text-[11px]">
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">供应商</span>
                                <span className="truncate text-zinc-700">
                                  {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">模型 ID</span>
                                <span className="truncate font-mono text-zinc-700">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </div>
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">思考强度</span>
                                <span className="text-[11.5px] font-semibold text-zinc-900">
                                  {effortLabel}
                                </span>
                              </div>
                              <div className="mt-2 grid grid-cols-3 gap-1">
                                {EFFORT_LEVELS.map((level, index) => {
                                  const selected = index === effortIndex;
                                  return (
                                    <button
                                      key={level.value}
                                      type="button"
                                      aria-label={"思考强度 " + level.label}
                                      aria-pressed={selected}
                                      disabled={effortSaving}
                                      onClick={() => {
                                        if (selected || effortSaving) return;
                                        setEffort(level.value);
                                        void commitEffort(level.value);
                                      }}
                                      className={
                                        "h-7 rounded-lg text-[11px] transition disabled:opacity-50 " +
                                        (selected
                                          ? "bg-zinc-900 font-medium text-white"
                                          : "bg-black/[0.04] text-zinc-600 hover:bg-black/[0.08]")
                                      }
                                    >
                                      {level.label}
                                    </button>
                                  );
                                })}
                              </div>
                              {(() => {
                                const provider = modelCatalog[botModel || meta.model]?.provider;
                                if (!provider || provider === "deepseek" || provider === "openai") {
                                  return null;
                                }
                                return (
                                  <p className="mt-1.5 text-[10px] leading-4 text-zinc-400">
                                    {providerPreset(provider as ModelProvider).label} 暂未映射思考参数。
                                  </p>
                                );
                              })()}
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">上下文</span>
                                <span className="text-[11.5px] font-semibold tabular-nums text-zinc-900">
                                  {formatChars(contextChars)}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={CONTEXT_PRESETS.length - 1}
                                step={1}
                                value={contextIndex}
                                aria-label="上下文预算"
                                title={"上下文预算：" + formatChars(contextLimit) + " 字"}
                                onChange={(event) => {
                                  const next = CONTEXT_PRESETS[Number(event.target.value)];
                                  if (!next) return;
                                  pendingContextRef.current = next;
                                  setContextChars(next);
                                }}
                                onPointerUp={flushContext}
                                onKeyUp={flushContext}
                                onBlur={flushContext}
                                onPointerCancel={flushContext}
                                className="model-range mt-2 w-full"
                                style={
                                  {
                                    "--effort-progress":
                                      (contextIndex / (CONTEXT_PRESETS.length - 1)) * 100 + "%",
                                  } as React.CSSProperties
                                }
                              />
                              <div className="mt-1 flex justify-between text-[10px] text-zinc-400">
                                <span>128K</span>
                                <span>400K</span>
                                <span>1M</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    {contextPanelOpen ? (
                      <div
                        ref={contextPanelRef}
                        className="fixed z-40 max-w-[calc(100vw-24px)]"
                        style={{
                          right: contextPanelPos?.right ?? 12,
                          bottom: contextPanelPos?.bottom ?? 80,
                          width: contextPanelPos?.width ?? 300,
                        }}
                      >
                        <div
                          role="dialog"
                          aria-label="上下文用量"
                          className="thin-scroll overflow-y-auto rounded-2xl border border-black/[0.08] bg-white p-3.5 shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                          style={{ maxHeight: contextPanelPos?.maxHeight ?? 470 }}
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-[12.5px] font-semibold text-zinc-900">
                              上下文用量
                            </span>
                            <span className="text-[10.5px] tabular-nums text-zinc-500">
                              {formatChars(contextUsed)} / {formatChars(contextLimit)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-baseline gap-1.5">
                            <span className="text-[22px] font-semibold tabular-nums text-zinc-900">
                              {(contextRatio * 100).toFixed(1)}%
                            </span>
                            <span className="text-[10.5px] text-zinc-500">已使用</span>
                          </div>
                          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-black/[0.06]">
                            {contextRows.map((row) => (
                              <div
                                key={row.label}
                                className={row.color}
                                title={row.label + " " + formatChars(row.value)}
                                style={{ width: (row.value / contextBarTotal) * 100 + "%" }}
                              />
                            ))}
                          </div>
                          <div className="mt-2.5 space-y-1.5">
                            {contextRows.map((row) => (
                              <div key={row.label} className="flex items-center gap-1.5 text-[11px]">
                                <span
                                  className={"h-1.5 w-1.5 shrink-0 rounded-full " + row.color}
                                />
                                <span className="min-w-0 flex-1 truncate text-zinc-600">
                                  {row.label}
                                </span>
                                <span className="shrink-0 tabular-nums text-zinc-400">
                                  ~{formatChars(row.value)}
                                </span>
                              </div>
                            ))}
                          </div>
                          <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                            <div className="flex items-center justify-between text-[11.5px]">
                              <span className="text-zinc-600">上下文预算</span>
                              <span className="font-medium tabular-nums text-zinc-900">
                                {formatChars(contextLimit)} 字
                                {contextCustom ? (
                                  <span className="ml-1 text-[10px] font-normal text-zinc-400">
                                    自定义
                                  </span>
                                ) : null}
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={CONTEXT_PRESETS.length - 1}
                              step={1}
                              value={contextIndex}
                              aria-label="上下文预算"
                              title={"上下文预算：" + formatChars(contextLimit) + " 字"}
                              onChange={(event) => {
                                const next = CONTEXT_PRESETS[Number(event.target.value)];
                                if (!next) return;
                                pendingContextRef.current = next;
                                setContextChars(next);
                              }}
                              onPointerUp={flushContext}
                              onKeyUp={flushContext}
                              onBlur={flushContext}
                              onPointerCancel={flushContext}
                              className="model-range mt-2 w-full"
                              style={
                                {
                                  "--effort-progress":
                                    (contextIndex / (CONTEXT_PRESETS.length - 1)) * 100 + "%",
                                } as React.CSSProperties
                              }
                            />
                            <div className="mt-1 flex justify-between text-[10px] text-zinc-400">
                              <span>128K</span>
                              <span>400K</span>
                              <span>1M</span>
                            </div>
                            <div className="mt-2 flex items-center gap-1.5">
                              <span className="shrink-0 text-[10.5px] text-zinc-400">自定义</span>
                              <input
                                type="number"
                                min={32}
                                max={2000}
                                step={1}
                                value={contextDraft}
                                onChange={(event) => {
                                  setContextDraft(event.target.value);
                                  setContextDraftError(null);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    applyCustomContext();
                                  }
                                }}
                                onBlur={applyCustomContext}
                                aria-label="自定义上下文预算（K 字）"
                                className="h-7 min-w-0 flex-1 rounded-lg border border-black/[0.1] bg-white px-2 text-[11.5px] tabular-nums text-zinc-800 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                              />
                              <span className="shrink-0 text-[10.5px] text-zinc-400">K 字</span>
                              <button
                                type="button"
                                onClick={applyCustomContext}
                                className="h-7 shrink-0 rounded-lg bg-zinc-900 px-2.5 text-[10.5px] text-white transition hover:bg-zinc-700"
                              >
                                应用
                              </button>
                            </div>
                            {contextDraftError ? (
                              <p className="mt-1 text-[10px] text-rose-500">
                                {contextDraftError}
                              </p>
                            ) : null}
                            <p className="mt-1.5 text-[10px] leading-4 text-zinc-400">
                              到达 70% 自动摘要；预算只影响当前 Bot，圆环显示实时用量。
                            </p>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {active ? (
                      <button
                        type="button"
                        onClick={() => void stop()}
                        disabled={stopping}
                        aria-label={stopping ? "停止中" : "停止"}
                        title={stopping ? "停止中" : "停止"}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        <StopIcon size={12} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void send()}
                      disabled={(!input.trim() && attachments.length === 0) || sending || attachments.some((item) => item.uploading)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white transition hover:scale-[1.05] disabled:cursor-not-allowed disabled:opacity-30"
                      aria-label="发送"
                      title="发送"
                    >
                      <ArrowUpIcon size={17} />
                    </button>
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
                title={"主 Bot · " + mainBotEntry.name + " · " + statusLabel(mainPhase)}
                onClick={() => switchBot(mainBotEntry.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(mainBotEntry.id);
                }}
                className="relative mx-auto mb-1 flex h-10 w-10 items-center justify-center rounded-2xl border border-black/[0.14] bg-black/[0.05]"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar
                    name={mainBotEntry.name}
                    seed={mainBotEntry.id}
                    avatar={mainBotEntry.avatar}
                    phase={mainPhase}
                    size={32}
                    animated
                  />
                </span>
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
                      <BotAvatar
                        name={mainBotEntry.name}
                        seed={mainBotEntry.id}
                        avatar={mainBotEntry.avatar}
                        phase={mainPhase}
                        size={36}
                        animated
                      />
                    </div>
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
                      {statusLabel(mainPhase)} · 和你的主对话
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      openBotSettings(mainBotEntry.id);
                    }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-100 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100"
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

          {!rail ? (
            <div className="mb-2 flex items-center gap-1 px-1">
              <button
                type="button"
                onClick={toggleOtherCollapsed}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-black/[0.04]"
                aria-expanded={!otherCollapsed}
                title={otherCollapsed ? "展开其他 Bot" : "折叠其他 Bot"}
              >
                <ChevronDownIcon
                  size={10}
                  className={
                    "shrink-0 text-zinc-500 transition " +
                    (otherCollapsed ? "-rotate-90" : "")
                  }
                />
                <span className="truncate text-[12px] font-medium tracking-[0.18em] text-zinc-500">
                  其他 BOT · {otherBots.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setCreatingBot(true)}
                className="flex h-6 w-6 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
                aria-label="新建 Bot"
                title="新建 Bot"
              >
                <PlusIcon size={12} />
              </button>
            </div>
          ) : null}
          {!rail && !otherCollapsed ? (
            <div className="relative mb-2 px-1">
              <SearchIcon
                size={12}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400"
              />
              <input
                value={botSearch}
                onChange={(event) => setBotSearch(event.target.value)}
                placeholder="搜索 Bot…"
                spellCheck={false}
                className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-8 pr-7 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
              />
              {botSearch ? (
                <button
                  type="button"
                  onClick={() => setBotSearch("")}
                  className="absolute right-2.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
                  aria-label="清除搜索"
                >
                  <XIcon size={10} />
                </button>
              ) : null}
            </div>
          ) : null}
          {rail
            ? otherBots.map((item) => (
                <OtherBotRow
                  key={item.id}
                  item={item}
                  active={item.id === botId}
                  phase={displayPhaseOf(item)}
                  rail
                  onSelect={() => switchBot(item.id)}
                  onOpenPanel={() => openPanel(item.id)}
                  onOpenSettings={() => openBotSettings(item.id)}
                />
              ))
            : !otherCollapsed
              ? hasBotGroups
                ? filteredOtherBots.length === 0
                  ? (
                      <p className="px-2 py-4 text-center text-[12px] text-zinc-500">
                        没有匹配的 Bot
                      </p>
                    )
                  : groupedOtherBots.map(([group, items]) => {
                      const groupCollapsed =
                        !search &&
                        collapsedGroups.includes(group) &&
                        !items.some((entry) => entry.id === botId);
                      return (
                        <div key={group} className="mb-1">
                          <button
                            type="button"
                            onClick={() => toggleGroup(group)}
                            className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-black/[0.04]"
                            aria-expanded={!groupCollapsed}
                            title={groupCollapsed ? "展开分组" : "折叠分组"}
                          >
                            <ChevronDownIcon
                              size={9}
                              className={
                                "shrink-0 text-zinc-500 transition " +
                                (groupCollapsed ? "-rotate-90" : "")
                              }
                            />
                            <span className="min-w-0 flex-1 truncate text-[11px] font-medium tracking-[0.12em] text-zinc-500">
                              {group}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px text-[10px] text-zinc-500">
                              {items.length}
                            </span>
                          </button>
                          {!groupCollapsed
                            ? items.map((item) => (
                                <OtherBotRow
                                  key={item.id}
                                  item={item}
                                  active={item.id === botId}
                                  phase={displayPhaseOf(item)}
                                  onSelect={() => switchBot(item.id)}
                                  onOpenPanel={() => openPanel(item.id)}
                                  onOpenSettings={() => openBotSettings(item.id)}
                                />
                              ))
                            : null}
                        </div>
                      );
                    })
                : filteredOtherBots.length === 0
                  ? (
                      <p className="px-2 py-4 text-center text-[12px] text-zinc-500">
                        没有匹配的 Bot
                      </p>
                    )
                  : filteredOtherBots.map((item) => (
                      <OtherBotRow
                        key={item.id}
                        item={item}
                        active={item.id === botId}
                        phase={displayPhaseOf(item)}
                        onSelect={() => switchBot(item.id)}
                        onOpenPanel={() => openPanel(item.id)}
                        onOpenSettings={() => openBotSettings(item.id)}
                      />
                    ))
              : null}
        </div>

        <div className="mt-auto border-t border-black/[0.07] px-3 py-3">
          <button
            type="button"
            data-testid="open-scheduled-tasks"
            onClick={() => {
              openPage("scheduled");
              setDrawerOpen(false);
            }}
            aria-label="定时任务"
            title="定时任务"
            className={
              rail
                ? "mx-auto mb-1 flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900"
                : "mb-1 flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-black/[0.045]"
            }
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.03] text-zinc-500">
              <ClockIcon size={14} />
            </span>
            {!rail ? (
              <>
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-700">定时任务</span>
                <span className="text-[11px] text-zinc-500">›</span>
              </>
            ) : null}
          </button>
          {rail ? (
            <button
              type="button"
              onClick={openSettings}
              className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800"
              aria-label="全局设置"
              title="全局设置"
            >
              <SettingsIcon size={15} />
            </button>
          ) : (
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
          )}
        </div>
      </aside>

      <main className="relative flex min-w-0 flex-1 flex-col">
        {error ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-40 flex justify-center px-3 sm:px-6">
            <div className="pointer-events-auto flex w-full max-w-2xl items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-50/95 px-3 py-2 text-[12px] text-rose-700 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.28)] backdrop-blur">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
              {pendingRef.current ? (
                <button
                  type="button"
                  onClick={() => void retry()}
                  className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[12px] hover:bg-rose-500/10"
                >
                  重试发送
                </button>
              ) : (
                <>
                  {error.includes("网络") ? (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        void loadInitial();
                      }}
                      className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[12px] hover:bg-rose-500/10"
                    >
                      重新连接
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setError(null)}
                    className="shrink-0 rounded-md border border-rose-300/20 px-2 py-1 text-[12px] hover:bg-rose-500/10"
                  >
                    关闭
                  </button>
                </>
              )}
            </div>
          </div>
        ) : null}
        <div className={knowledgeOpen || memoryOpen || vaultOpen || skillsOpen || mcpOpen || connectorsOpen || scheduledOpen ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        <header className="flex h-14 shrink-0 items-center border-b border-black/[0.06] px-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-[1000px] items-center gap-3 xl:max-w-[1120px] 2xl:max-w-[1280px]">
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
              <BotAvatar
                name={bot.name}
                seed={bot.id}
                avatar={bot.avatar}
                phase={botPhase}
                size={36}
                animated
              />
            </div>
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[16px] font-semibold tracking-tight">{bot.name}</h1>
              <span className={"status-pill " + statusPillClass(botPhase)}>
                {statusLabel(botPhase)}
              </span>
            </div>
            <p className="hidden truncate text-[13px] text-zinc-500 sm:block">
              持续对话
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-full bg-black/[0.03] px-2 py-1 text-[11px] text-zinc-500 sm:flex">
              <span className={"h-1.5 w-1.5 rounded-full " + connectionDot(connection)} />
              {connectionLabel(connection)}
            </span>
            <button
              type="button"
              onClick={() => openPage("memory")}
              aria-label="长期记忆"
              title="长期记忆"
              className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <SparkleIcon size={15} />
              <span className="hidden text-[11px] sm:inline">记忆</span>
            </button>
            <button
              type="button"
              onClick={() => openPage("knowledge")}
              aria-label="知识库"
              title="知识库"
              className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <FileTextIcon size={15} />
              <span className="hidden text-[11px] sm:inline">知识库</span>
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

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
            }}
            className="chat-scroll h-full overflow-y-auto"
          >
            <div className="mx-auto flex w-full max-w-[1000px] flex-col gap-6 px-4 pb-8 pt-6 xl:max-w-[1120px] 2xl:max-w-[1280px] sm:gap-7 sm:px-6 sm:pb-10 sm:pt-10 lg:px-8">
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
                  botAvatar={bot.avatar}
                  forwardedAvatar={avatarOf(turn.forwardedTo)}
                  forwardedFromAvatar={avatarOf(turn.forwardedBy)}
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
                />
              ))}
              {active ? (
                <TurnBlock
                  turn={active}
                  botId={botId}
                  botName={bot.name}
                  botAvatar={bot.avatar}
                  forwardedAvatar={avatarOf(active.forwardedTo)}
                  forwardedFromAvatar={avatarOf(active.forwardedBy)}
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
            <div className="mx-auto w-full max-w-[1000px] xl:max-w-[1120px] 2xl:max-w-[1280px]">{composerBlock}</div>
          </div>
        )}
        </div>
        {knowledgeOpen ? (
          <KnowledgePage
            botId={botId}
            botName={bot.name}
            onClose={() => setKnowledgeOpen(false)}
            onError={(message) => setError(message)}
          />
        ) : null}
        {memoryOpen ? (
          <MemoryPage
            botId={botId}
            botName={bot.name}
            onClose={() => setMemoryOpen(false)}
            onError={(message) => setError(message)}
          />
        ) : null}
        {vaultOpen ? (
          <VaultPage
            onClose={() => setVaultOpen(false)}
            onError={(message) => setError(message)}
            refreshToken={vaultVersion}
          />
        ) : null}
        {skillsOpen ? (
          <SkillsPage onClose={() => setSkillsOpen(false)} onError={(message) => setError(message)} />
        ) : null}
        {mcpOpen ? (
          <McpPage onClose={() => setMcpOpen(false)} onError={(message) => setError(message)} />
        ) : null}
        {connectorsOpen ? (
          <ConnectorsPage
            onClose={() => setConnectorsOpen(false)}
            onError={(message) => setError(message)}
          />
        ) : null}
        {scheduledOpen ? (
          <ScheduledTasksPage
            onClose={() => setScheduledOpen(false)}
            onError={(message) => setError(message)}
            refreshToken={scheduledVersion}
          />
        ) : null}
      </main>

      <BotDock
        open={dockOpen}
        bots={bots}
        currentBotId={botId}
        selectedBotId={panelBotId}
        onSelect={openPanel}
        onBack={() => setPanelBotId(null)}
        onToggle={() => {
          setDockOpen(false);
          setPanelBotId(null);
        }}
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

      {approval ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="危险操作确认"
            className="relative w-full max-w-xl rounded-2xl border border-black/[0.08] bg-white p-5 shadow-[0_40px_120px_-24px_rgba(0,0,0,0.35)]"
          >
            <div className="text-[15px] font-semibold text-zinc-900">需要确认危险操作</div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              Bot 请求执行 <span className="font-mono text-zinc-800">{approval.tool}</span>
              （风险：{approval.risk}）。确认后本次调用才会执行。
            </p>
            <pre className="thin-scroll mt-3 max-h-52 overflow-auto rounded-xl bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100">
              {approval.input || "{}"}
            </pre>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void decideApproval(false)}
                disabled={approvalBusy}
                className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
              >
                拒绝
              </button>
              <button
                type="button"
                onClick={() => void decideApproval(true)}
                disabled={approvalBusy}
                className="h-9 rounded-lg bg-rose-600 px-3.5 text-[12px] font-medium text-white transition hover:bg-rose-500 disabled:opacity-40"
              >
                {approvalBusy ? "处理中…" : "允许本次执行"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {settingsOpen ? (
        <GlobalSettingsDialog
          meta={meta}
          onClose={() => setSettingsOpen(false)}
          onLogout={() => void logout()}
          onChanged={() => void refreshAfterSettings()}
          onOpenVault={() => {
            openPage("vault");
          }}
          onOpenSkills={() => {
            openPage("skills");
          }}
          onOpenMcp={() => {
            openPage("mcp");
          }}
          onOpenConnectors={() => {
            openPage("connectors");
          }}
        />
      ) : null}
      {botSettingsId ? (
        <BotSettingsDialog
          botId={botSettingsId}
          initialTab={botSettingsTab}
          onClose={() => setBotSettingsId(null)}
          onSaved={() => void refreshAfterSettings()}
          onOpenMcp={() => {
            openPage("mcp");
          }}
          onOpenConnectors={() => {
            openPage("connectors");
          }}
        />
      ) : null}
      {creatingBot ? (
        <CreateBotDialog
          onClose={() => setCreatingBot(false)}
          onCreated={(created) => {
            setCreatingBot(false);
            setActiveBotId(created.id);
            void api.bots().then(setBots);
          }}
        />
      ) : null}
    </div>
  );
}

/** 头像选择器：创建弹窗与 Bot 设置共用 */
function AvatarPicker({
  name,
  shape,
  color,
  onShape,
  onColor,
}: {
  name: string;
  shape: BotAvatarShape;
  color: BotAvatarColor;
  onShape: (shape: BotAvatarShape) => void;
  onColor: (color: BotAvatarColor) => void;
}) {
  return (
    <>
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-[12px] font-medium text-zinc-700">选择图形</span>
        <span className="text-[10.5px] text-zinc-400">{BOT_AVATAR_SHAPES.length} 种</span>
      </div>
      <div className="grid grid-cols-5 gap-1.5">
        {BOT_AVATAR_SHAPES.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => onShape(item)}
            aria-label={"头像形状 " + item}
            aria-pressed={shape === item}
            className={
              "flex h-12 items-center justify-center rounded-2xl transition " +
              (shape === item
                ? "bg-black/[0.06] ring-1 ring-black/[0.18]"
                : "hover:bg-black/[0.04]")
            }
          >
            <BotAvatar
              name={name || "新 Bot"}
              seed={"shape-" + item}
              avatar={{ shape: item, color }}
              size={38}
            />
          </button>
        ))}
      </div>
      <div className="mb-2 mt-4 flex items-center justify-between px-1">
        <span className="text-[12px] font-medium text-zinc-700">选择颜色</span>
        <span className="font-mono text-[10.5px] uppercase text-zinc-400">{color}</span>
      </div>
      <div className="grid grid-cols-6 justify-items-center gap-2.5">
        {BOT_AVATAR_COLORS.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => onColor(item)}
            aria-label={"头像颜色 " + item}
            aria-pressed={color === item}
            className={
              "h-7 w-7 rounded-full transition " +
              (color === item
                ? "ring-2 ring-zinc-400 ring-offset-2 ring-offset-[#fbfbfa]"
                : "ring-1 ring-black/10 hover:scale-105")
            }
            style={{ backgroundColor: item }}
          />
        ))}
      </div>
    </>
  );
}

/** 创建新 Bot：先选头像（形状 + 颜色）与名字，再一次性提交 */
function CreateBotDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (bot: BotSummary) => void;
}) {
  const [name, setName] = useState("");
  const [botId, setBotId] = useState("");
  const [shape, setShape] = useState<BotAvatarShape>("blob");
  const [color, setColor] = useState<BotAvatarColor>("#00BCA6");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    try {
      const trimmedId = botId.trim().toLowerCase();
      const created = await api.createBot({
        name: trimmed,
        ...(trimmedId ? { id: trimmedId } : {}),
        avatar: { shape, color },
      });
      onCreated(created);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setSaving(false);
    }
  }

  const previewName = name.trim() || "新 Bot";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center sm:p-6"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="创建新 Bot"
        className="fade-in thin-scroll flex max-h-[92dvh] w-full max-w-[440px] flex-col overflow-y-auto rounded-t-[28px] border border-black/[0.08] bg-[#fbfbfa] px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-4 shadow-[0_30px_90px_-20px_rgba(0,0,0,0.4)] sm:rounded-[28px] sm:px-7 sm:pb-7 sm:pt-5"
      >
        <div className="grid shrink-0 grid-cols-[32px_1fr_32px] items-center">
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭创建弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-black/[0.06] text-zinc-600 transition hover:bg-black/[0.1] hover:text-zinc-900"
          >
            <XIcon size={15} />
          </button>
          <h2 className="text-center text-[15px] font-semibold text-zinc-900">创建新 Bot</h2>
          <span />
        </div>

        <form
          className="mt-4 flex flex-col items-center"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <BotAvatar
            name={previewName}
            seed="create-preview"
            avatar={{ shape, color }}
            size={132}
            className="mt-1 drop-shadow-[0_18px_30px_rgba(0,0,0,0.10)]"
          />

          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            placeholder="为 Bot 取个名字"
            aria-label="Bot 名字"
            spellCheck={false}
            className="mt-5 h-12 w-full rounded-2xl border border-black/[0.06] bg-white px-4 text-center text-[15px] text-zinc-900 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
          />

          <div className="mt-3 w-full">
            <input
              value={botId}
              onChange={(event) => setBotId(event.target.value)}
              maxLength={64}
              placeholder="内部 ID（可选，如 kaifa）"
              aria-label="内部 ID"
              spellCheck={false}
              className="h-10 w-full rounded-xl border border-black/[0.06] bg-white px-4 text-center text-[13px] text-zinc-800 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
            />
            <p className="mt-1.5 text-center text-[11px] leading-4 text-zinc-500">
              小写字母、数字、点、下划线和连字符。留空时按名字生成；中文名会得到 bot-xxxx，建议自己填一个好记的。
            </p>
          </div>

          <div className="mt-5 w-full">
            <AvatarPicker
              name={previewName}
              shape={shape}
              color={color}
              onShape={setShape}
              onColor={setColor}
            />
          </div>

          {error ? (
            <p className="mt-4 w-full rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] leading-5 text-rose-600">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={!name.trim() || saving}
            className="mt-6 h-12 w-full rounded-full bg-zinc-700 text-[14px] font-medium text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35"
          >
            {saving ? "创建中…" : "创建"}
          </button>
        </form>
      </div>
    </div>
  );
}

/** 全局设置（左下角入口）：多供应商模型 + 通用默认值 + 远程连接 + 运行信息 */
function GlobalSettingsDialog({
  meta,
  onClose,
  onLogout,
  onChanged,
  onOpenVault,
  onOpenSkills,
  onOpenMcp,
  onOpenConnectors,
}: {
  meta: WebMeta;
  onClose: () => void;
  onLogout: () => void;
  onChanged: () => void;
  onOpenVault: () => void;
  onOpenSkills: () => void;
  onOpenMcp: () => void;
  onOpenConnectors: () => void;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<
    "models" | "general" | "data" | "remote" | "about"
  >("general");
  const [modelEditorOpen, setModelEditorOpen] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);

  // 模型编辑草稿
  const [editingName, setEditingName] = useState<string | null>(null);
  const [mName, setMName] = useState("");
  const [mProvider, setMProvider] = useState<ModelProvider>("deepseek");
  const [mModel, setMModel] = useState("");
  const [mBaseUrl, setMBaseUrl] = useState("https://api.deepseek.com");
  const [mApiKey, setMApiKey] = useState("");
  const [mTesting, setMTesting] = useState(false);
  const [mTestResult, setMTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 通用默认值草稿
  const [gSteps, setGSteps] = useState("16");
  const [gTools, setGTools] = useState("32");
  const [gWorkspace, setGWorkspace] = useState("");
  const [gHostName, setGHostName] = useState("hl");
  const [gFontSize, setGFontSize] = useState<SettingsView["uiFontSize"]>("md");

  // 远程
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [lanInfo, setLanInfo] = useState<LanInfo | null>(null);
  const [homeInfo, setHomeInfo] = useState<HomeInfo | null>(null);
  const [gHome, setGHome] = useState("");
  const [homeBusy, setHomeBusy] = useState(false);
  const [homeNotice, setHomeNotice] = useState<string | null>(null);
  const [lanBusy, setLanBusy] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateStatusView | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  function applyView(next: SettingsView): void {
    setView(next);
    setGSteps(String(next.maxSteps));
    setGTools(String(next.maxToolCalls));
    setGWorkspace(next.defaultWorkspace);
    setGHostName(next.hostName);
    setGFontSize(next.uiFontSize);
  }

  useEffect(() => {
    api
      .settings()
      .then(applyView)
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
    api
      .home()
      .then((info) => {
        setHomeInfo(info);
        setGHome(info.current || info.defaultPath || "");
      })
      .catch(() => undefined);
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
      const [info, lan] = await Promise.all([api.remote(), api.lan().catch(() => null)]);
      setRemote(info);
      setLanInfo(lan);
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

  async function enableLan(enabled: boolean): Promise<void> {
    if (lanBusy) return;
    setLanBusy(true);
    setError(null);
    try {
      setLanInfo(await api.setLan(enabled));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLanBusy(false);
    }
  }

  async function relaunchApp(): Promise<void> {
    try {
      await api.relaunch();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function checkUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateState(null);
    try {
      setUpdateState(await api.updateCheck());
    } catch (caught) {
      setUpdateState({
        status: "error",
        current: meta.host?.version ?? "0.0.0",
        message: caught instanceof Error ? caught.message : String(caught),
      });
    } finally {
      setUpdateBusy(false);
    }
  }

  async function downloadUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
      const result = await api.updateDownload();
      setUpdateState((prev) =>
        prev ? { ...prev, message: result.message ?? "已开始下载" } : prev,
      );
    } catch (caught) {
      setUpdateState((prev) =>
        prev
          ? {
              ...prev,
              status: "error",
              message: caught instanceof Error ? caught.message : String(caught),
            }
          : prev,
      );
    } finally {
      setUpdateBusy(false);
    }
  }

  async function saveHome(): Promise<void> {
    if (homeBusy) return;
    const target = gHome.trim();
    if (!target) {
      setError("请填写配置目录");
      return;
    }
    setHomeBusy(true);
    setError(null);
    try {
      const next = await api.setHome(target);
      setHomeInfo(next);
      setHomeNotice("配置目录已更新，重启应用后生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setHomeBusy(false);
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
    setMTestResult(null);
  }

  function beginEdit(entry: SettingsView["models"][number]): void {
    setEditingName(entry.name);
    setMName(entry.name);
    setMProvider(entry.provider);
    setMModel(entry.model);
    setMBaseUrl(entry.baseUrl);
    setMApiKey("");
    setMTestResult(null);
    setError(null);
    setModelDropdownOpen(false);
    setModelEditorOpen(true);
  }

  function openAddModel(): void {
    resetModelForm();
    setError(null);
    setModelDropdownOpen(false);
    setModelEditorOpen(true);
  }

  async function testModelConnection(): Promise<void> {
    const model = mModel.trim();
    const baseUrl = mBaseUrl.trim();
    if (!model || !/^https?:\/\//.test(baseUrl)) {
      setMTestResult({ ok: false, message: "请先填写模型 ID 与合法接口地址" });
      return;
    }
    setMTesting(true);
    setMTestResult(null);
    try {
      const result = await api.testModel({
        ...(editingName ? { name: editingName } : {}),
        provider: mProvider,
        model,
        baseUrl,
        ...(mApiKey.trim() ? { apiKey: mApiKey.trim() } : {}),
      });
      setMTestResult(
        result.ok
          ? { ok: true, message: "连接成功 · " + result.latencyMs + " ms" }
          : {
              ok: false,
              message:
                (result.error?.code ? result.error.code + " · " : "") +
                (result.error?.message ?? "连接失败"),
            },
      );
    } catch (caught) {
      setMTestResult({
        ok: false,
        message: caught instanceof Error ? caught.message : String(caught),
      });
    } finally {
      setMTesting(false);
    }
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
    setModelEditorOpen(false);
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
      uiFontSize: gFontSize,
    });
  }

  async function exportBackup(): Promise<void> {
    if (backupBusy) return;
    setBackupBusy(true);
    setBackupNotice(null);
    setError(null);
    try {
      const blob = await api.downloadBackup();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = "hl-backup-" + new Date().toISOString().slice(0, 10) + ".json";
      anchor.click();
      URL.revokeObjectURL(href);
      setBackupNotice("备份已开始下载。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
    }
  }

  async function restoreBackupFile(file: File): Promise<void> {
    if (backupBusy) return;
    if (!window.confirm("导入会覆盖当前 host 数据，并在下一次启动时生效。继续吗？")) {
      return;
    }
    setBackupBusy(true);
    setBackupNotice(null);
    setError(null);
    try {
      const text = await file.text();
      const bundle: unknown = JSON.parse(text);
      await api.restoreBackup(bundle);
      setBackupNotice("备份已导入；重启 host 或桌面端后生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
      if (backupInputRef.current) backupInputRef.current.value = "";
    }
  }

  const groupedModels = (() => {
    const groups = new Map<string, SettingsView["models"]>();
    for (const entry of view?.models ?? []) {
      const list = groups.get(entry.provider) ?? [];
      list.push(entry);
      groups.set(entry.provider, list);
    }
    return [...groups.entries()];
  })();

  const navItems: Array<{
    key:
      | "models"
      | "general"
      | "data"
      | "remote"
      | "about"
      | "vault"
      | "skills"
      | "mcp"
      | "connectors";
    label: string;
  }> = [
    { key: "general", label: "通用" },
    { key: "models", label: "模型" },
    { key: "data", label: "数据" },
    { key: "vault", label: "保管库" },
    { key: "skills", label: "Skills" },
    { key: "mcp", label: "MCP" },
    { key: "connectors", label: "连接器" },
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
    <>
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
              onClick={() => {
                if (item.key === "vault") {
                  onOpenVault();
                  return;
                }
                if (item.key === "skills") {
                  onOpenSkills();
                  return;
                }
                if (item.key === "mcp") {
                  onOpenMcp();
                  return;
                }
                if (item.key === "connectors") {
                  onOpenConnectors();
                  return;
                }
                setSection(item.key);
              }}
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
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                    模型
                  </div>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    {view?.models.length ?? 0} 个模型 · 默认 {view?.model ?? "…"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openAddModel}
                  data-testid="add-model"
                  className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700"
                >
                  <PlusIcon size={12} /> 添加模型
                </button>
              </div>

              <div className="space-y-4">
                {groupedModels.map(([provider, entries]) => (
                  <section key={provider}>
                    <div className="mb-2 flex items-center gap-2">
                      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[9px] font-semibold text-white">
                        {providerLabel(provider).charAt(0)}
                      </span>
                      <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
                        {providerLabel(provider)}
                      </span>
                      <span className="text-[10px] tabular-nums text-zinc-400">{entries.length}</span>
                    </div>
                    <div className="space-y-1.5">
                      {entries.map((entry) => {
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
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 truncate text-[13px] font-medium text-zinc-900">
                                    {entry.name}
                                  </span>
                                  {active ? (
                                    <span className="shrink-0 rounded-full bg-zinc-900 px-1.5 py-px text-[9.5px] text-white">
                                      默认
                                    </span>
                                  ) : null}
                                  {entry.hasApiKey ? (
                                    <span className="shrink-0 rounded-full bg-emerald-500/10 px-1.5 py-px text-[9.5px] text-emerald-700">
                                      密钥已配置
                                    </span>
                                  ) : entry.provider === "deepseek" ? (
                                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[9.5px] text-zinc-500">
                                      使用全局 Key
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => beginEdit(entry)}
                                      title="点击补全 API Key"
                                      className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-px text-[9.5px] text-amber-700 transition hover:bg-amber-500/20"
                                    >
                                      待配置密钥
                                    </button>
                                  )}
                                </div>
                                <div className="mt-1 truncate font-mono text-[10.5px] text-zinc-500">
                                  {entry.model} · {entry.baseUrl}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {!active ? (
                                  <button
                                    type="button"
                                    onClick={() => void patch({ model: entry.name })}
                                    disabled={saving}
                                    className="rounded-md px-1.5 py-1 text-[10.5px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 disabled:opacity-40"
                                  >
                                    设为默认
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => beginEdit(entry)}
                                  aria-label={"编辑模型 " + entry.name}
                                  title="编辑"
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-800"
                                >
                                  <WrenchIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void removeModel(entry.name)}
                                  disabled={saving || (view?.models.length ?? 0) <= 1}
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-30"
                                  aria-label={"删除模型 " + entry.name}
                                >
                                  <TrashIcon size={11} />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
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
                  配置目录
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    value={gHome}
                    onChange={(event) => {
                      setGHome(event.target.value);
                      setHomeNotice(null);
                    }}
                    spellCheck={false}
                    disabled={!homeInfo?.supported}
                    placeholder={homeInfo?.defaultPath ?? "~/.hl"}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => void saveHome()}
                    disabled={homeBusy || !homeInfo?.supported}
                    className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    {homeBusy ? "保存中…" : "保存"}
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  配置与数据根目录（web/、bots/、skills/、logs/），默认 ~/.hl，支持 ~
                  和相对路径。修改后需重启应用生效。
                  {homeInfo?.supported ? null : " Web 版请用环境变量 HL_HOME 修改。"}
                </p>
                {homeNotice ? (
                  <div className="mt-2 flex items-center gap-2 text-[11px] text-sky-700">
                    <span>{homeNotice}</span>
                    <button
                      type="button"
                      onClick={() => void relaunchApp()}
                      className="rounded-lg border border-sky-700/30 bg-white/70 px-2 py-1 text-[11px] text-sky-800 transition hover:bg-white"
                    >
                      立即重启
                    </button>
                  </div>
                ) : null}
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

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  界面字号
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {[
                    { value: "sm" as const, label: "标准" },
                    { value: "md" as const, label: "较大" },
                    { value: "lg" as const, label: "特大" },
                  ].map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => {
                        setGFontSize(option.value);
                        void patch({ uiFontSize: option.value });
                      }}
                      disabled={saving}
                      className={
                        "rounded-xl px-3 py-2.5 text-[12px] transition disabled:opacity-40 " +
                        (gFontSize === option.value
                          ? "bg-white font-medium text-zinc-900 ring-1 ring-black/[0.12] shadow-sm"
                          : "bg-white/60 text-zinc-600 ring-1 ring-black/[0.06] hover:bg-white")
                      }
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-[11px] leading-4 text-zinc-500">
                  同时作用于电脑和手机，选中即保存。标准为当前大小，较大约 +8%，特大 约 +16%。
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

          {/* 数据备份 */}
          {section === "data" ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  导出备份
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                  导出 host 数据、Bot 记忆/知识库和技能库为 JSON。配置文件和日志不包含在内。
                </p>
                <button
                  type="button"
                  onClick={() => void exportBackup()}
                  disabled={backupBusy}
                  className="mt-3 h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                >
                  {backupBusy ? "处理中…" : "下载备份"}
                </button>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  导入备份
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                  导入后会覆盖当前数据；需要重启 host 或桌面端才生效，运行中的对话不会被立即覆盖。
                </p>
                <input
                  ref={backupInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void restoreBackupFile(file);
                  }}
                />
                <button
                  type="button"
                  onClick={() => backupInputRef.current?.click()}
                  disabled={backupBusy}
                  className="mt-3 h-9 rounded-lg border border-black/10 bg-white px-3.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                >
                  选择备份文件
                </button>
              </section>

              {backupNotice ? (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-700">
                  {backupNotice}
                </div>
              ) : null}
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
                      {lanInfo?.supported ? (
                        <>
                          <p className="mt-1.5 text-[12px] leading-5 text-amber-900/80">
                            桌面端默认只监听本机地址。开启局域网访问并重启应用后，同一 Wi-Fi
                            下的手机即可扫码连接。
                          </p>
                          <button
                            type="button"
                            onClick={() => void enableLan(true)}
                            disabled={lanBusy}
                            className="mt-2 rounded-lg border border-amber-700/30 bg-white/70 px-3 py-1.5 text-[12px] text-amber-900 transition hover:bg-white disabled:opacity-50"
                          >
                            {lanBusy ? "开启中…" : "开启局域网访问"}
                          </button>
                        </>
                      ) : (
                        <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[12px] leading-5 text-amber-900/80">
                          <li>用 pnpm web --lan 重启服务，监听局域网地址</li>
                          <li>手机与电脑连接同一个 Wi-Fi</li>
                          <li>回到这里刷新二维码或复制链接</li>
                        </ol>
                      )}
                    </div>
                  </div>
                </div>
              ) : null}

              {lanInfo?.restartRequired ? (
                <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-4">
                  <p className="text-[12px] leading-5 text-sky-900">
                    局域网访问已写入配置，重启应用后生效。
                  </p>
                  <button
                    type="button"
                    onClick={() => void relaunchApp()}
                    className="mt-2 rounded-lg border border-sky-700/30 bg-white/70 px-3 py-1.5 text-[12px] text-sky-900 transition hover:bg-white"
                  >
                    立即重启
                  </button>
                </div>
              ) : null}

              {remote && remote.enabled ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      已开启局域网访问 · 仅同一网络可用
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void enableLan(false)}
                        disabled={lanBusy}
                        className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
                      >
                        {lanBusy ? "处理中…" : "关闭局域网访问"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void loadRemote()}
                        className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        刷新二维码
                      </button>
                    </div>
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
                <InfoTile label="版本" value={"v" + (meta.host?.version ?? "0.0.0")} />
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

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12px] text-zinc-700">版本与更新</div>
                    <p className="mt-0.5 text-[11px] text-zinc-500">
                      当前 v{meta.host?.version ?? "0.0.0"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void checkUpdate()}
                    disabled={updateBusy}
                    className="h-8 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    {updateBusy ? "检查中…" : "检查更新"}
                  </button>
                </div>
                {updateState ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] leading-5 text-zinc-500">
                    {updateState.status === "latest" ? <span>已是最新版本</span> : null}
                    {updateState.status === "available" ? (
                      <span>发现新版本 v{updateState.latest ?? ""}</span>
                    ) : null}
                    {updateState.status === "unsupported" ? (
                      <span>{updateState.message ?? "当前运行方式不支持自动更新"}</span>
                    ) : null}
                    {updateState.status === "error" ? (
                      <span>检查失败：{updateState.message ?? "未知错误"}</span>
                    ) : null}
                    {updateState.message && updateState.status === "available" ? (
                      <span>{updateState.message}</span>
                    ) : null}
                    {updateState.status === "available" ? (
                      <button
                        type="button"
                        onClick={() => void downloadUpdate()}
                        disabled={updateBusy}
                        className="rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] text-white transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        下载更新
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </section>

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
    {modelEditorOpen ? (
      <div className="fixed inset-0 z-[60] flex items-center justify-center px-4">
        <button
          type="button"
          aria-label="关闭模型编辑"
          onClick={() => setModelEditorOpen(false)}
          className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        />
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingName ? "编辑模型" : "添加模型"}
          data-testid="model-editor"
          className="relative flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_40px_120px_-24px_rgba(0,0,0,0.28)]"
        >
          <div className="flex shrink-0 items-start gap-3 border-b border-black/[0.07] px-5 py-4">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-600">
              <WrenchIcon size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-[15px] font-semibold text-zinc-900">
                {editingName ? "编辑模型" : "添加模型"}
              </h3>
              <p className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                选择供应商会自动填入接口地址与常用模型，只需补全 API Key
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModelEditorOpen(false)}
              aria-label="关闭模型编辑窗口"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05]"
            >
              <XIcon size={15} />
            </button>
          </div>

          <div
            className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4"
            onClick={(event) => {
              if (!(event.target as HTMLElement).closest("[data-model-combo]")) {
                setModelDropdownOpen(false);
              }
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11px] text-zinc-500">提供商</span>
                <select
                  value={mProvider}
                  onChange={(event) => {
                    const provider = event.target.value as ModelProvider;
                    const preset = providerPreset(provider);
                    setMProvider(provider);
                    setMBaseUrl(preset.baseUrl);
                    setMModel((current) =>
                      current.trim() ? current : (preset.models[0] ?? current),
                    );
                    setModelDropdownOpen(false);
                  }}
                  aria-label="提供商"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                >
                  {MODEL_PROVIDER_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                <span
                  className="mt-1 block truncate text-[10.5px] leading-4 text-zinc-400"
                  title={providerPreset(mProvider).hint}
                >
                  {providerPreset(mProvider).hint}
                </span>
              </label>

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

              <label className="block sm:col-span-2" data-model-combo>
                <span className="text-[11px] text-zinc-500">
                  模型 ID（下拉选预设，或直接输入供应商最新 ID）
                </span>
                <div className="relative mt-1">
                  <input
                    value={mModel}
                    onChange={(event) => setMModel(event.target.value)}
                    spellCheck={false}
                    aria-label="模型 ID"
                    placeholder={providerPreset(mProvider).models[0] ?? "model-id"}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white py-2 pl-2.5 pr-9 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setModelDropdownOpen((open) => !open)}
                    aria-label="展开模型 ID 列表"
                    aria-expanded={modelDropdownOpen}
                    className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05]"
                  >
                    <ChevronDownIcon
                      size={12}
                      className={modelDropdownOpen ? "rotate-180 transition" : "transition"}
                    />
                  </button>
                  {modelDropdownOpen ? (
                    <div className="thin-scroll absolute z-20 mt-1 max-h-52 w-full overflow-y-auto rounded-lg border border-black/[0.08] bg-white p-1 shadow-[0_16px_40px_-12px_rgba(0,0,0,0.2)]">
                      {providerPreset(mProvider).models.map((model) => (
                        <button
                          key={model}
                          type="button"
                          onClick={() => {
                            setMModel(model);
                            setModelDropdownOpen(false);
                          }}
                          className={
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] transition " +
                            (mModel === model
                              ? "bg-black/[0.05] text-zinc-900"
                              : "text-zinc-600 hover:bg-black/[0.03]")
                          }
                        >
                          <span className="min-w-0 flex-1 truncate">{model}</span>
                          {mModel === model ? (
                            <CheckIcon size={11} className="shrink-0 text-emerald-500" />
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </label>

              <label className="block sm:col-span-2">
                <span className="text-[11px] text-zinc-500">接口地址</span>
                <input
                  value={mBaseUrl}
                  onChange={(event) => setMBaseUrl(event.target.value)}
                  spellCheck={false}
                  aria-label="接口地址"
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

              {error ? (
                <div className="sm:col-span-2 rounded-lg bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700">
                  {error}
                </div>
              ) : null}
              {mTestResult ? (
                <div
                  className={
                    "sm:col-span-2 rounded-lg px-3 py-2 text-[11px] " +
                    (mTestResult.ok
                      ? "bg-emerald-500/10 text-emerald-700"
                      : "bg-rose-500/10 text-rose-700")
                  }
                >
                  {mTestResult.message}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 border-t border-black/[0.07] px-5 py-3">
            <button
              type="button"
              onClick={() => {
                resetModelForm();
                setModelEditorOpen(false);
              }}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void testModelConnection()}
              disabled={mTesting || saving}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              {mTesting ? "测试中…" : "测试连接"}
            </button>
            <button
              type="button"
              onClick={() => void saveModel()}
              disabled={saving || mTesting}
              className="h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
            >
              {editingName ? "保存修改" : "添加模型"}
            </button>
            <p className="min-w-0 flex-1 text-[10.5px] leading-4 text-zinc-400">
              DeepSeek 留空 Key 时使用全局密钥；指向本机的服务无需 Key。
            </p>
          </div>
        </div>
      </div>
    ) : null}
    </>
  );
}

/** 从 mcp.<server>.<tool> 中取出 server 名 */
function mcpServerOf(toolName: string): string {
  const rest = toolName.startsWith("mcp.") ? toolName.slice(4) : toolName;
  const index = rest.indexOf(".");
  return index >= 0 ? rest.slice(0, index) : rest;
}

/** Bot 专属设置（右键 Bot 卡片）：名字、工作目录、选用模型 */
/** 解析 run 日志的 JSONL，抽出可读事件；非法行按纯文本展示 */
type RunEntry = {
  kind: "goal" | "thought" | "message" | "tool" | "result" | "usage" | "raw";
  title: string;
  text: string;
};

/** ACP 把思考/回答按词推送；这里合并连续同类 chunk，并滤掉纯协议噪音 */
function parseRunLog(raw: string): RunEntry[] {
  type Chunk = { kind: RunEntry["kind"]; text: string };
  const chunks: Chunk[] = [];
  const toolById = new Map<string, number>();

  const textOf = (value: unknown): string => {
    const content = value as { type?: string; text?: string } | undefined;
    if (content?.type === "text" && typeof content.text === "string") return content.text;
    if (typeof value === "string") return value;
    return "";
  };

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let update: Record<string, unknown>;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      update = (obj.update ?? obj) as Record<string, unknown>;
    } catch {
      const text = trimmed.replace(/^\[(timeout|error)\]/, "").trim();
      if (text) chunks.push({ kind: "raw", text });
      continue;
    }

    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    switch (kind) {
      case "agent_thought_chunk":
      case "agent_message_chunk": {
        const text = textOf(update.content);
        if (text) chunks.push({ kind: kind === "agent_thought_chunk" ? "thought" : "message", text });
        break;
      }
      case "tool_call": {
        const id = String(update.toolCallId ?? "");
        const title = typeof update.title === "string" ? update.title : "工具调用";
        // 只保留标题，详细参数在 tool_call_update 里会补上
        const index = chunks.push({ kind: "tool", text: title });
        if (id) toolById.set(id, index - 1);
        break;
      }
      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        const index = toolById.get(id);
        const status = typeof update.status === "string" ? update.status : "";
        const content = update.content as Array<{ type?: string; text?: string; content?: string }> | undefined;
        const detail = (content ?? [])
          .map((c) => (typeof c.content === "string" ? c.content : textOf(c.text)))
          .filter(Boolean)
          .join("\n")
          .trim();
        if (detail) {
          // 结果单独成条，工具本身保留标题，便于看出「做了什么 → 得到什么」
          chunks.push({ kind: "result", text: detail.slice(0, 4000) });
        } else if (index !== undefined && status) {
          const existing = chunks[index]!;
          if (status === "completed") existing.text = `✓ ${existing.text}`;
          else if (status === "failed") existing.text = `✗ ${existing.text}`;
        }
        break;
      }
      case "session_info_update": {
        const title = typeof update.title === "string" ? update.title : "";
        // 任务 brief 以 "## 目标" 开头，提取出来当首条展示
        if (title.startsWith("## 目标")) {
          chunks.push({ kind: "goal", text: title.replace(/\s+/g, " ").slice(0, 800) });
        }
        break;
      }
      case "usage_update": {
        const used = Number(update.used);
        const size = Number(update.size);
        if (Number.isFinite(used) && Number.isFinite(size) && size > 0 && used > 0) {
          chunks.push({ kind: "usage", text: `上下文 ${Math.round((used / size) * 100)}%` });
        }
        break;
      }
      // session_info_update 的空标题、available_commands_update、plan 等一律忽略
      default:
        break;
    }
  }

  // 合并连续同类 chunk，避免逐词刷屏
  const merged: RunEntry[] = [];
  for (const chunk of chunks) {
    const last = merged[merged.length - 1];
    if (last && last.kind === chunk.kind && (chunk.kind === "thought" || chunk.kind === "message" || chunk.kind === "raw")) {
      last.text += chunk.text;
    } else {
      merged.push({ kind: chunk.kind, title: "", text: chunk.text });
    }
  }
  return merged.filter((entry) => entry.text.trim());
}

type TerminalLine = {
  who: "you" | "agent" | "system";
  text: string;
  kind?: RunEntry["kind"];
};

/** 把历史执行记录转成终端行；kind 保留下来供渲染时选 CLI 风格符号 */
function runEntriesToLines(entries: RunEntry[]): TerminalLine[] {
  return entries.map((entry) => ({
    who: entry.kind === "message" ? "agent" : "system",
    text: entry.text,
    kind: entry.kind,
  }));
}

/** 单行终端渲染：模仿 pi / codebuddy 的 TUI 排版 */
function TerminalLineView({ line }: { line: TerminalLine }) {
  const kind = line.kind;
  if (kind === "goal") {
    return (
      <div className="mb-2 border-y border-zinc-800 py-2 text-[11px] leading-relaxed text-zinc-400">
        <span className="mr-2 text-amber-500/80">◆</span>
        {line.text}
      </div>
    );
  }
  if (kind === "tool") {
    return (
      <div className="mt-2 flex gap-2 text-[11.5px] text-zinc-300">
        <span className="shrink-0 select-none text-sky-400">●</span>
        <span className="min-w-0 break-all font-mono">{line.text}</span>
      </div>
    );
  }
  if (kind === "result") {
    return (
      <div className="mb-2 ml-4 border-l-2 border-zinc-700 pl-3 font-mono text-[11px] leading-relaxed text-zinc-400">
        {line.text}
      </div>
    );
  }
  if (kind === "thought") {
    return (
      <div className="my-1 text-[11.5px] italic leading-relaxed text-zinc-600">
        <span className="mr-2 select-none">┊</span>
        {line.text}
      </div>
    );
  }
  if (kind === "usage") {
    return <div className="py-1 text-[10px] text-zinc-600">{line.text}</div>;
  }
  if (line.who === "you") {
    return (
      <div className="mt-3 flex gap-2 text-[12px] text-emerald-300">
        <span className="shrink-0 select-none">❯</span>
        <span className="min-w-0 whitespace-pre-wrap break-words">{line.text}</span>
      </div>
    );
  }
  return (
    <div className="my-1 flex gap-2 text-[12px] leading-relaxed text-zinc-200">
      <span className="shrink-0 select-none text-zinc-600">·</span>
      <span className="min-w-0 whitespace-pre-wrap break-words">{line.text}</span>
    </div>
  );
}

function CodeAgentSessionDialog({
  botId,
  provider,
  onClose,
}: {
  botId: string;
  provider: CodeAgentProviderView;
  onClose: () => void;
}) {
  const [runs, setRuns] = useState<Array<{ taskId: string; updatedAt: number; bytes: number }>>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [log, setLog] = useState<RunEntry[]>([]);
  const [attached, setAttached] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [input, setInput] = useState("");
  const [lines, setLines] = useState<TerminalLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api
      .codeAgentRuns(botId, provider.provider)
      .then((list) => {
        setRuns(list);
        if (list.length > 0) setSelected(list[0]!.taskId);
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, [botId, provider.provider]);

  useEffect(() => {
    if (!selected) return;
    let alive = true;
    api
      .codeAgentRunLog(botId, selected)
      .then((raw) => {
        if (alive) setLog(parseRunLog(raw));
      })
      .catch((caught) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [botId, selected]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines, log]);

  async function attach(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const info = await api.attachCodeAgent(botId);
      setAttached(true);
      setSessionId(info.sessionId);
      // 先取历史执行记录，让接管界面直接带上之前的对话，而不是从空白开始
      let history: TerminalLine[] = [];
      if (selected) {
        try {
          const raw = await api.codeAgentRunLog(botId, selected);
          history = runEntriesToLines(parseRunLog(raw));
        } catch {
          // 历史读取失败不影响接管
        }
      }
      setLines([
        ...history,
        { who: "system", text: `—— 以上为历史记录 · 已接管会话 ${info.sessionId}（不是新会话）——` },
      ]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function detach(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.detachCodeAgent(botId);
      setAttached(false);
      setLines([]);
      const list = await api.codeAgentRuns(botId, provider.provider);
      setRuns(list);
      if (list.length > 0) setSelected(list[0]!.taskId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function send(): Promise<void> {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    setError(null);
    setLines((current) => [...current, { who: "you", text }]);
    try {
      const result = await api.sendToCodeAgent(botId, text);
      if (result.text) setLines((current) => [...current, { who: "agent", text: result.text }]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <div className="flex h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold">{provider.label} 会话</h3>
            <p className="truncate text-[12px] text-zinc-500">
              {attached ? `已接管 · ${sessionId}` : "历史执行记录；可接管当前会话直接操作"}
            </p>
          </div>
          {attached ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void detach()}
              className="h-9 rounded-xl bg-zinc-900 px-4 text-[12px] font-medium text-white disabled:opacity-50"
            >
              退出接管
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void attach()}
              className="h-9 rounded-xl bg-zinc-900 px-4 text-[12px] font-medium text-white disabled:opacity-50"
            >
              接管会话
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
            aria-label="关闭"
          >
            <XIcon size={14} />
          </button>
        </header>

        {error ? (
          <div className="mx-5 mt-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
            {error}
          </div>
        ) : null}

        {attached ? (
          <div className="flex min-h-0 flex-1 flex-col bg-zinc-950 px-5 py-4 font-mono text-[12px] text-zinc-100">
            {runs.length > 1 ? (
              <div className="thin-scroll mb-3 flex shrink-0 gap-1.5 overflow-x-auto border-b border-zinc-800 pb-2">
                <span className="shrink-0 py-1 text-[10px] text-zinc-500">历史</span>
                {runs.slice(0, 12).map((run) => (
                  <button
                    key={run.taskId}
                    type="button"
                    onClick={() => {
                      setSelected(run.taskId);
                      api.codeAgentRunLog(botId, run.taskId).then((raw) => {
                        setLines([
                          ...runEntriesToLines(parseRunLog(raw)),
                          { who: "system", text: `—— 已切换到历史记录 ${run.taskId} ——` },
                        ]);
                      }).catch(() => undefined);
                    }}
                    className={`shrink-0 rounded px-2 py-1 font-mono text-[10px] ${
                      selected === run.taskId
                        ? "bg-zinc-700 text-zinc-100"
                        : "bg-zinc-900 text-zinc-500 hover:bg-zinc-800"
                    }`}
                  >
                    {run.taskId.replace("code-", "")} · {new Date(run.updatedAt).toLocaleDateString()}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="thin-scroll min-h-0 flex-1 space-y-2 overflow-y-auto">
              {lines.map((line, index) => (
                <TerminalLineView key={index} line={line} />
              ))}
              <div ref={bottomRef} />
            </div>
            <div className="mt-3 flex items-center gap-2 border-t border-zinc-800 pt-3">
              <span className="text-emerald-400">❯</span>
              <input
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void send();
                }}
                placeholder={busy ? "执行中…" : "输入指令，回车发送"}
                className="min-w-0 flex-1 bg-transparent text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !input.trim()}
                onClick={() => void send()}
                className="rounded-lg bg-zinc-800 px-3 py-1.5 text-[11px] text-zinc-200 disabled:opacity-40"
              >
                发送
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 bg-zinc-950">
            <aside className="thin-scroll w-52 shrink-0 overflow-y-auto border-r border-zinc-800 p-2">
              <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-600">
                {provider.label} · 执行记录
              </div>
              {runs.length === 0 ? (
                <p className="px-2 py-4 text-[11px] text-zinc-600">还没有执行记录</p>
              ) : (
                runs.map((run) => (
                  <button
                    key={run.taskId}
                    type="button"
                    onClick={() => setSelected(run.taskId)}
                    className={`mt-1 flex w-full flex-col rounded px-2 py-2 text-left ${
                      selected === run.taskId
                        ? "bg-zinc-800"
                        : "text-zinc-500 hover:bg-zinc-900"
                    }`}
                  >
                    <span className="truncate font-mono text-[11px] text-zinc-300">
                      {run.taskId.replace("code-", "")}
                    </span>
                    <span className="mt-0.5 text-[10px] text-zinc-600">
                      {new Date(run.updatedAt).toLocaleString()}
                    </span>
                  </button>
                ))
              )}
            </aside>
            <div className="thin-scroll min-w-0 flex-1 overflow-y-auto px-5 py-4">
              {log.length === 0 ? (
                <p className="text-[12px] text-zinc-600">选择一条记录查看完整执行内容</p>
              ) : (
                runEntriesToLines(log).map((line, index) => (
                  <TerminalLineView key={index} line={line} />
                ))
              )}
              <div ref={bottomRef} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function CodeAgentConfigDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: CodeAgentProviderView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [config, setConfig] = useState<CodeAgentConfigView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPi = provider.provider === "pi";

  useEffect(() => {
    let alive = true;
    api
      .codeAgentConfig(provider.provider)
      .then((loaded) => {
        if (alive) setConfig(loaded);
      })
      .catch((caught) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [provider.provider]);

  const field = (
    label: string,
    key: keyof CodeAgentConfigView,
    placeholder: string,
    hint?: string,
  ) => (
    <label className="block">
      <span className="text-[12px] font-medium text-zinc-700">{label}</span>
      <input
        type="text"
        value={typeof config?.[key] === "string" ? String(config[key]) : ""}
        placeholder={placeholder}
        onChange={(event) =>
          setConfig((current) =>
            current ? { ...current, [key]: event.target.value } : current,
          )
        }
        className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
      />
      {hint ? <span className="mt-1 block text-[10.5px] text-zinc-500">{hint}</span> : null}
    </label>
  );

  async function save(): Promise<void> {
    if (!config) return;
    setSaving(true);
    setError(null);
    try {
      const input: Partial<CodeAgentConfigView> & { apiKey?: string } = {
        apiKeyRef: config.apiKeyRef,
        baseUrl: config.baseUrl,
        defaultModel: config.defaultModel,
        extraEnv: config.extraEnv,
      };
      if (isPi) {
        input.modelProvider = config.modelProvider;
        input.thinking = config.thinking;
      } else {
        input.fallbackModel = config.fallbackModel;
        input.authMethod = config.authMethod;
        input.internetEnvironment = config.internetEnvironment;
        input.sandbox = config.sandbox;
      }
      if (apiKey.trim()) input.apiKey = apiKey.trim();
      await api.updateCodeAgentConfig(provider.provider, input);
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function clearConfig(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      await api.resetCodeAgentConfig(provider.provider);
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogShell
      title={`${provider.label} 配置`}
      subtitle="全局默认值；单个 Bot 仍可覆盖模型与权限"
      onClose={onClose}
      wide
    >
      {config === null ? (
        <p className="px-1 py-8 text-center text-[12px] text-zinc-500">加载中…</p>
      ) : (
        <div className="space-y-5">
          <div className="rounded-xl bg-black/[0.03] p-3">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-zinc-900">凭据</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                  config.hasApiKey
                    ? "bg-emerald-500/10 text-emerald-700"
                    : "bg-black/[0.06] text-zinc-500"
                }`}
              >
                {config.hasApiKey ? "已配置" : "未配置（沿用 CLI 登录态）"}
              </span>
            </div>
            {config.apiKeyLabel ? (
              <div className="mt-1 text-[10.5px] text-zinc-500">
                保管库条目：{config.apiKeyLabel}
              </div>
            ) : null}
            <input
              type="password"
              value={apiKey}
              placeholder={config.hasApiKey ? "留空表示保持不变" : "填入 API key，加密存进保管库"}
              onChange={(event) => setApiKey(event.target.value)}
              className="mt-2 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
            />
            {!isPi ? (
              <p className="mt-2 text-[10.5px] leading-relaxed text-zinc-500">
                扫码登录请在终端运行 <code>codebuddy</code>；API key 与登录态二选一。
              </p>
            ) : null}
          </div>

          <div className="space-y-3">
            <div className="text-[13px] font-medium text-zinc-900">连接与模型</div>
            {isPi ? (
              <>
                {field("模型 Provider", "modelProvider", "deepseek", "deepseek / openai / google / anthropic …")}
                {field("自定义端点", "baseUrl", "https://api.example.com/v1", "留空用该 provider 的默认地址")}
              </>
            ) : (
              <>
                {field("认证方式", "authMethod", "api-key", "iOA / external / internal / selfhosted / api-key")}
                {field(
                  "网络环境",
                  "internetEnvironment",
                  "留空为海外版",
                  "中国版填 internal，iOA 版填 ioa",
                )}
              </>
            )}
            {field("默认模型", "defaultModel", "留空用执行手内置默认", "单个 Bot 可在编码助手 Tab 里覆盖")}
            {!isPi ? field("备用模型", "fallbackModel", "留空不设置") : null}
          </div>

          <div className="space-y-3">
            <div className="text-[13px] font-medium text-zinc-900">高级</div>
            {isPi
              ? field("思考强度", "thinking", "medium", "off / minimal / low / medium / high / xhigh / max")
              : (
                <label className="flex items-center justify-between rounded-xl bg-black/[0.03] px-3 py-2.5">
                  <span>
                    <span className="block text-[12px] font-medium text-zinc-700">命令隔离沙箱</span>
                    <span className="mt-0.5 block text-[10.5px] text-zinc-500">
                      让执行手的命令跑在隔离层
                    </span>
                  </span>
                  <Toggle
                    checked={Boolean(config.sandbox)}
                    label="命令隔离沙箱"
                    onChange={(next) => setConfig((current) => (current ? { ...current, sandbox: next } : current))}
                  />
                </label>
              )}
            <label className="block">
              <span className="text-[12px] font-medium text-zinc-700">额外环境变量</span>
              <textarea
                value={
                  config.extraEnv
                    ? Object.entries(config.extraEnv)
                        .map(([key, value]) => `${key}=${value}`)
                        .join("\n")
                    : ""
                }
                placeholder={"PI_ACP_ENABLE_EMBEDDED_CONTEXT=true"}
                rows={3}
                onChange={(event) => {
                  const env: Record<string, string> = {};
                  for (const line of event.target.value.split("\n")) {
                    const index = line.indexOf("=");
                    if (index <= 0) continue;
                    const key = line.slice(0, index).trim();
                    if (key) env[key] = line.slice(index + 1).trim();
                  }
                  setConfig((current) => (current ? { ...current, extraEnv: env } : current));
                }}
                className="mt-1 w-full rounded-xl border border-black/[0.08] bg-white px-3 py-2 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
              />
              <span className="mt-1 block text-[10.5px] text-zinc-500">每行一个 KEY=value；不要在这里放密钥。</span>
            </label>
          </div>

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving || !config}
              onClick={() => void save()}
              className="h-10 flex-1 rounded-xl bg-zinc-900 text-[13px] font-medium text-white disabled:opacity-50"
            >
              {saving ? "保存中…" : "保存配置"}
            </button>
            <button
              type="button"
              disabled={saving || !config}
              onClick={() => void clearConfig()}
              className="h-10 rounded-xl bg-black/[0.06] px-4 text-[13px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
            >
              恢复默认
            </button>
          </div>
        </div>
      )}
    </DialogShell>
  );
}

function BotSettingsDialog({
  botId,
  initialTab = "general",
  onClose,
  onSaved,
  onOpenMcp,
  onOpenConnectors,
}: {
  botId: string;
  initialTab?: BotSettingsTab;
  onClose: () => void;
  onSaved: () => void;
  onOpenMcp: () => void;
  onOpenConnectors: () => void;
}) {
  const [view, setView] = useState<BotSettingsView | null>(null);
  const [name, setName] = useState("");
  const [avatarShape, setAvatarShape] = useState<BotAvatarShape>(
    () => defaultAvatar(botId).shape,
  );
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(
    () => defaultAvatar(botId).color,
  );
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [group, setGroup] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const [soul, setSoul] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<BotSettingsTab>(initialTab);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [stepsDraft, setStepsDraft] = useState("16");
  const [toolsDraft, setToolsDraft] = useState("32");
  const [providers, setProviders] = useState<CodeAgentProviderView[]>([]);
  const [installing, setInstalling] = useState<string | null>(null);
  const [providerBusy, setProviderBusy] = useState(false);
  const [configProvider, setConfigProvider] = useState<CodeAgentProviderView | null>(null);
  const [sessionProvider, setSessionProvider] = useState<CodeAgentProviderView | null>(null);

  const loadSettings = useCallback(() => {
    setLoadError(null);
    api
      .botSettings(botId)
      .then((loaded) => {
        setView(loaded);
        setName(loaded.name);
        const fallback = defaultAvatar(botId);
        setAvatarShape(loaded.avatar?.shape ?? fallback.shape);
        setAvatarColor(loaded.avatar?.color ?? fallback.color);
        setAvatarOpen(false);
        setGroup(loaded.group ?? "");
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
    // MCP 工具由 server / MCP Tab 单独控制，这里只处理内置与协作工具
    const names = view.availableTools
      .map((tool) => tool.name)
      .filter((name) => !name.startsWith("mcp."));
    void patch({ enabledTools: enabled ? names : [] });
  }

  function toggleTool(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledTools ?? view.availableTools.map((tool) => tool.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledTools: next });
  }

  function toggleSkill(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledSkills ?? view.availableSkills.map((skill) => skill.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledSkills: next });
  }

  function toggleMcpServer(name: string, enabled: boolean): void {
    if (!view) return;
    const current =
      view.enabledMcpServers ?? view.availableMcpServers.map((server) => server.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledMcpServers: next });
  }

  function toggleConnector(id: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledConnectors ?? view.availableConnectors.map((item) => item.id);
    const next = enabled
      ? Array.from(new Set([...current, id]))
      : current.filter((entry) => entry !== id);
    void patch({ enabledConnectors: next });
  }

  function toggleMcpTool(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledMcpTools ?? [];
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledMcpTools: next });
  }

  async function patch(input: {
    name?: string;
    avatar?: BotAvatarStyle | null;
    group?: string;
    workspace?: string;
    model?: string;
    soul?: string;
    maxSteps?: number;
    maxToolCalls?: number;
    enabledTools?: string[];
    enabledSkills?: string[];
    enabledConnectors?: string[];
    enabledMcpServers?: string[];
    enabledMcpTools?: string[];
    reasoningEffort?: BotSettingsView["reasoningEffort"];
    codeAgent?: CodeAgentSettings | null;
  }): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateBotSettings(botId, input);
      setView(updated);
      setName(updated.name);
      if (input.avatar !== undefined) {
        const fallback = defaultAvatar(botId);
        setAvatarShape(updated.avatar?.shape ?? fallback.shape);
        setAvatarColor(updated.avatar?.color ?? fallback.color);
        setAvatarOpen(false);
      }
      setGroup(updated.group ?? "");
      setWorkspace(updated.workspace);
      setSoul(updated.soul);
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  const groupOptions = (view?.groups ?? []).filter((option) => {
    const query = group.trim().toLowerCase();
    return !query || option.toLowerCase().includes(query);
  });

  useEffect(() => {
    if (tab !== "codeAgent") return;
    let cancelled = false;
    api
      .codeAgents()
      .then((list) => {
        if (!cancelled) setProviders(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab]);

  async function installProvider(provider: string): Promise<void> {
    setInstalling(provider);
    setError(null);
    try {
      const result = await api.installCodeAgent(provider);
      if (!result.ok) setError(result.message ?? "安装失败");
      setProviders(await api.codeAgents());
    } catch (err) {
      setError(err instanceof Error ? err.message : "安装失败");
    } finally {
      setInstalling(null);
    }
  }

  async function refreshProvider(provider: string): Promise<void> {
    setProviderBusy(true);
    try {
      const updated = await api.refreshCodeAgent(provider);
      setProviders((list) =>
        list.map((item) => (item.provider === updated.provider ? updated : item)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "检测失败");
    } finally {
      setProviderBusy(false);
    }
  }

  function selectProvider(provider: CodeAgentProvider | null): void {
    if (!view) return;
    if (provider === null) {
      void patch({ codeAgent: null });
      return;
    }
    const current = view.codeAgent;
    const providerView = providers.find((item) => item.provider === provider);
    void patch({
      codeAgent: {
        provider,
        permission:
          current?.permission === "read-only" && providerView?.supportsReadOnly
            ? "read-only"
            : "workspace-write",
        ...(current?.model ? { model: current.model } : {}),
      },
    });
  }

  function changePermission(permission: "read-only" | "workspace-write"): void {
    const current = view?.codeAgent;
    if (!current) return;
    void patch({ codeAgent: { ...current, permission } });
  }

  return (
    <DialogShell
      title="Bot 配置"
      subtitle="这个名字 Bot 的专属设置"
      onClose={onClose}
      tabs={[
        { key: "general", label: "基本" },
        { key: "tools", label: "工具" },
        { key: "skills", label: "Skills" },
        { key: "mcp", label: "MCP" },
        { key: "connectors", label: "连接器" },
        { key: "codeAgent", label: "编码助手" },
        { key: "soul", label: "人格" },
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
            <div className="flex items-center gap-3.5">
              <BotAvatar
                name={name || view?.name || botId}
                seed={botId}
                avatar={{ shape: avatarShape, color: avatarColor }}
                size={56}
              />
              <div className="min-w-0 flex-1">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  头像
                </div>
                <div className="mt-1 truncate text-[12px] text-zinc-500">
                  {avatarShape} · {avatarColor}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAvatarOpen((open) => !open)}
                    className="h-8 rounded-lg bg-white px-3 text-[12px] font-medium text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03]"
                  >
                    {avatarOpen ? "收起" : "更换头像"}
                  </button>
                  {view?.avatar ? (
                    <button
                      type="button"
                      onClick={() => void patch({ avatar: null })}
                      disabled={saving}
                      className="h-8 rounded-lg px-3 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40"
                    >
                      恢复默认
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
            {avatarOpen ? (
              <div className="mt-3 border-t border-black/[0.06] pt-3">
                <AvatarPicker
                  name={name || view?.name || botId}
                  shape={avatarShape}
                  color={avatarColor}
                  onShape={setAvatarShape}
                  onColor={setAvatarColor}
                />
                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const fallback = defaultAvatar(botId);
                      setAvatarShape(view?.avatar?.shape ?? fallback.shape);
                      setAvatarColor(view?.avatar?.color ?? fallback.color);
                      setAvatarOpen(false);
                    }}
                    className="h-8 rounded-lg px-3 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void patch({ avatar: { shape: avatarShape, color: avatarColor } })
                    }
                    disabled={saving}
                    className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    保存头像
                  </button>
                </div>
              </div>
            ) : null}
          </section>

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
              <label className="block sm:col-span-2">
                <span className="text-[12px] text-zinc-600">分组（可输入或选择已有分组）</span>
                <div className="mt-1 flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <input
                      value={group}
                      onChange={(event) => {
                        setGroup(event.target.value);
                        setGroupOpen(true);
                      }}
                      onFocus={() => setGroupOpen(true)}
                      onBlur={() => {
                        window.setTimeout(() => setGroupOpen(false), 120);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          setGroupOpen(false);
                          void patch({ group });
                        }
                        if (event.key === "Escape") setGroupOpen(false);
                      }}
                      spellCheck={false}
                      maxLength={40}
                      placeholder="输入新分组，或从已有分组选择"
                      className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                    {groupOpen ? (
                      <div className="absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-black/[0.1] bg-white py-1 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.25)]">
                        {groupOptions.length === 0 ? (
                          <div className="px-3 py-2 text-[12px] text-zinc-500">
                            {group.trim()
                              ? "回车保存为新分组「" + group.trim() + "」"
                              : "还没有已有分组，直接输入新名字"}
                          </div>
                        ) : (
                          groupOptions.map((option) => (
                              <button
                                key={option}
                                type="button"
                                onMouseDown={(event) => {
                                  event.preventDefault();
                                  setGroup(option);
                                  setGroupOpen(false);
                                  if (option !== (view?.group ?? "")) {
                                    void patch({ group: option });
                                  }
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                              >
                                <span className="min-w-0 flex-1 truncate">{option}</span>
                                {option === view?.group ? (
                                  <CheckIcon size={11} className="shrink-0 text-emerald-500" />
                                ) : null}
                              </button>
                            ))
                        )}
                        {group.trim() ? (
                          <button
                            type="button"
                            onMouseDown={(event) => {
                              event.preventDefault();
                              setGroup("");
                              setGroupOpen(false);
                              if (view?.group) void patch({ group: "" });
                            }}
                            className="mt-1 w-full border-t border-black/[0.06] px-3 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                          >
                            不使用分组
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setGroupOpen(false);
                      void patch({ group });
                    }}
                    disabled={saving}
                    className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    保存
                  </button>
                </div>
                <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                  选择已有分组会立即保存；输入新名字后按回车或点保存。
                </p>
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
            const all = (view?.availableTools ?? []).filter(
              (tool) => !tool.name.startsWith("mcp."),
            );
            const enabledNames = new Set(view?.enabledTools ?? all.map((tool) => tool.name));
            const enabledCount = all.filter((tool) => enabledNames.has(tool.name)).length;
            const query = toolQuery.trim().toLowerCase();
            const matches = (tool: { name: string; description: string }): boolean =>
              !query ||
              tool.name.toLowerCase().includes(query) ||
              toolLabel(tool.name).includes(query) ||
              toolDescription(tool.name, tool.description).includes(query);
            const fileTools = new Set(["read", "write", "edit", "bash", "http_request", "browser"]);
            const isMemoryTool = (name: string): boolean =>
              name === "history_search" || name.startsWith("task_") || name.startsWith("note_");
            const groups = [
              {
                title: "文件与命令",
                tools: all.filter((tool) => fileTools.has(tool.name)).filter(matches),
              },
              {
                title: "任务与记忆",
                tools: all.filter((tool) => isMemoryTool(tool.name)).filter(matches),
              },
              {
                title: "协作与委派",
                tools: all.filter((tool) => tool.name.startsWith("bot_")).filter(matches),
              },
              {
                title: "扩展工具",
                tools: all
                  .filter(
                    (tool) =>
                      !fileTools.has(tool.name) &&
                      !isMemoryTool(tool.name) &&
                      !tool.name.startsWith("bot_"),
                  )
                  .filter(matches),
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

                {groups.every((group) => group.tools.length === 0) ? (
                  <p className="rounded-xl bg-black/[0.03] px-3 py-4 text-center text-[12px] text-zinc-500">
                    无匹配工具
                  </p>
                ) : null}
                {groups.filter((group) => group.tools.length > 0).map((group) => (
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
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "skills" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">启用技能</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                启用后「名称 + 触发条件」进入 system prompt，正文由 Bot 用 skill_load 按需读取
              </div>
            </div>
            <span className="text-[11px] text-zinc-500">
              已启用 {(view?.enabledSkills ?? []).length} / {(view?.availableSkills ?? []).length}
            </span>
          </div>

          {(view?.availableSkills ?? []).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              技能库为空，请到「全局设置 → Skills」安装技能或添加本地目录
            </p>
          ) : (
            <section className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="p-1.5">
                {(view?.availableSkills ?? []).map((skill) => (
                  <div
                    key={skill.name}
                    className="flex h-10 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                  >
                    <span
                      className="w-[128px] shrink-0 truncate text-[13px] text-zinc-900"
                      title={skill.name}
                    >
                      {skill.name}
                    </span>
                    <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                      {skill.description || skill.whenToUse}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {skill.origin === "managed"
                        ? "已安装"
                        : skill.origin === "local"
                          ? "本地"
                          : "内置"}
                    </span>
                    <Toggle
                      checked={(view?.enabledSkills ?? []).includes(skill.name)}
                      disabled={saving || !view}
                      label={skill.name}
                      onChange={(next) => toggleSkill(skill.name, next)}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : null}

      {tab === "mcp" ? (
        <div className="space-y-3">
          {(() => {
            const servers = view?.availableMcpServers ?? [];
            const enabledServers = new Set(view?.enabledMcpServers ?? []);
            const mcpTools = (view?.availableTools ?? []).filter((tool) =>
              tool.name.startsWith("mcp."),
            );
            const enabledTools = new Set(view?.enabledMcpTools ?? []);
            const enabledCount = servers.filter((server) =>
              enabledServers.has(server.name),
            ).length;
            const dots: Record<string, string> = {
              connected: "bg-emerald-500",
              connecting: "bg-amber-400",
              error: "bg-rose-500",
            };
            return (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-zinc-900">MCP server</div>
                    <div className="mt-0.5 text-[11px] text-zinc-500">
                      选择该 Bot 可用的 MCP server；关闭后其工具不注入 runtime
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-zinc-500">
                      已启用 {enabledCount} / {servers.length}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenMcp}
                      className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.09]"
                    >
                      全局管理
                    </button>
                  </div>
                </div>

                {servers.length === 0 ? (
                  <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                    全局没有启用中的 MCP server；在「全局设置 → MCP」添加并启用后即可在此选择
                  </p>
                ) : (
                  <div className="space-y-2">
                    {servers.map((server) => {
                      const on = enabledServers.has(server.name);
                      const tools = mcpTools.filter(
                        (tool) => mcpServerOf(tool.name) === server.name,
                      );
                      return (
                        <section
                          key={server.name}
                          className="overflow-hidden rounded-xl bg-black/[0.03]"
                        >
                          <div className="flex items-center gap-2 px-3.5 py-2.5">
                            <span
                              className={
                                "h-1.5 w-1.5 shrink-0 rounded-full " +
                                (dots[server.state] ?? "bg-zinc-300")
                              }
                            />
                            <span className="min-w-0 truncate font-mono text-[12px] text-zinc-900">
                              {server.name}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                              {server.transport}
                            </span>
                            <span className="shrink-0 text-[10px] text-zinc-500">
                              {server.toolCount} 个工具
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[10px] text-zinc-400">
                              {on ? "已注入该 Bot" : "已关闭"}
                            </span>
                            <Toggle
                              checked={on}
                              disabled={saving || !view}
                              label={"MCP server " + server.name}
                              onChange={(next) => toggleMcpServer(server.name, next)}
                            />
                          </div>
                          {on && tools.length > 0 ? (
                            <div className="border-t border-black/[0.05] p-1.5">
                              {tools.map((tool) => (
                                <div
                                  key={tool.name}
                                  className="flex h-9 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                                >
                                  <span
                                    className="w-[150px] shrink-0 truncate font-mono text-[12px] text-zinc-900"
                                    title={tool.name}
                                  >
                                    {tool.name.slice(("mcp." + server.name + ".").length)}
                                  </span>
                                  <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                                    {tool.description}
                                  </span>
                                  {tool.risk === "destructive" ? (
                                    <span className="shrink-0 rounded-full bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-700">
                                      destructive
                                    </span>
                                  ) : null}
                                  <Toggle
                                    checked={enabledTools.has(tool.name)}
                                    disabled={saving || !view}
                                    label={tool.name}
                                    onChange={(next) => toggleMcpTool(tool.name, next)}
                                  />
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "connectors" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">连接器</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                选择该 Bot 可用的连接器；关闭后其工具不注入该 Bot 的 runtime
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                onOpenConnectors();
              }}
              className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.09]"
            >
              全局管理
            </button>
          </div>
          {(view?.availableConnectors ?? []).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              全局没有启用中的连接器；在「全局设置 → 连接器」安装并信任启用后即可在此选择
            </p>
          ) : (
            <div className="space-y-1.5">
              {(view?.availableConnectors ?? []).map((connector) => {
                const enabled =
                  view?.enabledConnectors?.includes(connector.id) ?? true;
                return (
                  <div
                    key={connector.id}
                    className="flex items-center gap-3 rounded-xl bg-black/[0.03] px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12px] font-medium text-zinc-800">
                        {connector.title}
                      </div>
                      <div className="mt-0.5 truncate text-[10.5px] text-zinc-500">
                        {connector.description} · {connector.tools.length} 个工具
                      </div>
                    </div>
                    <Toggle
                      checked={enabled}
                      label={"Bot 启用连接器 " + connector.title}
                      onChange={(next) => toggleConnector(connector.id, next)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {tab === "codeAgent" ? (
        <div className="space-y-3">
          <div className="rounded-xl bg-black/[0.03] p-3">
            <div className="text-[13px] font-medium text-zinc-900">可用的编码执行手</div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              执行手在子 Bot 的 workspace 里干活。没装好可以直接在这里安装。
            </div>
          </div>

          {providers.length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              正在检测…
            </p>
          ) : (
            <section className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="p-1.5">
                {providers.map((provider) => (
                  <div
                    key={provider.provider}
                    className="flex h-12 items-center gap-3 rounded-lg px-2"
                  >
                    <span className="w-[110px] shrink-0 truncate text-[13px] text-zinc-900">
                      {provider.label}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {provider.status === "ready"
                        ? "就绪"
                        : provider.status === "needs-auth"
                          ? "需登录"
                          : provider.status === "not-installed"
                            ? "未安装"
                            : "异常"}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                      {provider.version ? `v${provider.version}` : (provider.hint ?? "")}
                    </span>
                    {provider.status === "not-installed" ? (
                      <button
                        type="button"
                        disabled={installing !== null}
                        onClick={() => void installProvider(provider.provider)}
                        className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                      >
                        {installing === provider.provider ? "安装中…" : "安装"}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={providerBusy}
                          onClick={() => void refreshProvider(provider.provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                        >
                          重新检测
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfigProvider(provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                        >
                          配置
                        </button>
                        <button
                          type="button"
                          onClick={() => setSessionProvider(provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                        >
                          会话
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="space-y-2">
              <div className="rounded-xl bg-black/[0.03] p-1.5">
                <button
                  type="button"
                  disabled={saving || !view}
                  onClick={() => selectProvider(null)}
                  className="flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-black/[0.04]"
                >
                  <span className="text-[13px] text-zinc-900">不使用（自己干）</span>
                  {!view?.codeAgent ? (
                    <span className="ml-auto text-[11px] text-emerald-600">当前</span>
                  ) : null}
                </button>
                {providers
                  .filter((provider) => provider.status === "ready")
                  .map((provider) => (
                    <button
                      key={provider.provider}
                      type="button"
                      disabled={saving || !view}
                      onClick={() => selectProvider(provider.provider)}
                      className="flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-black/[0.04]"
                    >
                      <span className="text-[13px] text-zinc-900">{provider.label}</span>
                      <span className="text-[11px] text-zinc-500">
                        {provider.version ? `v${provider.version}` : ""}
                      </span>
                      {view?.codeAgent?.provider === provider.provider ? (
                        <span className="ml-auto text-[11px] text-emerald-600">当前</span>
                      ) : null}
                    </button>
                  ))}
              </div>

              {view?.codeAgent ? (
                <div className="rounded-xl bg-black/[0.03] p-3">
                  <div className="text-[13px] font-medium text-zinc-900">权限</div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    只读档只有在执行手自身支持时才可选，不做假约束。
                  </div>
                  <div className="mt-2 flex gap-2">
                    {(["workspace-write", "read-only"] as const).map((mode) => {
                      const supported =
                        mode === "workspace-write" ||
                        (providers.find((item) => item.provider === view.codeAgent?.provider)
                          ?.supportsReadOnly ??
                          false);
                      const active = (view.codeAgent?.permission ?? "workspace-write") === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          disabled={!supported || saving}
                          onClick={() => changePermission(mode)}
                          className={`rounded-lg px-2.5 py-1 text-[12px] ${
                            active
                              ? "bg-zinc-900 text-white"
                              : "bg-black/[0.06] text-zinc-700 hover:bg-black/[0.1]"
                          } disabled:opacity-40`}
                        >
                          {mode === "read-only" ? "只读" : "可写"}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
          </div>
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

      {error ? (
        <div className="mt-4 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}

      {sessionProvider ? (
        <CodeAgentSessionDialog
          botId={botId}
          provider={sessionProvider}
          onClose={() => setSessionProvider(null)}
        />
      ) : null}

      {configProvider ? (
        <CodeAgentConfigDialog
          provider={configProvider}
          onClose={() => setConfigProvider(null)}
          onSaved={() => {
            void loadSettings();
            api
              .codeAgents()
              .then(setProviders)
              .catch(() => undefined);
          }}
        />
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
  http_request: "发送网络请求",
  browser: "浏览网页",
  history_search: "搜索历史记录",
  task_specialists: "查看可委派 Bot",
  task_assign: "分派任务",
  task_resume: "恢复任务",
  task_followup: "补充任务材料",
  task_switch: "转派任务",
  task_report: "回报任务结果",
  note_write: "写入私有笔记",
  note_read: "读取私有笔记",
  note_list: "列出私有笔记",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
};

const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取工作区内的文件",
  write: "写入或覆盖文件",
  edit: "按唯一原文片段修改文件",
  bash: "在工作区内执行终端命令",
  http_request: "发送受控网络请求，可引用凭证",
  browser: "读取网页标题与正文，可引用凭证",
  history_search: "查找已完成的历史对话和长期记录",
  task_specialists: "查看当前可接收任务的 Bot 档案",
  task_assign: "把一件完整任务交给一个 Bot 执行",
  task_resume: "带上用户决定继续一个等待中的任务",
  task_followup: "给未结案任务补充材料或约束",
  task_switch: "把开放任务改派给另一个 Bot",
  task_report: "回报任务最终结果或等待用户决定",
  note_write: "写入只属于当前 Bot 的私有笔记",
  note_read: "读取当前 Bot 的一份私有笔记",
  note_list: "列出当前 Bot 的私有笔记",
  bot_list: "列出所有 Bot 及其运行状态",
  bot_create: "创建新的主 Bot",
  bot_configure: "修改 Bot 的名字、目录或模型",
  bot_delegate: "后台委派给其他 Bot，完成后自动回填结果",
};

const TOOL_STATE_LABELS: Record<string, string> = {
  running: "运行中",
  done: "完成",
  error: "失败",
};

function toolLabel(name: string): string {
  const known = TOOL_LABELS_CLIENT[name];
  if (known) return known;
  // 连接器工具由各包清单自行描述，客户端不再内置具体连接器的标签。
  if (name.startsWith("connector_")) return name.slice("connector_".length).replace(/_/g, " ");
  return name;
}

function toolDescription(name: string, fallback: string): string {
  return TOOL_DESCRIPTIONS_CLIENT[name] ?? fallback;
}

function toolStateLabel(state: string): string {
  return TOOL_STATE_LABELS[state] ?? state;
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
  onBack,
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
  onBack: () => void;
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
  const selectedPhase = selected ? displayPhaseOf(selected) : "idle";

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

  const lastAtOf = (botId: string): string => {
    const latest = [...outFor(botId), ...inFor(botId)].sort(
      (a, b) => b.startedAt - a.startedAt,
    )[0];
    return latest ? formatClock(latest.startedAt) : "";
  };

  return (
    <>
      <button
        type="button"
        aria-label="收起 Bot 面板"
        onClick={onToggle}
        className="fixed inset-0 z-30 bg-black/[0.18] backdrop-blur-[1px] sm:bg-black/[0.06]"
      />

      <aside className="fixed bottom-3 right-3 top-[68px] z-40 flex w-[calc(100vw-24px)] max-w-[380px] flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_28px_70px_-24px_rgba(0,0,0,0.35)] sm:bottom-4 sm:right-4 sm:top-[72px]">
        {selected ? (
          <>
            <header className="flex shrink-0 items-center gap-1.5 border-b border-black/[0.06] px-2.5 py-2.5">
              <button
                type="button"
                onClick={onBack}
                aria-label="返回 Bot 列表"
                title="返回 Bot 列表"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
              >
                <ChevronDownIcon size={14} className="rotate-90" />
              </button>
              <BotAvatar
                name={selected.name}
                seed={selected.id}
                avatar={selected.avatar}
                phase={selectedPhase}
                size={26}
                animated
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-zinc-900">
                  {selected.name}
                </div>
                <div className="truncate text-[10.5px] text-zinc-500">
                  {statusLabel(selectedPhase)} · {countFor(selected.id)} 次往来
                </div>
              </div>
              <button
                type="button"
                onClick={onToggle}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="关闭 Bot 面板"
                title="关闭"
              >
                <XIcon size={15} />
              </button>
            </header>

            <div
              ref={scrollRef}
              className="thin-scroll min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-3 py-3"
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
                    <div key={turn.id} className="space-y-1.5">
                      <div className="flex justify-end">
                        <div className="max-w-[88%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl rounded-br-md bg-black/[0.06] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                          {turn.user.content}
                        </div>
                      </div>
                      <div className="flex items-start gap-2">
                        <BotAvatar
                          name={selected.name}
                          avatar={selected.avatar}
                          size={20}
                          working={turn.status === "running"}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-500">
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
                          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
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
                  <div key={turn.id} className="space-y-1.5">
                    <div className="flex items-start gap-2">
                      <BotAvatar name={selected.name} avatar={selected.avatar} size={20} />
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-500">
                          <span>{selected.name}</span>
                          <span>·</span>
                          <span>委托给我</span>
                          <span>·</span>
                          <span>{formatClock(turn.startedAt)}</span>
                          {failed ? (
                            <span className="text-rose-600">{turn.errorCode ?? "失败"}</span>
                          ) : null}
                        </div>
                        <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                          {turn.user.content}
                        </div>
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <div className="max-w-[88%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl rounded-br-md bg-black/[0.06] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                        {turn.assistant?.content?.trim() ||
                          (turn.status === "running" ? "正在处理…" : "（无回复）")}
                      </div>
                    </div>
                  </div>
                );
              })}
              {targetActive &&
              !exchanges.some(
                (entry) =>
                  entry.kind === "out" && entry.turn.clientTurnId === targetActive.clientTurnId,
              ) ? (
                <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                  <BotAvatar name={selected.name} avatar={selected.avatar} size={20} working />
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
                <div className="flex items-center justify-between px-2 pb-2">
                  <span className="text-[10px] text-zinc-400">Enter 发送 · Shift+Enter 换行</span>
                  <button
                    type="button"
                    onClick={onSend}
                    disabled={!input.trim() || sending}
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-zinc-900 text-white transition hover:scale-105 disabled:cursor-not-allowed disabled:opacity-30"
                    aria-label="发送"
                  >
                    <ArrowUpIcon size={13} />
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <header className="flex shrink-0 items-center justify-between border-b border-black/[0.06] px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">
                  Bot 面板
                </div>
                <div className="mt-0.5 truncate text-[10.5px] text-zinc-400">
                  与其它 Bot 的委托往来
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="text-[11px] text-zinc-500">{others.length} 个 Bot</span>
                <button
                  type="button"
                  onClick={onToggle}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                  aria-label="关闭 Bot 面板"
                  title="关闭"
                >
                  <XIcon size={15} />
                </button>
              </div>
            </header>
            <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
              {others.length === 0 ? (
                <p className="px-3 py-6 text-center text-[12px] leading-5 text-zinc-500">
                  还没有委托记录。在主对话里 @ 某个 Bot，或从 Bot 卡片的「侧边对话」开始。
                </p>
              ) : null}
              {others.map((bot) => {
                const count = countFor(bot.id);
                const phase = displayPhaseOf(bot);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    onClick={() => onSelect(bot.id)}
                    className={
                      "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition " +
                      (selectedBotId === bot.id ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                    }
                  >
                    <BotAvatar
                      name={bot.name}
                      seed={bot.id}
                      avatar={bot.avatar}
                      phase={phase}
                      size={30}
                      animated
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">
                          {bot.name}
                        </span>
                        {bot.unread > 0 ? (
                          <span className="shrink-0 rounded-full bg-zinc-900 px-1.5 py-px text-[9px] font-medium text-white">
                            {bot.unread}
                          </span>
                        ) : null}
                        <span className="shrink-0 text-[10px] text-zinc-400">
                          {lastAtOf(bot.id)}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-zinc-500">
                        {statusLabel(phase)}
                        {count > 0 ? " · " + count + " 次往来" : ""}
                      </span>
                    </span>
                    <ChevronDownIcon size={13} className="mt-1 shrink-0 -rotate-90 text-zinc-400" />
                  </button>
                );
              })}
            </div>
          </>
        )}
      </aside>
    </>
  );
}

function TurnBlock({
  turn,
  botId,
  botName,
  botAvatar,
  forwardedName,
  forwardedAvatar,
  forwardedFromName,
  forwardedFromAvatar,
  active = false,
  onStop,
  onOpenDelegation,
}: {
  turn: TurnView;
  botId: string;
  botName?: string;
  botAvatar?: BotAvatarStyle;
  forwardedName?: string;
  forwardedAvatar?: BotAvatarStyle;
  forwardedFromName?: string;
  forwardedFromAvatar?: BotAvatarStyle;
  active?: boolean;
  onStop?: () => void;
  onOpenDelegation?: (botId: string) => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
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
            <BotAvatar
              name={forwardedFromName ?? turn.forwardedBy}
              avatar={forwardedFromAvatar}
              size={28}
            />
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
        <>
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
          {(turn.userMessages ?? []).map((message) => (
            <div key={message.id} className="flex flex-col items-end gap-1">
              <span className="text-[10px] text-zinc-500">
                插话 · {formatClock(message.createdAt)}
              </span>
              <div className="max-w-[85%] whitespace-pre-wrap rounded-[24px] rounded-br-lg bg-black/[0.04] px-4 py-2.5 text-[16px] leading-7 text-zinc-900 ring-1 ring-black/[0.05]">
                {message.content}
              </div>
            </div>
          ))}
        </>
      )}

      {turn.forwardedTo ? (
        <div className="rounded-2xl border border-black/[0.08] bg-black/[0.025] px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <BotAvatar
              name={replyName}
              avatar={forwardedAvatar}
              size={24}
              working={streaming}
            />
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
                  <BotAvatar
                    name={replyName}
                    avatar={botAvatar}
                    size={28}
                    working={streaming}
                  />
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
            {assistant?.thinking || turn.tools.length > 0 ? (
              <button
                type="button"
                onClick={() => setDetailsOpen(true)}
                className="flex h-5 items-center rounded px-1.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-700"
              >
                执行详情
              </button>
            ) : null}
          </div>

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
      {detailsOpen ? (
        <TurnDetailsDialog turn={turn} onClose={() => setDetailsOpen(false)} />
      ) : null}
    </article>
  );
}

/** 执行详情：默认不展示；用户主动打开后才看思考、工具调用与完整输出 */
function TurnDetailsDialog({
  turn,
  onClose,
}: {
  turn: TurnView;
  onClose: () => void;
}) {
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const thinking = turn.assistant?.thinking?.trim() ?? "";

  async function loadOutput(callId: string): Promise<void> {
    if (outputs[callId] !== undefined || loading) return;
    setLoading(callId);
    setError(null);
    try {
      const text = await api.toolOutput(turn.botId, callId);
      setOutputs((current) => ({ ...current, [callId]: text }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <div className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold">执行详情</h3>
            <p className="text-[12px] text-zinc-500">
              {formatClock(turn.startedAt)} · {turn.status} · 默认不展示，按需查看
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
            aria-label="关闭执行详情"
          >
            <XIcon size={14} />
          </button>
        </header>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error ? (
            <p className="mb-3 rounded-lg bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </p>
          ) : null}
          {thinking ? (
            <section className="mb-4">
              <h4 className="mb-1.5 text-[11px] uppercase tracking-[0.12em] text-zinc-500">
                思考
              </h4>
              <pre className="thin-scroll max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-black/[0.03] px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-600">
                {thinking}
              </pre>
            </section>
          ) : null}

          <section>
            <h4 className="mb-1.5 text-[11px] uppercase tracking-[0.12em] text-zinc-500">
              工具调用 · {turn.tools.length}
            </h4>
            {turn.tools.length === 0 ? (
              <p className="text-[13px] text-zinc-500">本轮没有工具调用</p>
            ) : (
              <div className="flex flex-col gap-2">
                {turn.tools.map((tool) => (
                  <div
                    key={tool.callId}
                    className="rounded-xl border border-black/[0.07] px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      <code
                        title={tool.name}
                        className="rounded bg-black/[0.04] px-1.5 py-0.5 text-zinc-700"
                      >
                        {toolLabel(tool.name)}
                      </code>
                      <span
                        className={
                          "rounded-full px-2 py-0.5 text-[10px] " +
                          (tool.state === "done"
                            ? "bg-emerald-500/10 text-emerald-700"
                            : tool.state === "running"
                              ? "bg-amber-500/10 text-amber-700"
                              : "bg-rose-500/10 text-rose-700")
                        }
                      >
                        {toolStateLabel(tool.state)}
                      </span>
                      {tool.errorCode ? (
                        <span className="font-mono text-[11px] text-rose-600">
                          {tool.errorCode}
                        </span>
                      ) : null}
                      {tool.summary ? (
                        <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500">
                          {tool.summary}
                        </span>
                      ) : null}
                    </div>
                    {tool.preview ? (
                      <pre className="thin-scroll mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] px-2.5 py-2 font-mono text-[11px] leading-5 text-zinc-600">
                        {tool.preview}
                      </pre>
                    ) : null}
                    {tool.state !== "running" ? (
                      <div className="mt-2">
                        {outputs[tool.callId] === undefined ? (
                          <button
                            type="button"
                            onClick={() => void loadOutput(tool.callId)}
                            disabled={loading === tool.callId}
                            className="rounded-lg border border-black/[0.08] px-2.5 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
                          >
                            {loading === tool.callId ? "读取中…" : "查看完整输出"}
                          </button>
                        ) : (
                          <pre className="thin-scroll max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] px-2.5 py-2 font-mono text-[11px] leading-5 text-zinc-600">
                            {outputs[tool.callId] || "（空输出）"}
                          </pre>
                        )}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
          <p className="mt-4 text-[11px] leading-5 text-zinc-400">
            完整执行记录保存在本机的 conversation.json、log.jsonl 与工具输出目录，便于事后定位。
          </p>
        </div>
      </div>
    </div>
  );
}

function OtherBotRow({
  item,
  active,
  phase,
  rail = false,
  onSelect,
  onOpenPanel,
  onOpenSettings,
}: {
  item: BotSummary;
  active: boolean;
  phase: GrokPhase;
  rail?: boolean;
  onSelect: () => void;
  onOpenPanel: () => void;
  onOpenSettings: () => void;
}) {
  if (rail) {
    return (
      <button
        type="button"
        title={item.name + " · " + statusLabel(phase)}
        onClick={onSelect}
        onContextMenu={(event) => {
          event.preventDefault();
          onOpenSettings();
        }}
        className="group relative mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full"
      >
        <span
          className={
            "flex h-9 w-9 items-center justify-center rounded-full " +
            (active ? "ring-2 ring-black/25" : "")
          }
        >
          <BotAvatar
            name={item.name}
            seed={item.id}
            avatar={item.avatar}
            phase={phase}
            size={36}
            animated
          />
        </span>
      </button>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect();
      }}
      aria-current={active ? "true" : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenSettings();
      }}
      className={
        "group relative mb-0.5 cursor-pointer rounded-xl px-2.5 py-2 text-left transition " +
        (active ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
      }
    >
      <div className="flex items-center gap-2.5">
        <div className="relative shrink-0">
          <div className="flex h-8 w-8 items-center justify-center rounded-full">
            <BotAvatar
              name={item.name}
              seed={item.id}
              avatar={item.avatar}
              phase={phase}
              size={32}
              animated
            />
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-medium">{item.name}</span>
          </div>
          <div className="truncate text-[13px] text-zinc-500">
            {statusLabel(phase)}
          </div>
        </div>
        {!active ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpenPanel();
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-100 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100"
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
            onOpenSettings();
          }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-100 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100"
          aria-label={"配置 " + item.name}
          title="Bot 配置（右键）"
        >
          <SettingsIcon size={12} />
        </button>
      </div>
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
        <BotAvatar
          name={bot.name}
          seed={bot.id}
          avatar={bot.avatar}
          phase={displayPhaseOf(bot)}
          size={56}
          animated
        />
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
    if (typeof parsed.title === "string" && typeof parsed.message === "string") {
      return (parsed.title + "：" + parsed.message).slice(0, 100);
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


function statusLabel(phase: string): string {
  if (phase === "working") return "正在处理";
  if (phase === "thinking") return "思考中";
  if (phase === "waiting") return "等待确认";
  if (phase === "done") return "刚完成";
  if (phase === "blocked") return "已阻止";
  return "待命";
}

function statusPillClass(phase: string): string {
  if (phase === "working") return "border-black/[0.08] bg-black/[0.07] text-zinc-800";
  if (phase === "thinking") return "border-sky-500/20 bg-sky-400/[0.10] text-sky-700";
  if (phase === "waiting") return "border-amber-500/30 bg-amber-400/[0.18] text-amber-700";
  if (phase === "blocked") return "border-rose-500/30 bg-rose-400/[0.08] text-rose-600";
  if (phase === "done") return "border-emerald-500/20 bg-emerald-400/[0.12] text-emerald-700";
  return "border-black/[0.08] bg-black/[0.03] text-zinc-500";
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


