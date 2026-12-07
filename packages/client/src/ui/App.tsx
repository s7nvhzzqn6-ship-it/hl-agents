import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { BotSummary, ConversationSnapshot, ReasoningEffortSetting, SearchHit, ServerEvent, TurnView, WebMeta } from "@hl/protocol";
import { type BotAvatarStyle, type ModelProvider } from "@hl/protocol";
import { api, ApiError, openConversationStream } from "../core/index.ts";
import { BotAvatar } from "./bot-avatar.tsx";
import { desktopBridge } from "./desktop-bridge.ts";
import { CONTEXT_PRESETS, EFFORT_LEVELS, MODEL_RENDER_LIMIT, formatChars, prettyModel, providerLabel, providerPreset } from "./ui-utils.ts";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, ClockIcon, ListChecksIcon, MenuIcon, MicIcon, FileTextIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, PanelRightIcon, PlusIcon, SearchIcon, SettingsIcon, SparkleIcon, StopIcon, WrenchIcon, XIcon } from "./icons.tsx";

import { INPUT_HISTORY_LIMIT, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, applyRun, botPresence, displayPhaseOf, loadInputHistory, loadQuickCommands, loadVoiceSettings, markCompletionSeen, newClientTurnId, pendingTurn, popupPosition, presenceDotClass, presenceLabel, saveInputHistory, saveQuickCommands, saveVoiceSettings, speechRecognitionCtor, statusLabel, statusPillClass, type Connection, type PendingAttachment, type PendingSend, type PopupPos, type QuickCommand, type SpeechRecognitionLike } from "./app/helpers.ts";
import { dialogChunks, pageChunks, preloadDialog, preloadPage, preloadUiChunks, type DialogKey, type PageKey } from "./app/chunk-preload.ts";
import { prefetchData } from "./app/prefetch-data.ts";
import { HistoryDialog } from "./history-dialog.tsx";
import { SearchDialog } from "./search-dialog.tsx";
import { ShortcutHelpDialog } from "./shortcut-help-dialog.tsx";
import {
  AttachmentChip,
  AuthRequired,
  BootScreen,
  BotPanelDialog,
  CreateBotDialog,
  EmptyState,
  OtherBotRow,
  PageLoading,
  TurnBlock,
  UnreadBadge,
} from "./app/components.tsx";
import type { BotSettingsTab } from "./bot-settings-dialog.tsx";
import { ArtifactPanel } from "./ArtifactPanel.tsx";
import { artifactKey, collectArtifacts, type ArtifactRef } from "./app/artifacts.ts";

const KnowledgePage = lazy(() =>
  pageChunks.knowledge().then((module) => ({ default: module.KnowledgePage })),
);
const MemoryPage = lazy(() =>
  pageChunks.memory().then((module) => ({ default: module.MemoryPage })),
);
const VaultPage = lazy(() =>
  pageChunks.vault().then((module) => ({ default: module.VaultPage })),
);
const SkillsPage = lazy(() =>
  pageChunks.skills().then((module) => ({ default: module.SkillsPage })),
);
const McpPage = lazy(() =>
  pageChunks.mcp().then((module) => ({ default: module.McpPage })),
);
const ConnectorsPage = lazy(() =>
  pageChunks.connectors().then((module) => ({ default: module.ConnectorsPage })),
);
const ScheduledTasksPage = lazy(() =>
  pageChunks.scheduled().then((module) => ({ default: module.ScheduledTasksPage })),
);
const WorkflowsPage = lazy(() =>
  pageChunks.workflows().then((module) => ({ default: module.WorkflowsPage })),
);
const GlobalSettingsDialog = lazy(() =>
  dialogChunks.settings().then((module) => ({ default: module.GlobalSettingsDialog })),
);
const BotSettingsDialog = lazy(() =>
  dialogChunks.botSettings().then((module) => ({ default: module.BotSettingsDialog })),
);

/** 无边框窗口的自绘控制；浏览器里不渲染。 */
function WindowControls() {
  const controls = desktopBridge()?.windowControls;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let active = true;
    void controls?.isMaximized?.()
      .then((value) => { if (active) setMaximized(value); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [controls]);
  if (!controls) return null;
  const cls =
    "flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900";
  return (
    <div className="desktop-no-drag flex items-center gap-0.5">
      <button type="button" aria-label="最小化窗口" title="最小化" onClick={controls.minimize} className={cls}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M5 12h14" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? "还原窗口" : "最大化窗口"}
        title={maximized ? "还原" : "最大化"}
        onClick={() => { controls.maximize?.(); setMaximized((value) => !value); }}
        className={cls}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          {maximized ? (
            <>
              <rect x="7" y="7" width="10" height="10" rx="1" />
              <path d="M5 17V5h12" />
            </>
          ) : (
            <rect x="5" y="5" width="14" height="14" rx="1" />
          )}
        </svg>
      </button>
      <button type="button" aria-label="关闭窗口" title="关闭" onClick={controls.close} className={cls}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}

const SIDEBAR_WIDTH_KEY = "hl.sidebar.width";
const SIDEBAR_WIDTH_DEFAULT = 256;
const SIDEBAR_WIDTH_MIN = 220;
const SIDEBAR_WIDTH_MAX = 480;

function clampSidebarWidth(value: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

function readSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_WIDTH_DEFAULT;
  } catch {
    return SIDEBAR_WIDTH_DEFAULT;
  }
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
  const [approvalQueue, setApprovalQueue] = useState<
    Array<{
      id: string;
      botId: string;
      tool: string;
      risk: string;
      input: string;
      source?: "tool" | "workflow";
      title?: string;
      workflowRunId?: string;
      stepId?: string;
      context?: string;
    }>
  >([]);
  const approval = approvalQueue[0] ?? null;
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
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [sidebarResizing, setSidebarResizing] = useState(false);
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
  const [workflowsOpen, setWorkflowsOpen] = useState(false);
  const [scheduledVersion, setScheduledVersion] = useState(0);
  const [workflowsVersion, setWorkflowsVersion] = useState(0);
  // 产物预览分栏面板
  const [artifactWindowOpen, setArtifactWindowOpen] = useState(false);
  const [artifactTabs, setArtifactTabs] = useState<ArtifactRef[]>([]);
  const [activeArtifactKey, setActiveArtifactKey] = useState<string | null>(null);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("workflowRun")) {
      void openPage("workflows");
    }
  }, []);

  // 桌面端“用本程序打开”：主进程导入文件后通过 bridge 推送，自动加入产物面板
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge?.onOpenFile) return;
    bridge.onOpenFile((file) => {
      const ref: ArtifactRef = {
        botId: "main",
        path: file.path,
        name: file.name,
        size: file.bytes,
        url: api.workspaceDownloadUrl("main", file.path),
      };
      openArtifact(ref);
    });
    bridge.notifyFileReady?.();
  }, []);
  // 历史对话与全局搜索
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyFocusId, setHistoryFocusId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [quickCommands, setQuickCommands] = useState<QuickCommand[]>([]);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [voice, setVoiceState] = useState({ input: false, output: false });
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  // Bot 面板弹窗（@ 委托 / 点击 Bot 头像打开）
  const [botPanelOpen, setBotPanelOpen] = useState(false);
  const [panelBotId, setPanelBotId] = useState<string | null>(null);
  const [panelSnapshot, setPanelSnapshot] = useState<ConversationSnapshot | null>(null);
  const [panelActive, setPanelActive] = useState<TurnView | null>(null);
  const [panelInput, setPanelInput] = useState("");
  const [panelSending, setPanelSending] = useState(false);
  const [panelStopping, setPanelStopping] = useState(false);
  const panelSeqRef = useRef(0);
  /** 面板数据请求序号与当前目标，防止旧响应写进新面板 */
  const panelFetchSeqRef = useRef(0);
  const panelBotIdRef = useRef<string | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftInputRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** 在途上传占用的附件名额，避免并发拖拽突破上限 */
  const uploadSlotsRef = useRef(0);
  const savedEffortRef = useRef<ReasoningEffortSetting>("auto");
  /** 打开页面/弹窗的序号：切换目标后，旧的 chunk 预取结果不再落地 */
  const navSeqRef = useRef(0);
  const botId = bots.some((entry) => entry.id === activeBotId)
    ? activeBotId
    : (bots[0]?.id ?? "main");
  const botIdRef = useRef(botId);

  useEffect(() => {
    botIdRef.current = botId;
  }, [botId]);

  // 空闲时预热所有面板 chunk：首次点开也能直接命中模块缓存
  useEffect(() => {
    if (!meta) return;
    return preloadUiChunks();
  }, [meta]);

  // 登录后 / 切换 Bot 后预热面板数据：打开时直接有内容，再后台刷新
  useEffect(() => {
    if (!meta || bots.length === 0) return;
    return prefetchData(botId);
  }, [meta, bots.length, botId]);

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

  function persistSidebarWidth(value: number): void {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(value));
    } catch {
      // 存储不可用时只在本次会话生效
    }
  }

  function startSidebarResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    // 捕获指针：拖到窗口外松手也能收到 pointerup，避免宽度/选中状态卡住
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let next = startWidth;
    setSidebarResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampSidebarWidth(startWidth + moveEvent.clientX - startX);
      setSidebarWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      setSidebarResizing(false);
      persistSidebarWidth(next);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function resetSidebarWidth(): void {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    persistSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
  }

  function nudgeSidebarWidth(delta: number): void {
    const next = clampSidebarWidth(sidebarWidth + delta);
    setSidebarWidth(next);
    persistSidebarWidth(next);
  }

  const applySnapshot = useCallback((snap: ConversationSnapshot, targetBotId = botIdRef.current) => {
    // 迟到的旧请求不能覆盖当前 Bot；序号也必须按 Bot 归属，否则 SSE 会从错误的 after 续传
    if (targetBotId !== botIdRef.current) return;
    setSnapshot(snap);
    setActive(snap.activeTurn);
    lastSeqRef.current = snap.lastSeq;
    epochRef.current = snap.epoch;
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const targetBotId = botId;
    try {
      const snap = await api.conversation(targetBotId, 50);
      applySnapshot(snap, targetBotId);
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
      const target =
        nextBots.find((entry) => entry.id === botIdRef.current)?.id ??
        nextBots[0]?.id ??
        "main";
      const snap = await api.conversation(target);
      applySnapshot(snap, target);
      // 等当前界面完成一次绘制后再后台拉起 WSL，不抢首屏
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          void api.warmWsl().catch(() => undefined);
        }, 0);
      });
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
    const preference = meta?.uiTheme ?? "light";
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = (): void => {
      const dark = preference === "dark" || (preference === "system" && media.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", dark ? "#101012" : "#fcfcfc");
    };
    apply();
    // 桌面端：让窗口背景跟随应用内主题，而不是操作系统
    desktopBridge()?.setTheme?.(preference);
    if (preference !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [meta?.uiTheme]);

  useEffect(() => {
    setQuickCommands(loadQuickCommands());
    setVoiceState(loadVoiceSettings());
    return () => recognitionRef.current?.stop();
  }, []);

  // Cmd / Ctrl + K 唤起全局搜索；Cmd / Ctrl + / 打开快捷键帮助
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const modifier = event.metaKey || event.ctrlKey;
      if (modifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
      if (modifier && (event.key === "/" || event.key === "?")) {
        event.preventDefault();
        setHelpOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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

    let botsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    function refreshBotsSoon(): void {
      if (botsRefreshTimer) return;
      botsRefreshTimer = setTimeout(() => {
        botsRefreshTimer = null;
        if (!cancelled) void api.bots().then(setBots).catch(() => undefined);
      }, 300);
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
          // 断线期间可能漏掉 bot.changed：重连后主动对账，避免侧栏一直停在“处理中”。
          refreshBotsSoon();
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
            setWorkflowsVersion((value) => value + 1);
          } else if (event.type === "workflow.changed") {
            setWorkflowsVersion((value) => value + 1);
          } else if (event.type === "approval.requested") {
            setApprovalQueue((current) =>
              current.some((entry) => entry.id === event.id)
                ? current
                : [
                    ...current,
                    {
                      id: event.id,
                      botId: event.botId,
                      tool: event.tool,
                      risk: event.risk,
                      input: event.input,
                      source: event.source,
                      title: event.title,
                      workflowRunId: event.workflowRunId,
                      stepId: event.stepId,
                      context: event.context,
                    },
                  ],
            );
          } else if (event.type === "approval.resolved") {
            setApprovalQueue((current) => current.filter((entry) => entry.id !== event.id));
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
        refreshBotsSoon();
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
        if (event.forwardedTo) {
          // @ 委托的影子 Turn：只作为来源对话里的委托卡片展示，
          // 来源 Bot 本身没有运行，不能让输入框进入“只能插话”状态。
          const forwardedTurn: TurnView = {
            id: event.turnId,
            botId,
            clientTurnId: event.clientTurnId,
            status: "running",
            startedAt: event.ts,
            forwardedTo: event.forwardedTo,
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
              deliveryStatus: "pending",
              createdAt: event.ts,
            },
            tools: [],
          };
          setActive((current) =>
            current && current.clientTurnId === event.clientTurnId ? null : current,
          );
          setSnapshot((current) => {
            if (!current) return current;
            if (current.turns.some((turn) => turn.id === event.turnId)) return current;
            return { ...current, turns: [...current.turns, forwardedTurn] };
          });
          return;
        }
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

      if (event.type === "turn.replaced") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive(null);
        setSnapshot((current) => {
          if (!current) return current;
          const index = current.turns.findIndex((turn) => turn.id === event.turnId);
          if (index < 0) return current;
          return { ...current, turns: current.turns.slice(0, index) };
        });
        return;
      }

      if (event.type === "turn.end") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        // 影子 Turn 结束时用户可能正在跑另一轮，不能顺手把真正的 activeTurn 清掉。
        setActive((current) => (current && current.id === event.turnId ? null : current));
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
    // 侧栏状态兜底对账：宿主事件偶发丢失时不至于一直显示“处理中”。
    const botsHeartbeat = window.setInterval(() => {
      if (!cancelled && document.visibilityState === "visible") refreshBotsSoon();
    }, 30_000);

    setConnection("connecting");
    setSnapshot(null);
    setActive(null);
    setPinned(true);
    void resync();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
      if (botsRefreshTimer) clearTimeout(botsRefreshTimer);
      window.clearInterval(watchdog);
      window.clearInterval(botsHeartbeat);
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
    if (panelBotIdRef.current !== target) return;
    const seq = ++panelFetchSeqRef.current;
    try {
      const snap = await api.conversation(target);
      if (seq !== panelFetchSeqRef.current || panelBotIdRef.current !== target) return;
      setPanelSnapshot(snap);
      setPanelActive(snap.activeTurn);
      panelSeqRef.current = snap.lastSeq;
    } catch {
      // 面板刷新失败静默
    }
  }

  useEffect(() => {
    panelBotIdRef.current = panelBotId;
    panelFetchSeqRef.current += 1;
    // 切换目标或关闭弹窗时清空草稿，避免把上一个 Bot 的内容发给另一个 Bot
    setPanelInput("");
    if (!panelBotId) {
      setPanelSnapshot(null);
      setPanelActive(null);
      return;
    }
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const target = panelBotId;
    setPanelSnapshot(null);
    setPanelActive(null);
    panelSeqRef.current = 0;
    const connectPanel = async (): Promise<void> => {
      if (cancelled) return;
      try {
        const snap = await api.conversation(target);
        if (cancelled) return;
        setPanelSnapshot(snap);
        setPanelActive(snap.activeTurn);
        panelSeqRef.current = snap.lastSeq;
        stop?.();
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
            stop?.();
            stop = null;
            if (retryTimer) clearTimeout(retryTimer);
            // 断线后必须重连，否则面板会永远停在最后一次快照的“处理中”。
            retryTimer = setTimeout(() => {
              if (!cancelled) void connectPanel();
            }, 1500);
          },
        });
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!cancelled) void connectPanel();
        }, 3000);
      }
    };
    void connectPanel();
    // 兜底对账：即使事件丢失或连接假死，也定期把面板状态拉回真实值。
    const heartbeat = window.setInterval(() => {
      if (!cancelled && document.visibilityState === "visible") void refreshPanel(target);
    }, 10_000);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void refreshPanel(target);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      window.clearInterval(heartbeat);
      stop?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [panelBotId]);

  function openPanel(targetId: string): void {
    if (targetId === botId) return;
    setBotPanelOpen(true);
    setPanelBotId(targetId);
    setDrawerOpen(false);
  }

  /** 顶栏 Bot 面板按钮：打开列表；已打开时关闭并清空目标 */
  function toggleBotPanel(): void {
    if (botPanelOpen) {
      setBotPanelOpen(false);
      setPanelBotId(null);
      return;
    }
    setPanelBotId(null);
    setBotPanelOpen(true);
    setDrawerOpen(false);
  }

  useEffect(() => {
    if (panelBotId && panelBotId === botId) setPanelBotId(null);
  }, [botId, panelBotId]);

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
      const targetBotId = botId;
      void api
        .conversation(targetBotId)
        .then((snap) => applySnapshot(snap, targetBotId))
        .catch(() => undefined);
      void refreshBots();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [authRequired, botId, applySnapshot, refreshBots]);

  async function postTurn(pending: PendingSend): Promise<void> {
    if (!botId || pending.botId !== botId) return;
    const targetBotId = pending.botId;
    setSending(true);
    setError(null);
    try {
      const result = pending.replayTurnId
        ? await api.replayTurn(
            targetBotId,
            pending.replayTurnId,
            pending.input,
            pending.clientTurnId,
            pending.attachments,
          )
        : await api.startTurn(
            targetBotId,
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
          // SSE 丢事件时不要让发送按钮永久禁用；真在运行也可以继续插话
          setSending(false);
          void refreshSnapshot();
        }
      }, 2500);
      if (result.deliveredTo && result.deliveredTo !== botId) {
        // @ 其他 Bot：主对话只留委托卡片，来源 Bot 保持空闲，可以继续发消息。
        pendingRef.current = null;
        setSending(false);
        setActive((current) =>
          current && current.clientTurnId === pending.clientTurnId ? null : current,
        );
        void refreshBots();
        void refreshSnapshot();
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        pendingRef.current = null;
        setSending(false);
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
    const remaining = MAX_ATTACHMENTS - attachments.length - uploadSlotsRef.current;
    if (remaining <= 0) {
      setError("最多添加 " + MAX_ATTACHMENTS + " 个附件");
      return;
    }
    const batch = selected.slice(0, remaining);
    uploadSlotsRef.current += batch.length;
    try {
      for (const file of batch) {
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
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
        } else if (caught instanceof ApiError && caught.status === 404) {
          setError("上传接口不可用：服务端可能还是旧进程，请重启 hl-web 后重试");
        } else if (caught instanceof ApiError) {
          setError(caught.message);
        } else {
          setError("上传失败：网络连接中断，请重试");
        }
      }
      }
    } finally {
      uploadSlotsRef.current -= batch.length;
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
    const targetBotId = botId;
    const previous = botModel;
    setBotModel(name);
    setModelSaving(true);
    try {
      const view = await api.updateBotSettings(targetBotId, { model: name });
      if (targetBotId !== botIdRef.current) return;
      setBotModel(view.model);
      setModelOptions(view.models);
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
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
    if (effortSaving || nextEffort === savedEffortRef.current || !botId) return;
    const targetBotId = botId;
    const previous = savedEffortRef.current;
    const next = nextEffort;
    setEffort(next);
    setEffortSaving(true);
    try {
      const view = await api.updateBotSettings(targetBotId, { reasoningEffort: next });
      if (targetBotId !== botIdRef.current) return;
      setEffort(view.reasoningEffort);
      savedEffortRef.current = view.reasoningEffort;
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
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
    const pending: PendingSend = { clientTurnId, input: text, attachments: sent, botId, steering };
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
      setSlashQuery(null);
      return;
    }
    setMention(null);
    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(value.slice(0, cursor));
    if (slashMatch) {
      setSlashQuery(slashMatch[1]!.toLowerCase());
      setSlashIndex(0);
    } else {
      setSlashQuery(null);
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

  function speak(text: string): void {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const clean = text
      .replace(/```[\s\S]*?```/g, "（代码块）")
      .replace(/\[[^\]]+\]\([^)]+\)/g, "$1")
      .slice(0, 4000);
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = "zh-CN";
    window.speechSynthesis.speak(utterance);
  }

  function toggleListening(): void {
    const Ctor = speechRecognitionCtor();
    if (!Ctor) {
      setError("当前浏览器不支持语音输入");
      return;
    }
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
      setListening(false);
      return;
    }
    const recognition = new Ctor();
    recognition.lang = "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0]?.transcript ?? "")
        .join("");
      if (transcript) onInputChange((input ? input + " " : "") + transcript.trim());
    };
    recognition.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    recognition.onerror = () => {
      recognitionRef.current = null;
      setListening(false);
      setError("语音识别失败，请检查麦克风权限");
    };
    recognitionRef.current = recognition;
    setListening(true);
    recognition.start();
  }

  function applyQuickCommand(command: QuickCommand): void {
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(input);
    if (!match) return;
    const before = input.slice(0, match.index);
    const after = input.slice(match.index + match[0].length);
    setInput(before + command.text + after);
    setSlashQuery(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function updateQuickCommands(next: QuickCommand[]): void {
    setQuickCommands(next);
    saveQuickCommands(next);
  }

  async function retry(): Promise<void> {
    const pending = pendingRef.current;
    if (!pending || !botId || pending.botId !== botId) return;
    if (!pending.steering) {
      setActive(
        pendingTurn(pending.clientTurnId, pending.input, pending.botId, pending.attachments),
      );
    }
    await postTurn(pending);
  }

  /** 从指定 Turn 重跑：编辑后发送或原样重新生成 */
  async function replay(turn: TurnView, nextInput?: string): Promise<void> {
    if (!botId || sending || active) return;
    const text = (nextInput ?? turn.user.content).trim();
    if (!text) return;
    const clientTurnId = newClientTurnId();
    const attachments = turn.user.attachments ?? [];
    const pending: PendingSend = {
      clientTurnId,
      input: text,
      attachments,
      botId,
      steering: false,
      replayTurnId: turn.id,
    };
    pendingRef.current = pending;
    setActive(pendingTurn(clientTurnId, text, botId, attachments));
    setInput("");
    setError(null);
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
      setApprovalQueue((current) => current.filter((entry) => entry.id !== approval.id));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApprovalBusy(false);
    }
  }

  // 这些页面都是整屏覆盖层，互斥：打开一个必须先关掉其余的，否则会堆叠。
  function closePages(): void {
    navSeqRef.current += 1;
    setKnowledgeOpen(false);
    setMemoryOpen(false);
    setVaultOpen(false);
    setSkillsOpen(false);
    setMcpOpen(false);
    setConnectorsOpen(false);
    setScheduledOpen(false);
    setWorkflowsOpen(false);
  }

  const allArtifacts = collectArtifacts(snapshot, active);

  function openArtifact(file: ArtifactRef): void {
    const key = artifactKey(file);
    setArtifactTabs((current) =>
      current.some((entry) => artifactKey(entry) === key) ? current : [...current, file],
    );
    setActiveArtifactKey(key);
    setArtifactWindowOpen(true);
  }

  function openAllArtifacts(): void {
    setArtifactTabs(allArtifacts);
    setActiveArtifactKey(allArtifacts.length > 0 ? artifactKey(allArtifacts[0]) : null);
    setArtifactWindowOpen(true);
  }

  /** 顶栏预览面板开关：关闭时收起分栏，打开时自动装入当前会话产物 */
  function toggleArtifactPanel(): void {
    if (artifactWindowOpen) {
      setArtifactWindowOpen(false);
      return;
    }
    if (artifactTabs.length === 0 && allArtifacts.length > 0) {
      setArtifactTabs(allArtifacts);
      setActiveArtifactKey(artifactKey(allArtifacts[0]!));
    }
    setArtifactWindowOpen(true);
  }

  /**
   * 先确保目标面板的 chunk 就绪，再切换视图。
   * 这样切换瞬间当前界面（对话或设置弹窗）一直在，不会露出整页白色占位。
   */
  async function openPage(page: PageKey): Promise<void> {
    const seq = ++navSeqRef.current;
    await preloadPage(page).catch(() => undefined);
    if (seq !== navSeqRef.current) return;
    setKnowledgeOpen(false);
    setMemoryOpen(false);
    setVaultOpen(false);
    setSkillsOpen(false);
    setMcpOpen(false);
    setConnectorsOpen(false);
    setScheduledOpen(false);
    setWorkflowsOpen(false);
    setSettingsOpen(false);
    setBotSettingsId(null);
    if (page === "knowledge") setKnowledgeOpen(true);
    if (page === "memory") setMemoryOpen(true);
    if (page === "vault") setVaultOpen(true);
    if (page === "skills") setSkillsOpen(true);
    if (page === "mcp") setMcpOpen(true);
    if (page === "connectors") setConnectorsOpen(true);
    if (page === "scheduled") setScheduledOpen(true);
    if (page === "workflows") setWorkflowsOpen(true);
  }

  function openHistory(turnId?: string): void {
    setHistoryFocusId(turnId ?? null);
    setHistoryOpen(true);
    setSearchOpen(false);
  }

  /** 搜索结果跳转：对话打开历史预览，其余进入对应面板；跨 Bot 结果先切换 Bot */
  function openSearchHit(hit: SearchHit): void {
    setSearchOpen(false);
    if (hit.kind === "conversation") {
      openHistory(hit.id);
      return;
    }
    if (hit.kind === "bot") {
      if (hit.botId) switchBot(hit.botId);
      return;
    }
    if (hit.botId && hit.botId !== botId) switchBot(hit.botId);
    if (hit.kind === "memory") void openPage("memory");
    else if (hit.kind === "knowledge") void openPage("knowledge");
    else if (hit.kind === "scheduled") void openPage("scheduled");
    else if (hit.kind === "workflow") void openPage("workflows");
  }

  async function openSettings(): Promise<void> {
    const seq = ++navSeqRef.current;
    setDrawerOpen(false);
    await preloadDialog("settings").catch(() => undefined);
    if (seq !== navSeqRef.current) return;
    closePages();
    setSettingsOpen(true);
  }

  async function openBotSettings(
    botSettingsBotId: string,
    tab: BotSettingsTab = "general",
  ): Promise<void> {
    const seq = ++navSeqRef.current;
    setDrawerOpen(false);
    await preloadDialog("botSettings").catch(() => undefined);
    if (seq !== navSeqRef.current) return;
    setKnowledgeOpen(false);
    setMemoryOpen(false);
    setSkillsOpen(false);
    setMcpOpen(false);
    setConnectorsOpen(false);
    setScheduledOpen(false);
    setWorkflowsOpen(false);
    setVaultOpen(false);
    setSettingsOpen(false);
    setBotSettingsTab(tab);
    setBotSettingsId(botSettingsBotId);
  }

  /** 悬停/聚焦时先取 chunk，点击时通常已在缓存里 */
  function warmPage(page: PageKey): {
    onPointerEnter: () => void;
    onFocus: () => void;
  } {
    return {
      onPointerEnter: () => void preloadPage(page),
      onFocus: () => void preloadPage(page),
    };
  }

  function warmDialog(key: DialogKey): {
    onPointerEnter: () => void;
    onFocus: () => void;
  } {
    return {
      onPointerEnter: () => void preloadDialog(key),
      onFocus: () => void preloadDialog(key),
    };
  }

  function switchBot(nextBotId: string): void {
    closePages();
    if (nextBotId === botId) {
      setDrawerOpen(false);
      return;
    }
    markCompletionSeen(bots.find((entry) => entry.id === botId));
    setBotPanelOpen(false);
    setPanelBotId(null);
    setArtifactWindowOpen(false);
    setArtifactTabs([]);
    setActiveArtifactKey(null);
    for (const item of attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    setContextPanelOpen(false);
    setModelSearch("");
    flushContext();
    pendingRef.current = null;
    setSending(false);
    setStopping(false);
    setInput("");
    setMention(null);
    setError(null);
    setPanelSnapshot(null);
    setPanelActive(null);
    // 换 Bot 即换对话：快照/序列/滚动状态全部重置（SSE effect 会自动重连）
    setActiveBotId(nextBotId);
    setDrawerOpen(false);
  }

  /** 设置保存后刷新 Bot 列表与 meta 中的默认模型 */
  const refreshAfterSettings = useCallback(async () => {
    setVoiceState(loadVoiceSettings());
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
  const mainPresence = mainBotEntry ? botPresence(mainBotEntry, connection) : "offline";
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
  const botGroupCount = new Set(
    otherBots.map((entry) => entry.group?.trim() || "未分组"),
  ).size;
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
  const botGroupOptions = [
    ...new Set(
      bots
        .map((entry) => entry.group?.trim())
        .filter((group): group is string => Boolean(group)),
    ),
  ].sort((a, b) => a.localeCompare(b, "zh-CN"));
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
  const slashCandidates =
    slashQuery === null
      ? []
      : quickCommands
          .filter(
            (command) =>
              command.name.toLowerCase().includes(slashQuery) ||
              command.text.toLowerCase().includes(slashQuery),
          )
          .slice(0, 6);
  // 收缩仅作用于桌面侧栏；移动端抽屉打开时始终展开
  const rail = collapsed && !drawerOpen;
  const turns = snapshot?.turns ?? [];

  const emptyChat = turns.length === 0 && !active;
  const canListen = Boolean(speechRecognitionCtor());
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
                <div className="flex flex-wrap gap-1.5 px-5 pt-3">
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
              {slashQuery !== null && slashCandidates.length > 0 ? (
                <div className="absolute bottom-full left-0 z-20 mb-2 w-80 overflow-hidden rounded-xl border border-black/[0.1] bg-white shadow-[0_20px_60px_-12px_rgba(0,0,0,0.18)]">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[11px] tracking-[0.14em] text-zinc-500">
                    快捷指令 · /{slashQuery}
                  </div>
                  {slashCandidates.map((command, index) => (
                    <button
                      key={command.id}
                      type="button"
                      onClick={() => applyQuickCommand(command)}
                      className={
                        "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                        (index === slashIndex ? "bg-black/[0.07]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] font-mono text-[12px] text-zinc-500">
                        /
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-800">{command.name}</span>
                        <span className="block truncate text-[11px] text-zinc-500">
                          {command.text.replace(/\s+/g, " ")}
                        </span>
                      </span>
                    </button>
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
                    if (slashQuery !== null && slashCandidates.length > 0) {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setSlashIndex((index) => (index + 1) % Math.min(slashCandidates.length, 6));
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setSlashIndex((index) =>
                          index === 0 ? Math.min(slashCandidates.length, 6) - 1 : index - 1,
                        );
                        return;
                      }
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        applyQuickCommand(
                          slashCandidates[Math.min(slashIndex, slashCandidates.length - 1)]!,
                        );
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setSlashQuery(null);
                        return;
                      }
                    }
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void send();
                      return;
                    }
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
                      ? "插话给 " + bot.name + "，当前任务不会中断…"
                      : "给 " + bot.name + " 发消息…"
                  }
                  className="thin-scroll max-h-48 min-h-[52px] w-full resize-none bg-transparent px-5 py-[15px] text-[16px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                />
                <div className="flex items-center gap-1.5 px-3 pb-2.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    aria-label="添加附件"
                    title="添加文件或图片"
                  >
                    <PlusIcon size={18} />
                  </button>
                  {voice.input && canListen ? (
                    <button
                      type="button"
                      onClick={toggleListening}
                      aria-label={listening ? "停止语音输入" : "语音输入"}
                      title={listening ? "停止语音输入" : "语音输入"}
                      className={
                        "flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition " +
                        (listening
                          ? "bg-rose-500 text-white"
                          : "text-zinc-600 hover:bg-black/[0.06] hover:text-zinc-900")
                      }
                    >
                      <MicIcon size={17} />
                    </button>
                  ) : null}

                  <div className="ml-auto flex min-w-0 items-center gap-1.5">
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
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:bg-black/[0.05]"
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
                        className="flex h-9 max-w-[180px] min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-50 sm:max-w-[240px]"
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

                    <span
                      className="mx-0.5 h-5 w-px shrink-0 bg-black/[0.08]"
                      aria-hidden="true"
                    />
                    {active ? (
                      <button
                        type="button"
                        onClick={() => void stop()}
                        disabled={stopping}
                        aria-label={stopping ? "停止中" : "停止"}
                        title={stopping ? "停止中" : "停止"}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-black/[0.12] bg-white text-zinc-700 transition hover:bg-black/[0.04] hover:text-zinc-900 disabled:opacity-50"
                      >
                        <StopIcon size={12} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void send()}
                      disabled={(!input.trim() && attachments.length === 0) || sending || attachments.some((item) => item.uploading)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white shadow-sm transition hover:scale-[1.05] disabled:cursor-not-allowed disabled:opacity-30"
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
        style={{ "--sidebar-width": sidebarWidth + "px" } as React.CSSProperties}
        className={
          "fixed inset-y-0 left-0 z-40 flex w-[286px] shrink-0 flex-col border-r border-black/[0.07] bg-[#fcfcfc]/90 backdrop-blur-2xl md:relative md:z-auto md:translate-x-0 md:bg-[#fcfcfc]/70 " +
          (sidebarResizing ? "transition-none" : "transition-all duration-300 ease-out") +
          " " +
          (rail ? "md:w-[60px]" : "md:w-[var(--sidebar-width)]") +
          " " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full")
        }
      >
        <div className="desktop-drag flex h-[66px] shrink-0 items-center gap-2 border-b border-black/[0.06] px-3">
          {!rail ? (
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold tracking-[0.16em] text-zinc-500">
              BOTS
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            className="hidden h-8 w-8 shrink-0 items-center justify-center self-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:flex"
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
          >
            {collapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
          </button>
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:hidden"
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
                <span
                  title={presenceLabel(mainPresence)}
                  className={
                    "absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#fcfcfc] " +
                    presenceDotClass(mainPresence)
                  }
                />
                <UnreadBadge count={mainBotEntry.unread} className="absolute -right-1 -top-1" />
              </button>
            ) : (
              <div
                role="button"
                tabIndex={0}
                onClick={() => switchBot(mainBotEntry.id)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    switchBot(mainBotEntry.id);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(mainBotEntry.id);
                }}
                className={
                  "group relative mb-1 w-full rounded-xl px-2.5 py-2.5 text-left transition " +
                  (mainBotEntry.id === botId ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <div className="relative flex items-center gap-2.5">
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
                  <div className="min-w-0 flex-1 pr-[44px] md:pr-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14px] font-semibold">
                        {mainBotEntry.name}
                      </span>
                      <span className="rounded-full bg-black/[0.08] px-1.5 py-px text-[10px] text-zinc-700">
                        主
                      </span>
                      <UnreadBadge count={mainBotEntry.unread} />
                    </div>
                    <div className="flex items-center gap-1.5 text-[13px] text-zinc-500">
                      <span className="min-w-0 flex-1 truncate">
                        {statusLabel(mainPhase)}
                        <span className="hidden sm:inline"> · 和你的主对话</span>
                      </span>
                      <span
                        title={presenceLabel(mainPresence)}
                        className="ml-auto flex shrink-0 items-center gap-1 text-[10px] text-zinc-400 transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0"
                      >
                        <span
                          className={
                            "h-1.5 w-1.5 rounded-full " + presenceDotClass(mainPresence)
                          }
                        />
                        {presenceLabel(mainPresence)}
                      </span>
                    </div>
                  </div>
                  <div className="pointer-events-auto absolute right-0 top-1/2 z-10 flex -translate-y-1/2 items-center transition-opacity md:pointer-events-none md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openBotSettings(mainBotEntry.id);
                      }}
                      className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-6 md:w-6"
                      aria-label={"配置 " + mainBotEntry.name}
                      title="Bot 配置（右键）"
                    >
                      <SettingsIcon size={12} />
                    </button>
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-2 text-[11px] text-zinc-500">
                  {mainBotEntry.currentActivity ? (
                    <span className="min-w-0 flex-1 truncate text-zinc-600">
                      · {mainBotEntry.currentActivity.title}
                    </span>
                  ) : null}
                </div>
              </div>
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
                <span className="truncate text-[12px] font-medium tracking-[0.08em] text-zinc-500">
                  {hasBotGroups
                    ? `其他 BOT · ${otherBots.length}（${botGroupCount} 组）`
                    : `其他 BOT · ${otherBots.length}`}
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
                  presence={botPresence(item, connection)}
                  rail
                  onSelect={() => switchBot(item.id)}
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
                            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-zinc-600">
                              {group}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px text-[10px] text-zinc-500">
                              {items.length} 个
                            </span>
                          </button>
                          {!groupCollapsed
                            ? items.map((item) => (
                                <OtherBotRow
                                  key={item.id}
                                  item={item}
                                  active={item.id === botId}
                                  phase={displayPhaseOf(item)}
                                  presence={botPresence(item, connection)}
                                  onSelect={() => switchBot(item.id)}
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
                        presence={botPresence(item, connection)}
                        onSelect={() => switchBot(item.id)}
                        onOpenSettings={() => openBotSettings(item.id)}
                      />
                    ))
              : null}
        </div>

        <div className="mt-auto border-t border-black/[0.07] px-3 py-3">
          {rail ? (
            <button
              type="button"
              onClick={() => void openSettings()}
              {...warmDialog("settings")}
              className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800"
              aria-label="全局设置"
              title="全局设置"
            >
              <SettingsIcon size={15} />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void openSettings()}
              {...warmDialog("settings")}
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

        {!rail ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整侧栏宽度"
            aria-valuenow={sidebarWidth}
            aria-valuemin={SIDEBAR_WIDTH_MIN}
            aria-valuemax={SIDEBAR_WIDTH_MAX}
            tabIndex={0}
            title="拖动调整宽度，双击恢复默认"
            onPointerDown={startSidebarResize}
            onDoubleClick={resetSidebarWidth}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                nudgeSidebarWidth(-16);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                nudgeSidebarWidth(16);
              }
            }}
            className="group absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize touch-none focus:outline-none md:block"
          >
            <span
              className={
                "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors " +
                (sidebarResizing
                  ? "bg-black/30"
                  : "bg-transparent group-hover:bg-black/20 group-focus-visible:bg-black/20")
              }
            />
          </div>
        ) : null}
      </aside>

      <main className="relative flex min-w-0 flex-1 flex-col">
        {error ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-[90] flex justify-center px-3 sm:px-6">
            <div
              role="alert"
              aria-live="assertive"
              className="pointer-events-auto flex w-full max-w-2xl items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-50/95 px-3 py-2 text-[12px] text-rose-700 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.28)] backdrop-blur"
            >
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
        <div className={knowledgeOpen || memoryOpen || vaultOpen || skillsOpen || mcpOpen || connectorsOpen || scheduledOpen || workflowsOpen ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        <header className="desktop-drag flex h-[66px] shrink-0 items-center gap-3 border-b border-black/[0.06] px-3 sm:px-6">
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
              <span className="hidden sm:inline-flex">
                <span className={"status-pill " + statusPillClass(botPhase)}>
                  {statusLabel(botPhase)}
                </span>
              </span>
            </div>
            <p className="hidden truncate text-[13px] text-zinc-500 sm:block">
              持续对话
            </p>
          </div>

          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="全局搜索"
              title="全局搜索（Ctrl / ⌘ K）"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <SearchIcon size={15} />
            </button>
            <button
              type="button"
              onClick={() => openHistory()}
              aria-label="历史对话"
              title="历史对话"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <ClockIcon size={15} />
            </button>
            <span className="mx-0.5 h-5 w-px shrink-0 bg-black/[0.08]" aria-hidden="true" />
            <button
              type="button"
              onClick={() => void openPage("memory")}
              {...warmPage("memory")}
              aria-label="长期记忆"
              title="长期记忆"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <SparkleIcon size={15} />
            </button>
            <button
              type="button"
              onClick={() => void openPage("knowledge")}
              {...warmPage("knowledge")}
              aria-label="知识库"
              title="知识库"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <FileTextIcon size={15} />
            </button>
            <button
              type="button"
              data-testid="open-scheduled-tasks"
              onClick={() => void openPage("scheduled")}
              {...warmPage("scheduled")}
              aria-label="定时任务"
              title="定时任务"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              <ClockIcon size={15} />
            </button>
            <span className="mx-0.5 h-5 w-px shrink-0 bg-black/[0.08]" aria-hidden="true" />
            <button
              type="button"
              data-testid="toggle-artifact-panel"
              onClick={toggleArtifactPanel}
              aria-label={artifactWindowOpen ? "关闭产物预览面板" : "打开产物预览面板"}
              aria-pressed={artifactWindowOpen}
              title={artifactWindowOpen ? "关闭产物预览面板" : "打开产物预览面板"}
              className={
                "flex h-8 w-8 items-center justify-center rounded-lg transition " +
                (artifactWindowOpen
                  ? "bg-black/[0.07] text-zinc-900"
                  : "text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800")
              }
            >
              <PanelRightIcon size={16} />
            </button>
            <button
              type="button"
              onClick={toggleBotPanel}
              aria-label="Bot 面板"
              title="Bot 面板"
              className={
                "flex h-8 w-8 items-center justify-center rounded-lg transition " +
                (botPanelOpen
                  ? "bg-black/[0.07] text-zinc-900"
                  : "text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800")
              }
            >
              <ListChecksIcon size={16} />
            </button>
          </div>
          <WindowControls />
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
            <div className="mx-auto flex min-h-full w-full max-w-[1040px] flex-col gap-6 px-4 pb-8 pt-6 xl:max-w-[1200px] 2xl:max-w-[1400px] sm:gap-7 sm:px-6 sm:pb-10 sm:pt-10 lg:px-8">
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
                  onOpenArtifact={openArtifact}
                  onOpenAllArtifacts={openAllArtifacts}
                  allArtifactCount={allArtifacts.length}
                  onSpeak={voice.output ? speak : undefined}
                  onEdit={
                    turn.status === "done" && !turn.internal && !turn.forwardedTo
                      ? (target, next) => void replay(target, next)
                      : undefined
                  }
                  onRegenerate={
                    turn.status === "done" && !turn.internal && !turn.forwardedTo
                      ? (target) => void replay(target)
                      : undefined
                  }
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
                  onOpenArtifact={openArtifact}
                  onOpenAllArtifacts={openAllArtifacts}
                  allArtifactCount={allArtifacts.length}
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
            <div className="mx-auto w-full max-w-[1040px] xl:max-w-[1200px] 2xl:max-w-[1400px]">{composerBlock}</div>
          </div>
        )}
        </div>
        <Suspense fallback={<PageLoading />}>
        {knowledgeOpen ? (
          <KnowledgePage
            botId={botId}
            botName={bot.name}
            onClose={() => setKnowledgeOpen(false)}
            onError={setError}
          />
        ) : null}
        {memoryOpen ? (
          <MemoryPage
            botId={botId}
            botName={bot.name}
            onClose={() => setMemoryOpen(false)}
            onError={setError}
          />
        ) : null}
        {vaultOpen ? (
          <VaultPage
            onClose={() => setVaultOpen(false)}
            onError={setError}
            refreshToken={vaultVersion}
          />
        ) : null}
        {skillsOpen ? (
          <SkillsPage onClose={() => setSkillsOpen(false)} onError={setError} />
        ) : null}
        {mcpOpen ? (
          <McpPage onClose={() => setMcpOpen(false)} onError={setError} />
        ) : null}
        {connectorsOpen ? (
          <ConnectorsPage
            onClose={() => setConnectorsOpen(false)}
            onError={setError}
          />
        ) : null}
        {scheduledOpen ? (
          <ScheduledTasksPage
            onClose={() => setScheduledOpen(false)}
            onError={setError}
            refreshToken={scheduledVersion}
            onOpenWorkflows={() => void openPage("workflows")}
            currentBotId={botId}
          />
        ) : null}
        {workflowsOpen ? (
          <WorkflowsPage
            onClose={() => setWorkflowsOpen(false)}
            onError={setError}
            refreshToken={workflowsVersion}
            focusRunId={new URLSearchParams(window.location.search).get("workflowRun")}
            onOpenScheduled={() => void openPage("scheduled")}
            currentBotId={botId}
          />
        ) : null}
        </Suspense>
      </main>

      {botPanelOpen ? (
        <BotPanelDialog
          bots={bots}
          currentBotId={botId}
          selectedBotId={panelBotId}
          onSelect={openPanel}
          onBack={() => setPanelBotId(null)}
          onToggle={() => {
            setBotPanelOpen(false);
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
      ) : null}

      {approval ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={approval.source === "workflow" ? "工作流审批" : "危险操作确认"}
            className="relative w-full max-w-xl rounded-2xl border border-black/[0.08] bg-white p-5 shadow-[0_40px_120px_-24px_rgba(0,0,0,0.35)]"
          >
            {approval.source === "workflow" ? (
              <>
                <div className="flex items-center gap-2">
                  <div className="text-[15px] font-semibold text-zinc-900">工作流需要你的确认</div>
                  {approvalQueue.length > 1 ? (
                    <span className="rounded-full bg-black/[0.05] px-2 py-px text-[10px] text-zinc-600">
                      还有 {approvalQueue.length - 1} 项等待
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                  步骤 <span className="font-mono text-zinc-800">{approval.stepId ?? approval.tool}</span>
                  ：{approval.title ?? approval.tool}
                </p>
                <pre className="thin-scroll mt-3 max-h-52 overflow-auto rounded-xl bg-zinc-50 p-3 text-[11px] leading-5 text-zinc-600">
                  {approval.context || approval.input || "{}"}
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
                    onClick={() => {
                      void decideApproval(true);
                      void openPage("workflows");
                    }}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    {approvalBusy ? "处理中…" : "批准并查看工作流"}
                  </button>
                </div>
              </>
            ) : (
              <>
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
              </>
            )}
          </div>
        </div>
      ) : null}

      <Suspense fallback={<PageLoading />}>
      {settingsOpen ? (
        <GlobalSettingsDialog
          meta={meta}
          onClose={() => setSettingsOpen(false)}
          onLogout={() => void logout()}
          onChanged={() => void refreshAfterSettings()}
          onOpenVault={() => {
            void openPage("vault");
          }}
          onOpenSkills={() => {
            void openPage("skills");
          }}
          onOpenMcp={() => {
            void openPage("mcp");
          }}
          onOpenConnectors={() => {
            void openPage("connectors");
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
            void openPage("mcp");
          }}
          onOpenConnectors={() => {
            void openPage("connectors");
          }}
        />
      ) : null}
      </Suspense>
      {creatingBot ? (
        <CreateBotDialog
          groups={botGroupOptions}
          onClose={() => setCreatingBot(false)}
          onCreated={(created) => {
            setCreatingBot(false);
            setActiveBotId(created.id);
            void api.bots().then(setBots);
          }}
        />
      ) : null}
      <HistoryDialog
        open={historyOpen}
        botId={botId}
        botName={bot.name}
        botAvatar={bot.avatar}
        focusTurnId={historyFocusId}
        onClose={() => {
          setHistoryOpen(false);
          setHistoryFocusId(null);
        }}
      />
      <SearchDialog
        open={searchOpen}
        activeBotId={botId}
        onClose={() => setSearchOpen(false)}
        onSelect={openSearchHit}
      />
      <ShortcutHelpDialog
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        commands={quickCommands}
        onChange={updateQuickCommands}
      />
      {artifactWindowOpen ? (
        <ArtifactPanel
          files={artifactTabs}
          allFiles={allArtifacts}
          activeKey={activeArtifactKey}
          onSelect={setActiveArtifactKey}
          onCloseTab={(key) => {
            const next = artifactTabs.filter((entry) => artifactKey(entry) !== key);
            setArtifactTabs(next);
            if (key === activeArtifactKey) {
              setActiveArtifactKey(next.length > 0 ? artifactKey(next[0]) : null);
            }
          }}
          onAdd={(file) => {
            const key = artifactKey(file);
            setArtifactTabs((current) =>
              current.some((entry) => artifactKey(entry) === key) ? current : [...current, file],
            );
            setActiveArtifactKey(key);
          }}
          onClose={() => setArtifactWindowOpen(false)}
          onSaved={() => void refreshSnapshot()}
          onAgentEdit={(file) =>
            setInput(`请修改工作区文件 \`${file.path}\`：`)
          }
          reservedWidth={rail ? 60 : sidebarWidth}
        />
      ) : null}
    </div>
  );
}

/** 创建新 Bot：先选头像（形状 + 颜色）与名字，再一次性提交 */
