import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotSummary, ConversationSnapshot, FriendContactView, RoomSummary, RoomView, SearchHit, SharedRoomSummary, TurnView, VoiceSettingsView, WebMeta, WorkspaceInfoView } from "@hl/contracts";
import { type BotAvatarStyle } from "@hl/contracts";
import { api, ApiError, openConversationStream } from "../core/index.ts";
import { BotAvatar } from "./bot-avatar.tsx";
import { desktopBridge } from "./desktop-bridge.ts";
import { ArrowDownIcon, BookIcon, BotIcon, ClockIcon, InboxIcon, LayersIcon, LinkIcon, ListChecksIcon, LockIcon, MenuIcon, MessageSquareIcon, MicIcon, FileTextIcon, MoreIcon, PanelRightIcon, RepeatIcon, SearchIcon, SettingsIcon, SlidersIcon, SparkleIcon } from "./icons.tsx";
import { useAppearance } from "./app/appearance.ts";
import { DebugOverlay } from "./app/debug.tsx";
import { useMobileViewportKeyboard } from "./app/mobile-viewport.ts";
import { setAppBadgeCount, syncPushSubscription } from "./app/pwa.ts";
import {
  LEGACY_SETTINGS_PAGE_REDIRECT,
  NAV_DESTINATIONS,
  destinationOfPage,
  pageLabel,
  type NavDestination,
} from "./app/navigation.ts";
import type { ConnectionPageKey } from "./app/pages/connection-page.tsx";
import { NavRail } from "./app/shell/nav-rail.tsx";
import { SectionNav } from "./app/shell/section-nav.tsx";
import { ShellTitlebar } from "./app/shell/shell-titlebar.tsx";

import {
  CHAT_HISTORY_PAGE_SIZE,
  collectHistoryTurns,
  displayPhaseOf,
  initialVisibleTurnCount,
  visibleTurnStep,
  followBottom,
  cancelFollowBottom,
  isFollowBottomActive,
  isMobileClient,
  markCompletionSeen,
  newClientTurnId,
  pendingTurn,
  reconcileBots,
  statusLabel,
  statusDotClass,
  type PendingSend,
} from "./app/helpers.ts";
import { pageChunks, panelChunks, preloadDialog, preloadPage, preloadPanel, type DialogKey, type PageKey } from "./app/chunk-preload.ts";
import { prefetchData } from "./app/prefetch-data.ts";
import { ResizablePanel } from "./dialog-resize.tsx";
import type { CommandAction } from "./search-dialog.tsx";
import {
  BootScreen,
  CompactionNotice,
  ConversationSkeleton,
  EmptyState,
  PageLoading,
  TurnBlock,
} from "./app/components.tsx";
import type { BotSettingsTab } from "./bot-settings-dialog.tsx";
import type { SettingsSection } from "./global-settings-dialog.tsx";
import { INITIAL_WORKSPACE_TABS, type TabKind, type WorkspaceTab } from "./app/workspace-tabs.ts";
import { clearViewCache } from "./app/view-cache.ts";
import { clearConversationCache } from "./app/conversation-cache.ts";
import { clearConversationSync, prefetchConversation } from "./app/conversation-sync.ts";
import { artifactKey, botIdFromArtifactUrl, collectArtifacts, type ArtifactRef } from "./app/artifacts.ts";
import { Composer } from "./app/composer.tsx";
import { Sidebar } from "./app/sidebar.tsx";
import { useComposer } from "./app/use-composer.ts";
import { useHostSession } from "./app/use-host-session.ts";
import { useModelContext } from "./app/use-model-context.ts";
import { useSidebar } from "./app/use-sidebar.ts";
import { PwaInstallBanner } from "./pwa-banner.tsx";
import { AuthRequired } from "./auth-required.tsx";
import type { GatewayPanelView } from "./gateway-panel.tsx";
import { useGatewaySocial } from "./app/use-gateway-social.ts";
import { WindowControls } from "./app/window-controls.tsx";
import { useRoute, navigate } from "./app/router.tsx";
import { approvalDetailText, approvalTechnicalText } from "./app/approval-format.ts";
import { toolLabel } from "./bot-settings/tool-labels.ts";
import { gatewayApi } from "../core/gateway-api.ts";
import { CreateRoomDialog } from "./rooms/room-dialogs.tsx";
import { RoomPage } from "./rooms/room-page.tsx";
import { SharedRoomPage } from "./rooms/shared-room-page.tsx";
import { CreateSharedRoomDialog, SharedInviteCenterDialog } from "./rooms/shared-room-dialogs.tsx";
import { subscribeRoomHostEvents } from "./rooms/room-events.ts";
const CheckpointPage = lazy(() =>
  import("./checkpoint-dialog.tsx").then((module) => ({ default: module.CheckpointPage })),
);
const HistoryDialog = lazy(() => import("./history-dialog.tsx").then((module) => ({ default: module.HistoryDialog })));
const SearchDialog = lazy(() => import("./search-dialog.tsx").then((module) => ({ default: module.SearchDialog })));
const ShortcutHelpDialog = lazy(() =>
  import("./shortcut-help-dialog.tsx").then((module) => ({ default: module.ShortcutHelpDialog })),
);
const CreateBotDialog = lazy(() => import("./app/dialogs.tsx").then((module) => ({ default: module.CreateBotDialog })));
const BotPanelDialog = lazy(() => import("./app/dialogs.tsx").then((module) => ({ default: module.BotPanelDialog })));
const GatewayPanel = lazy(() => import("./gateway-panel.tsx").then((module) => ({ default: module.GatewayPanel })));
const VoiceCallOverlay = lazy(() =>
  import("./voice-call/voice-call-overlay.tsx").then((module) => ({ default: module.VoiceCallOverlay })),
);

// 页面挂载后常驻：切换只切显隐，避免每次点开都重新挂载、重新拉数据。
const KnowledgePage = memo(lazy(() =>
  pageChunks.knowledge().then((module) => ({ default: module.KnowledgePage })),
));
const MemoryPage = memo(lazy(() =>
  pageChunks.memory().then((module) => ({ default: module.MemoryPage })),
));
const VaultPage = memo(lazy(() =>
  pageChunks.vault().then((module) => ({ default: module.VaultPage })),
));
const SkillsPage = memo(lazy(() =>
  pageChunks.skills().then((module) => ({ default: module.SkillsPage })),
));
const McpPage = memo(lazy(() =>
  pageChunks.mcp().then((module) => ({ default: module.McpPage })),
));
const ConnectorsPage = memo(lazy(() =>
  pageChunks.connectors().then((module) => ({ default: module.ConnectorsPage })),
));
const ScheduledTasksPage = memo(lazy(() =>
  pageChunks.scheduled().then((module) => ({ default: module.ScheduledTasksPage })),
));
const WorkflowsPage = memo(lazy(() =>
  pageChunks.workflows().then((module) => ({ default: module.WorkflowsPage })),
));
const PluginsPage = memo(lazy(() =>
  pageChunks.plugins().then((module) => ({ default: module.PluginsPage })),
));
const SettingsPage = memo(lazy(() =>
  pageChunks.settings().then((module) => ({ default: module.GlobalSettingsDialog })),
));
const AgentSettingsPage = memo(lazy(() =>
  pageChunks.agentSettings().then((module) => ({ default: module.BotSettingsDialog })),
));
const TodayPage = memo(lazy(() =>
  pageChunks.today().then((module) => ({ default: module.TodayPage })),
));
const AgentsPage = memo(lazy(() =>
  pageChunks.agents().then((module) => ({ default: module.AgentsPage })),
));
const AgentOverviewPage = memo(lazy(() =>
  pageChunks.agent().then((module) => ({ default: module.AgentOverviewPage })),
));
const ConnectionsPage = memo(lazy(() =>
  pageChunks.connections().then((module) => ({ default: module.ConnectionsPage })),
));
const CapabilitiesPage = memo(lazy(() =>
  pageChunks.capabilities().then((module) => ({ default: module.CapabilitiesPage })),
));
const LibraryPage = memo(lazy(() =>
  pageChunks.library().then((module) => ({ default: module.LibraryPage })),
));
const DocumentsPage = memo(lazy(() =>
  pageChunks.documents().then((module) => ({ default: module.DocumentsPage })),
));
const SitesPage = memo(lazy(() =>
  pageChunks.sites().then((module) => ({ default: module.SitesPage })),
));
const RoutinesPage = memo(lazy(() =>
  pageChunks.routines().then((module) => ({ default: module.RoutinesPage })),
));
const WebJobsPage = memo(lazy(() =>
  pageChunks.webjobs().then((module) => ({ default: module.WebJobsPage })),
));
const ConnectionPage = memo(lazy(() =>
  pageChunks.gateway().then((module) => ({ default: module.ConnectionPage })),
));
const TemplatesPage = memo(lazy(() =>
  pageChunks.templates().then((module) => ({ default: module.TemplatesPage })),
));
const InboxPage = memo(lazy(() =>
  pageChunks.inbox().then((module) => ({ default: module.InboxPage })),
));
// 右侧重面板按需加载：终端(xterm)、产物渲染器、代码高亮都不再进入首屏主包
const WorkspacePanel = memo(lazy(() =>
  panelChunks.workspace().then((module) => ({ default: module.WorkspacePanel })),
));
const ArtifactPanel = lazy(() =>
  panelChunks.artifact().then((module) => ({ default: module.ArtifactPanel })),
);
const BrowserPanel = lazy(() =>
  panelChunks.browser().then((module) => ({ default: module.BrowserPanel })),
);

const SETTINGS_SECTION_KEYS = new Set<SettingsSection>([
  "general",
  "appearance",
  "models",
  "usage",
  "logs",
  "data",
  "computer",
  "voice",
  "safety",
  "runtime",
  "desktop",
  "archived",
  "about",
]);
const SETTINGS_SECTION_LABELS: Record<SettingsSection, string> = {
  general: "通用",
  appearance: "外观",
  models: "模型",
  usage: "用量与费用",
  logs: "运行日志与诊断",
  data: "数据备份",
  computer: "电脑操作",
  voice: "语音通话",
  safety: "助手安全",
  runtime: "运行环境",
  desktop: "桌面端",
  archived: "已归档 Bot",
  about: "关于",
};
const CONNECTION_PAGE_KEYS: readonly ConnectionPageKey[] = [
  "gateway",
  "pwa",
  "remoteHosts",
  "remoteBots",
];
function isGatewayOnlyPage(page: PageKey | null): boolean {
  return page === "gateway" || page === "pwa" || page === "connections";
}
const BOT_SETTINGS_TAB_KEYS = new Set<BotSettingsTab>([
  "general",
  "tools",
  "skills",
  "connectors",
  "mcp",
  "codeAgent",
  "soul",
  "learning",
]);

interface DeepLinkTarget {
  approvalId?: string;
  turnId?: string;
  nonce: number;
}

function parseDeepLinkTarget(params: URLSearchParams, nonce: number): DeepLinkTarget {
  const approvalId = params.get("approval")?.trim() || undefined;
  const turnId = params.get("turn")?.trim() || undefined;
  const target: DeepLinkTarget = { nonce };
  if (approvalId) target.approvalId = approvalId;
  if (turnId) target.turnId = turnId;
  return target;
}

export function App() {
  const appearance = useAppearance();
  useMobileViewportKeyboard();
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const gatewayEnabled = meta ? meta.gatewayMode !== false : false;
  const [bots, setBots] = useState<BotSummary[]>([]);
  // 与“今天”共用同一份待决定数据：按 bot 计数供侧栏/助理卡片/输入框提示条使用，避免口径不一致。
  const [todayNeedsByBot, setTodayNeedsByBot] = useState<Record<string, number> | null>(null);
  const [todayNeedsTotal, setTodayNeedsTotal] = useState(0);
  /** 合并 Bot 列表刷新：内容没变时保持引用不变，避免流式期间整页重复渲染 */
  const applyBots = useCallback(
    (value: BotSummary[] | ((current: BotSummary[]) => BotSummary[])) => {
      setBots((current) =>
        reconcileBots(current, typeof value === "function" ? value(current) : value),
      );
    },
    [],
  );
  const botsWithTodayNeeds = useMemo(() => {
    if (!todayNeedsByBot) return bots;
    return bots.map((entry) => ({ ...entry, needsYou: todayNeedsByBot[entry.id] ?? 0 }));
  }, [bots, todayNeedsByBot]);
  const [error, setError] = useState<string | null>(null);
  /** 非错误提示（例如 /computer 命令结果），几秒后自动消失 */
  const [notice, setNotice] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [activeBotId, setActiveBotId] = useState<string>(() => {
    try {
      return new URLSearchParams(window.location.search).get("bot") || "main";
    } catch {
      return "main";
    }
  });
  const [creatingBot, setCreatingBot] = useState(false);
  const [pinned, setPinned] = useState(true);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  const autoReadPendingRef = useRef(false);
  const sidebar = useSidebar();
  const social = useGatewaySocial(gatewayEnabled);
  const [deepLinkTarget, setDeepLinkTarget] = useState<DeepLinkTarget>(() =>
    parseDeepLinkTarget(new URLSearchParams(window.location.search), 0),
  );
  const [pendingDmPeerId, setPendingDmPeerId] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("dm"),
  );
  const [updateReady, setUpdateReady] = useState(false);
  const handledTurnKeyRef = useRef("");
  const [gatewayPanel, setGatewayPanel] = useState<GatewayPanelView | null>(null);
  // Push / 通知深链：/?dm=<好友 userId> 打开对应私聊；等待 Gateway 社交状态就绪后再处理（也支持 SW postMessage 再次触发）
  useEffect(() => {
    if (!pendingDmPeerId || social.status !== "ready") return;
    const friend = social.friends.find((entry) => entry.user.id === pendingDmPeerId);
    if (!friend) return;
    if (appearance.shell === "redesign") {
      // 新壳：好友与私聊归属「连接」分区，不再弹旧的全屏覆盖层
      void openPage("connections", friend.user.id);
    } else {
      // 旧壳好友面板是独立覆盖层：先收起当前整屏页，避免关闭设置后露出另一层
      closePages();
      setGatewayPanel({ kind: "dm", friend });
    }
    setPendingDmPeerId(null);
    const params = new URLSearchParams(window.location.search);
    if (params.get("dm")) {
      params.delete("dm");
      const query = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (query ? "?" + query : "") + window.location.hash);
    }
  }, [pendingDmPeerId, social.status, social.friends, appearance.shell]);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettingsView | null>(null);
  const [voiceCallOpen, setVoiceCallOpen] = useState(false);
  const [agentSettingsBotId, setAgentSettingsBotId] = useState<string | null>(null);
  const [botSettingsTab, setBotSettingsTab] = useState<BotSettingsTab>("general");
  const [memoryTab, setMemoryTab] = useState<"timeline" | "library" | "md" | "history">("timeline");
  const [memoryFocus, setMemoryFocus] = useState<string | null>(null);
  /** 当前整屏页面；null 表示显示对话 */
  const [activePage, setActivePage] = useState<PageKey | null>(null);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [activeRoomId, setActiveRoomIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem("hl.activeRoomId") || null;
    } catch {
      return null;
    }
  });
  const [creatingRoom, setCreatingRoom] = useState(false);
  const setActiveRoomId = useCallback((roomId: string | null) => {
    setActiveRoomIdState(roomId);
    try {
      if (roomId) localStorage.setItem("hl.activeRoomId", roomId);
      else localStorage.removeItem("hl.activeRoomId");
    } catch {
      // ignore
    }
  }, []);
  // ── 共享群聊（Gateway 多人 + 各自主人的 Bot） ─────────────────────────────
  const [sharedRooms, setSharedRooms] = useState<SharedRoomSummary[]>([]);
  const [sharedInviteCount, setSharedInviteCount] = useState(0);
  const [activeSharedRoomId, setActiveSharedRoomIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem("hl.activeSharedRoomId") || null;
    } catch {
      return null;
    }
  });
  const [creatingSharedRoom, setCreatingSharedRoom] = useState(false);
  const [sharedInviteCenterOpen, setSharedInviteCenterOpen] = useState(false);
  const [pendingSharedAddBotRoomId, setPendingSharedAddBotRoomId] = useState<string | null>(null);
  const setActiveSharedRoomId = useCallback((roomId: string | null) => {
    setActiveSharedRoomIdState(roomId);
    try {
      if (roomId) localStorage.setItem("hl.activeSharedRoomId", roomId);
      else localStorage.removeItem("hl.activeSharedRoomId");
    } catch {
      // ignore
    }
  }, []);
  const refreshShared = useCallback(async (): Promise<void> => {
    if (!gatewayEnabled) return;
    try {
      const [roomsResult, invitesResult] = await Promise.all([
        gatewayApi.sharedRooms(),
        gatewayApi.sharedRoomInvites(),
      ]);
      setSharedRooms(Array.isArray(roomsResult.rooms) ? roomsResult.rooms : []);
      setSharedInviteCount(Array.isArray(invitesResult.incoming) ? invitesResult.incoming.length : 0);
    } catch {
      // 未登录/未配置 Gateway 时静默忽略；共享群聊不阻塞主界面
    }
  }, [gatewayEnabled]);
  const refreshRooms = useCallback(async (): Promise<void> => {
    try {
      const result = await api.rooms();
      setRooms(result.rooms);
    } catch {
      // 房间列表失败不阻塞主界面；打开群聊时 RoomPage 会单独报错
    }
  }, []);
  const upsertRoomSummary = useCallback((room: RoomSummary) => {
    setRooms((current) => [room, ...current.filter((item) => item.id !== room.id)]);
  }, []);
  /** 打开过的页面常驻挂载，再次切换只切显隐，保留滚动位置与页内状态 */
  const [visitedPages, setVisitedPages] = useState<ReadonlySet<PageKey>>(() => new Set<PageKey>());
  const [vaultVersion, setVaultVersion] = useState(0);
  const [scheduledVersion, setScheduledVersion] = useState(0);
  const [workflowsVersion, setWorkflowsVersion] = useState(0);
  const [proactiveVersion, setProactiveVersion] = useState(0);
  const [pluginsVersion, setPluginsVersion] = useState(0);
  const [tasksVersion, setTasksVersion] = useState(0);
  const [matterVersion, setMatterVersion] = useState(0);
  // 产物预览分栏面板
  const [artifactWindowOpen, setArtifactWindowOpen] = useState(false);
  const [artifactTabs, setArtifactTabs] = useState<ArtifactRef[]>([]);
  const [activeArtifactKey, setActiveArtifactKey] = useState<string | null>(null);
  // 面板默认展示产物清单，只有点具体文件时才打开预览 Tab
  const [artifactListView, setArtifactListView] = useState(false);
  // 右侧工作区多标签面板：启动时默认收起，由用户主动打开
  const [workspaceMode, setWorkspaceMode] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTabs, setWorkspaceTabs] = useState<WorkspaceTab[]>(INITIAL_WORKSPACE_TABS);
  const [activeWorkspaceTabId, setActiveWorkspaceTabId] = useState<string | null>(null);
  const [workspaceMaximized, setWorkspaceMaximized] = useState(false);
  // 工作区概要（真实名称），给空状态展示
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfoView | null>(null);
  // 右侧原生浏览器面板（仅桌面端提供）
  const browserBridge = desktopBridge()?.browser;
  const [browserOpen, setBrowserOpen] = useState(false);
  const workspaceTabsRef = useRef(workspaceTabs);
  const activeWorkspaceTabRef = useRef(activeWorkspaceTabId);
  const workspaceOpenRef = useRef(workspaceOpen);
  const browserOpenRef = useRef(browserOpen);
  const responsiveCollapsedRef = useRef<"workspace" | "browser" | null>(null);
  const wasNarrowRef = useRef(window.innerWidth < 1100);
  const workspaceTabSeq = useRef(1);
  const botsRef = useRef(bots);
  /** 侧栏行用稳定回调 + memo：切换/流式输出时不重渲染所有 Bot 行 */
  const switchBotRef = useRef<(botId: string) => void>(() => undefined);
  const openBotSettingsRef = useRef<(botId: string) => void>(() => undefined);
  const openSettingsRef = useRef<() => void>(() => undefined);
  const onSwitchBot = useCallback((id: string) => {
    // 从好友/私聊面板切回 Bot 聊天时先收起面板，避免盖住聊天界面
    setGatewayPanel(null);
    setActiveRoomId(null);
    setActiveSharedRoomId(null);
    switchBotRef.current(id);
  }, [setActiveRoomId, setActiveSharedRoomId]);
  const onOpenBotSettings = useCallback((id: string) => openBotSettingsRef.current(id), []);
  const onOpenSettings = useCallback(() => openSettingsRef.current(), []);
  const onPrefetchBot = useCallback((id: string) => prefetchConversation(id), []);
  workspaceTabsRef.current = workspaceTabs;
  activeWorkspaceTabRef.current = activeWorkspaceTabId;
  workspaceOpenRef.current = workspaceOpen;
  browserOpenRef.current = browserOpen;
  botsRef.current = bots;

  function closeWorkspacePanel(): void {
    responsiveCollapsedRef.current = null;
    setWorkspaceOpen(false);
  }

  function closeBrowserPanel(): void {
    // 嵌入工作区标签下的浏览器不由此函数关闭：切产物/收起面板不应让共享视图变空白。
    if (!browserOpen) return;
    responsiveCollapsedRef.current = null;
    setBrowserOpen(false);
    void browserBridge?.close();
  }

  const openNativeBrowser = useCallback(
    (url?: string) => {
      setWorkspaceOpen(false);
      setArtifactWindowOpen(false);
      responsiveCollapsedRef.current = null;
      if (!browserBridge) return;
      setBrowserOpen(true);
      void browserBridge.open().then(() => {
        if (url) void browserBridge.navigate(url);
      });
    },
    [browserBridge],
  );

  /** Agent 打开浏览器时，统一落到工作区的“浏览器”标签，不再另开右侧面板。 */
  const showWorkspaceBrowser = useCallback(() => {
    const existing = workspaceTabsRef.current.find((tab) => tab.kind === "browser");
    if (existing) {
      setActiveWorkspaceTabId(existing.id);
      return;
    }
    workspaceTabSeq.current += 1;
    const id = `browser-${workspaceTabSeq.current}`;
    setWorkspaceTabs((current) => [
      ...current,
      { id, kind: "browser" as const, title: "浏览器" },
    ]);
    setActiveWorkspaceTabId(id);
  }, []);

  /** Bot 操作电脑时自动弹出工作区的“远程桌面”标签（只读观看，不接管）。 */
  const showWorkspaceDesktop = useCallback(() => {
    const existing = workspaceTabsRef.current.find((tab) => tab.kind === "desktop");
    if (existing) {
      setActiveWorkspaceTabId(existing.id);
      return;
    }
    workspaceTabSeq.current += 1;
    const id = `desktop-${workspaceTabSeq.current}`;
    setWorkspaceTabs((current) => [
      ...current,
      { id, kind: "desktop" as const, title: "远程桌面" },
    ]);
    setActiveWorkspaceTabId(id);
  }, []);

  /** 收到 computer_* tool_call：仅当该 Bot 开启了自动弹出时才打开桌面画面。 */
  const handleComputerTool = useCallback((toolBotId: string) => {
    if (!botsRef.current.find((bot) => bot.id === toolBotId)?.autoOpenRemoteDesktop) return;
    setBrowserOpen(false);
    setArtifactWindowOpen(false);
    responsiveCollapsedRef.current = null;
    setWorkspaceMode(true);
    setWorkspaceOpen(true);
    showWorkspaceDesktop();
  }, [showWorkspaceDesktop]);

  useEffect(() => {
    const onAuthRequired = () => setAuthRequired(true);
    window.addEventListener("hl:auth-required", onAuthRequired);
    return () => window.removeEventListener("hl:auth-required", onAuthRequired);
  }, []);

  // 登录失效 / 登出后清空会话内存缓存，避免下一个账号看到上一个账号的对话
  useEffect(() => {
    if (!authRequired) return;
    clearConversationCache();
    clearConversationSync();
  }, [authRequired]);

  // Gateway 入口模式下会话失效也整页回到 `/`，显示与“新开页面”一致的入口登录页；
  // 本地直连/桌面环境没有入口接口（非 JSON 响应），继续显示内嵌登录页。
  const entryLoginRedirectRef = useRef(false);
  useEffect(() => {
    if (!authRequired || entryLoginRedirectRef.current) return;
    let cancelled = false;
    void fetch("/portal-api/state", { credentials: "same-origin", cache: "no-store" })
      .then((response) => {
        if (cancelled) return;
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) return;
        if (response.status === 401 || response.status === 403) {
          entryLoginRedirectRef.current = true;
          window.location.replace("/");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authRequired]);

  useEffect(() => {
    const active = workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId);
    if (active?.kind === "browser") setBrowserOpen(false);
  }, [activeWorkspaceTabId, workspaceTabs]);

  useEffect(() => {
    if (!browserBridge) return;
    return browserBridge.onOpened(() => {
      // 独立面板自己挂载时的 open 事件，不当作 Agent 请求处理。
      if (browserOpenRef.current) return;
      const active = workspaceTabsRef.current.find(
        (tab) => tab.id === activeWorkspaceTabRef.current,
      );
      // 嵌入面板自己挂载时发出的事件，直接忽略，避免循环切换。
      if (workspaceOpenRef.current && active?.kind === "browser") {
        setBrowserOpen(false);
        return;
      }
      // Agent 请求打开浏览器：在工作区“浏览器”标签里显示，保持与聊天同屏。
      setBrowserOpen(false);
      setArtifactWindowOpen(false);
      responsiveCollapsedRef.current = null;
      setWorkspaceMode(true);
      setWorkspaceOpen(true);
      showWorkspaceBrowser();
    });
  }, [browserBridge, showWorkspaceBrowser]);

  // 窄窗口自动收起工作区/独立浏览器；变宽后恢复被自动收起的那一侧。
  useEffect(() => {
    const onResize = (): void => {
      const narrow = window.innerWidth < 1100;
      if (narrow && !wasNarrowRef.current) {
        wasNarrowRef.current = true;
        if (workspaceOpenRef.current) {
          setWorkspaceOpen(false);
          responsiveCollapsedRef.current = "workspace";
        }
        if (browserOpenRef.current) {
          setBrowserOpen(false);
          void browserBridge?.close();
          responsiveCollapsedRef.current = "browser";
        }
        return;
      }
      if (!narrow && wasNarrowRef.current && window.innerWidth >= 1180) {
        wasNarrowRef.current = false;
        if (responsiveCollapsedRef.current) {
          if (responsiveCollapsedRef.current === "browser") {
            setBrowserOpen(true);
          } else {
            setWorkspaceOpen(true);
          }
          responsiveCollapsedRef.current = null;
        }
      }
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [browserBridge]);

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
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [historyFocusId, setHistoryFocusId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  /** 顶栏「更多」菜单：收纳记忆/知识库/定时任务，保持顶栏只有五个动作 */
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  // Bot 面板弹窗（@ 委托 / 点击 Bot 头像打开）
  const [botPanelOpen, setBotPanelOpen] = useState(false);
  const [panelBotId, setPanelBotId] = useState<string | null>(null);
  const [panelSnapshot, setPanelSnapshot] = useState<ConversationSnapshot | null>(null);
  const [panelActive, setPanelActive] = useState<TurnView | null>(null);
  const [panelInput, setPanelInput] = useState("");
  const [panelSending, setPanelSending] = useState(false);
  const panelSeqRef = useRef(0);
  /** 面板数据请求序号与当前目标，防止旧响应写进新面板 */
  const panelFetchSeqRef = useRef(0);
  const panelBotIdRef = useRef<string | null>(null);
  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  /** 首次定位到对话底部用瞬时滚动，之后流式追加内容用短时平滑跟随 */
  const followSmoothRef = useRef(false);
  /** 主对话历史：首屏只显示最近若干轮（手机端更少），向上滚动再展开 */
  const [visibleTurnCount, setVisibleTurnCount] = useState(initialVisibleTurnCount);
  const [olderTurns, setOlderTurns] = useState<TurnView[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number | undefined>(undefined);
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const scrollAnchorRef = useRef<{ top: number; height: number } | null>(null);
  const historyLoadingRef = useRef(false);
  const suppressHistoryLoadRef = useRef(false);
  const lastHistoryLoadAtRef = useRef(0);
  /** 打开页面/弹窗的序号：切换目标后，旧的 chunk 预取结果不再落地 */
  const navSeqRef = useRef(0);

  // ---- 路由：hash 镜像「能力页」，支持深链分享与浏览器前进/后退 ----
  // 只同步 page 维度；弹窗与右侧面板维持既有 state 行为，避免路由状态机过度膨胀。
  const route = useRoute();
  const routePage = route.page;
  const routeArg = route.dialogArg;
  const routeTab = route.dialogTab;
  useEffect(() => {
    // 旧「我的助理」整页入口已拆入现有分区：旧深链回到当前助理对话。
    if (routePage === "assistant") {
      navigate({ page: null, dialog: null, panel: null }, true);
      return;
    }
    // 旧设置深链（settings&a=inbox / skills / gateway …）重定向到新的一级分区页面
    const legacyTarget =
      routePage === "settings" && routeArg ? LEGACY_SETTINGS_PAGE_REDIRECT[routeArg] : undefined;
    if (legacyTarget) {
      navigate({ page: legacyTarget, dialog: null, panel: null }, true);
      return;
    }
    const p =
      routePage && Object.prototype.hasOwnProperty.call(pageChunks, routePage)
        ? (routePage as PageKey)
        : null;
    setActivePage(p);
    if (p) {
      setVisitedPages((current) => (current.has(p) ? current : new Set(current).add(p)));
      // 打开设置等整屏页面时收起旧版好友/私聊覆盖层，避免它继续压在页面上方
      setGatewayPanel(null);
    }
    if (p === "settings") {
      const section =
        routeArg && SETTINGS_SECTION_KEYS.has(routeArg as SettingsSection)
          ? (routeArg as SettingsSection)
          : "general";
      setSettingsSection(section);
    } else if (p === "agentSettings") {
      setAgentSettingsBotId(routeArg ?? null);
      const tab =
        routeTab && BOT_SETTINGS_TAB_KEYS.has(routeTab as BotSettingsTab)
          ? (routeTab as BotSettingsTab)
          : "general";
      setBotSettingsTab(tab);
    } else if (p === "memory") {
      if (routeArg === "timeline" || routeArg === "library" || routeArg === "md" || routeArg === "history") {
        setMemoryTab(routeArg);
      }
      setMemoryFocus(route.focus ?? null);
    }
  }, [routePage, routeArg, routeTab, route.focus]);

  const botId = bots.some((entry) => entry.id === activeBotId)
    ? activeBotId
    : (bots[0]?.id ?? "main");
  const botIdRef = useRef(botId);

  const {
    snapshot,
    active,
    activeTurns,
    setActiveTurns,
    sending,
    setSending,
    stopping,
    setStopping,
    approvalQueue,
    dismissApproval,
    setApprovalQueue,
    approval,
    approvalBusy,
    setApprovalBusy,
    connection,
    pendingRef,
    applySnapshot,
    refreshSnapshot,
    loadInitial,
    refreshBots,
  } = useHostSession({
    botId,
    botIdRef,
    authRequired,
    setMeta,
    setBots: applyBots,
    setError,
    setAuthRequired,
    setPinned,
    setVaultVersion,
    setScheduledVersion,
    setWorkflowsVersion,
    setProactiveVersion,
    setPluginsVersion,
    setTasksVersion,
    setMatterVersion,
    onComputerTool: handleComputerTool,
  });

  const approvalRawDetail = approval
    ? approval.source === "workflow"
      ? approval.context ?? approval.input
      : approval.input
    : undefined;
  const approvalDetail = approvalDetailText(approvalRawDetail);
  const approvalTechnical = approvalTechnicalText(approvalRawDetail);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice((current) => (current === notice ? null : current));
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // 对话输入框上方的“待你决定”提示条 + 侧栏/助理卡片计数：都取“今天”的同一份 needsYou。
  useEffect(() => {
    if (authRequired) return;
    let alive = true;
    void api.today()
      .then((view) => {
        if (!alive) return;
        const counts: Record<string, number> = {};
        for (const entry of view.needsYou) {
          if (!entry.botId) continue;
          counts[entry.botId] = (counts[entry.botId] ?? 0) + 1;
        }
        setTodayNeedsByBot(counts);
        setTodayNeedsTotal(view.needsYou.length);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [matterVersion, authRequired]);

  useEffect(() => {
    if (authRequired) return;
    void refreshRooms();
  }, [authRequired, refreshRooms]);

  useEffect(() => {
    if (!gatewayEnabled || authRequired || social.status !== "ready") return;
    void refreshShared();
  }, [gatewayEnabled, authRequired, social.status, social.eventVersion, refreshShared]);

  useEffect(() => {
    return subscribeRoomHostEvents((event) => {
      if (event.type === "room.changed") {
        if (event.roomId === "__resync__") {
          void refreshRooms();
          return;
        }
        if (event.action === "deleted") {
          setRooms((current) => current.filter((item) => item.id !== event.roomId));
          setActiveRoomIdState((current) => {
            if (current !== event.roomId) return current;
            try {
              localStorage.removeItem("hl.activeRoomId");
            } catch {
              // ignore
            }
            return null;
          });
          return;
        }
        if (event.room) upsertRoomSummary(event.room);
        return;
      }
      if (event.type === "room.timeline" && event.roomId === "__resync__") {
        void refreshRooms();
      }
    });
  }, [refreshRooms, upsertRoomSummary]);

  const composer = useComposer({
    botId,
    sending,
    active,
    activeTurns,
    setError,
    setAuthRequired,
    onBindPending: (pending) => {
      pendingRef.current = pending;
    },
    onCommitSend: async (pending, mode) => {
      if (!mode.steerTurnId) addPendingTurn(pending);
      await postTurn(pending);
    },
    onCommand: async (name) => {
      if (
        name === "compact" ||
        name === "压缩" ||
        name === "openui" ||
        name === "openui-demo" ||
        name === "ui-demo" ||
        name === "界面演示"
      ) {
        return false;
      }
      if (name === "computer" || name === "电脑操作" || name === "电脑") {
        try {
          const result = await api.computerCommand(botId);
          setError(null);
          setNotice(result.message);
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
        return true;
      }
      setError(`未知命令 /${name}；可用命令：/compact、/压缩、/openui、/computer`);
      return true;
    },
  });

  useEffect(() => {
    botIdRef.current = botId;
  }, [botId]);

  // iOS PWA 启动/回前台：请求持久化存储；推送订阅只在 Gateway 恰好启用时同步。
  useEffect(() => {
    try {
      void navigator.storage?.persist?.().catch(() => undefined);
    } catch {
      // 忽略不支持的环境
    }
  }, []);

  // 本地匿名模式的 Host 不返回 Gateway 功能：把遗留深链（gateway/pwa/friends）重定向到远端节点页。
  useEffect(() => {
    if (!meta || gatewayEnabled) return;
    if (!isGatewayOnlyPage(activePage)) return;
    const next: PageKey = "remoteHosts";
    setVisitedPages((current) => (current.has(next) ? current : new Set(current).add(next)));
    setActivePage(next);
    navigate({ page: next, dialog: null, panel: null }, true);
  }, [meta, gatewayEnabled, activePage]);

  // 登录成功后（含冷启动后登录）对齐一次推送订阅；本地匿名模式不请求 Gateway 推送。
  useEffect(() => {
    if (!gatewayEnabled || authRequired || !meta) return;
    void syncPushSubscription();
    const onResume = (): void => {
      if (document.visibilityState === "visible") void syncPushSubscription();
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("online", onResume);
    return () => {
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [gatewayEnabled, authRequired, meta]);

  // 待审批数显示到主屏图标角标（不支持角标的环境静默忽略）
  useEffect(() => {
    setAppBadgeCount(approvalQueue.length);
  }, [approvalQueue.length]);

  // 新版本 Service Worker 已激活时提示刷新（main.tsx 派发）
  useEffect(() => {
    const onReady = (): void => setUpdateReady(true);
    window.addEventListener("hl:update-ready", onReady);
    return () => window.removeEventListener("hl:update-ready", onReady);
  }, []);

  // Service Worker 通知点击：已打开的页面直接路由，不整页刷新
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (!data || data.type !== "hl:navigate" || typeof data.url !== "string") return;
      let url: URL;
      try {
        url = new URL(data.url, window.location.origin);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      const params = url.searchParams;
      const target = parseDeepLinkTarget(params, Date.now());
      handledTurnKeyRef.current = "";
      const targetBot = params.get("bot");
      if (targetBot) switchBotRef.current(targetBot);
      if (target.approvalId || target.turnId) setDeepLinkTarget(target);
      const peerId = params.get("dm");
      if (peerId) setPendingDmPeerId(peerId);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  // 通知深链：多条待审批时把目标审批排到队首（审批弹窗展示 approvalQueue[0]）
  useEffect(() => {
    const targetId = deepLinkTarget.approvalId;
    if (!targetId) return;
    setApprovalQueue((current) => {
      const index = current.findIndex((entry) => entry.id === targetId);
      if (index <= 0) return current;
      return [current[index]!, ...current.slice(0, index), ...current.slice(index + 1)];
    });
  }, [deepLinkTarget, approvalQueue, setApprovalQueue]);

  // 通知深链：定位到指定的回合并短暂高亮
  useEffect(() => {
    const turnId = deepLinkTarget.turnId;
    if (!turnId || approval || activePage) return;
    const key = `${turnId}:${deepLinkTarget.nonce}`;
    if (handledTurnKeyRef.current === key) return;
    const element = document.getElementById(`turn-${turnId}`);
    if (!element) return;
    handledTurnKeyRef.current = key;
    element.scrollIntoView({ block: "center" });
    element.classList.add("deep-link-highlight");
    window.setTimeout(() => element.classList.remove("deep-link-highlight"), 2600);
  }, [deepLinkTarget, approval, activePage, snapshot, visibleTurnCount]);

  const snapshotTurns = snapshot?.turns ?? [];
  const hiddenSnapshotCount = Math.max(0, snapshotTurns.length - visibleTurnCount);
  const canLoadEarlier =
    hiddenSnapshotCount > 0 || (historyHasMore && (snapshotTurns.length > 0 || olderTurns.length > 0));

  function resetChatHistory(): void {
    setVisibleTurnCount(initialVisibleTurnCount());
    setOlderTurns([]);
    setHistoryCursor(undefined);
    setHistoryHasMore(true);
    setHistoryError(null);
    setHistoryLoading(false);
    historyLoadingRef.current = false;
    suppressHistoryLoadRef.current = false;
    scrollAnchorRef.current = null;
    lastHistoryLoadAtRef.current = 0;
    followSmoothRef.current = false;
    cancelFollowBottom(scrollRef.current);
  }

  // 换 Bot 或会话重建后，已展开的历史与分页游标都要从头开始
  useEffect(() => {
    resetChatHistory();
  }, [botId, snapshot?.epoch]);

  // 从快照最早一轮的时间戳往前翻；+1 是为了让同毫秒的旧轮也能进入历史页
  useEffect(() => {
    if (!snapshot || snapshot.conversation.botId !== botId || historyCursor !== undefined) return;
    const earliest = snapshotTurns[0];
    setHistoryCursor((earliest?.startedAt ?? Date.now()) + 1);
  }, [botId, snapshot, snapshotTurns, historyCursor]);

  // 前置内容后把视口锚回原来的消息，避免向上加载时页面跳动
  useLayoutEffect(() => {
    if (historyLoading) return;
    const anchor = scrollAnchorRef.current;
    const node = scrollRef.current;
    if (!anchor || !node) return;
    scrollAnchorRef.current = null;
    node.scrollTop = anchor.top + (node.scrollHeight - anchor.height);
    suppressHistoryLoadRef.current = false;
  }, [visibleTurnCount, olderTurns.length, historyLoading]);

  async function loadOlder(): Promise<void> {
    if (suppressHistoryLoadRef.current || historyLoadingRef.current) return;
    // 前置内容后的程序化滚动也会触发 onScroll，短暂冷却避免一次滚动连拉多页
    if (Date.now() - lastHistoryLoadAtRef.current < 300) return;
    lastHistoryLoadAtRef.current = Date.now();
    if (hiddenSnapshotCount > 0) {
      const node = scrollRef.current;
      if (node) scrollAnchorRef.current = { top: node.scrollTop, height: node.scrollHeight };
      suppressHistoryLoadRef.current = true;
      setVisibleTurnCount((count) => Math.min(count + visibleTurnStep(), snapshotTurns.length));
      return;
    }
    if (!historyHasMore || historyCursor === undefined) return;
    const node = scrollRef.current;
    if (node) scrollAnchorRef.current = { top: node.scrollTop, height: node.scrollHeight };
    suppressHistoryLoadRef.current = true;
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const seen = new Set([...snapshotTurns, ...olderTurns].map((turn) => turn.id));
      let cursor = historyCursor;
      let next: number | undefined = historyCursor;
      let more = true;
      const added: TurnView[] = [];
      // 时间戳游标可能把同一毫秒的多轮切在页边界；去重后最多再读两页补齐
      for (let page = 0; page < 3; page += 1) {
        const view = await api.conversationHistory(botId, CHAT_HISTORY_PAGE_SIZE, cursor);
        if (botIdRef.current !== botId) return;
        const batch = collectHistoryTurns(view.entries, botId, seen);
        added.push(...batch);
        more = view.hasMore;
        const last = view.entries[view.entries.length - 1];
        next = last ? last.startedAt + 1 : undefined;
        if (batch.length > 0 || !more || next === undefined) break;
        cursor = next;
      }
      if (botIdRef.current !== botId) return;
      if (added.length > 0) setOlderTurns((current) => [...added, ...current]);
      setHistoryHasMore(more);
      setHistoryCursor(next);
    } catch (caught) {
      if (botIdRef.current === botId) {
        setHistoryError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      historyLoadingRef.current = false;
      setHistoryLoading(false);
    }
  }


  const hasSnapshot = snapshot !== null;

  // 登录后 / 切换 Bot 后预热面板数据：打开时直接有内容，再后台刷新；手机端不做后台预热
  useEffect(() => {
    if (!meta || !hasSnapshot || bots.length === 0 || isMobileClient()) return;
    return prefetchData(botId);
  }, [meta, hasSnapshot, bots.length, botId]);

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
        ?.setAttribute("content", dark ? "#1c1c1e" : "#fbfbfd");
    };
    apply();
    // 桌面端：让窗口背景跟随应用内主题，而不是操作系统
    desktopBridge()?.setTheme?.(preference);
    if (preference !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [meta?.uiTheme]);

  // Simple 密度只保留对话：切回简洁模式时收起右侧重面板
  useEffect(() => {
    if (appearance.density !== "simple") return;
    setWorkspaceOpen(false);
    setArtifactWindowOpen(false);
    setBrowserOpen(false);
    void browserBridge?.close();
  }, [appearance.density, browserBridge]);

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

  const modelContext = useModelContext({
    botId,
    botIdRef,
    authRequired,
    settingsOpen: activePage === "settings",
    botSettingsId: activePage === "agentSettings" ? agentSettingsBotId : null,
    setError,
  });

  // 多个任务块的内容/工具状态变化都要触发跟随滚动，避免长任务停在上半屏。
  // SSE 每帧都会更新 activeTurns，App 随之重渲染；此签名只用于滚动副作用，
  // 用 useMemo 缓存，避免每次渲染都遍历所有 turn 与工具拼字符串。
  const streamSignature = useMemo(
    () =>
      activeTurns
        .map(
          (turn) =>
            turn.id +
            ":" +
            (turn.assistant?.content?.length ?? 0) +
            ":" +
            (turn.assistant?.thinking?.length ?? 0) +
            ":" +
            turn.tools.map((tool) => tool.state).join(","),
        )
        .join("|"),
    [activeTurns],
  );
  useEffect(() => {
    if (!pinned || !snapshot) return;
    const node = scrollRef.current;
    if (!node) return;
    followBottom(node, followSmoothRef.current ? 220 : 0);
    followSmoothRef.current = true;
  }, [pinned, streamSignature, snapshot?.turns.length, botId, snapshot?.epoch]);
  // 执行轨迹展开/折叠、Markdown 排版、图片加载等高度变化不一定会改变 streamSignature；
  // 观察内容区高度，贴底状态下始终平滑追到最新底部。
  useEffect(() => {
    if (!pinned) return;
    const content = contentRef.current;
    const node = scrollRef.current;
    if (!content || !node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      followBottom(node, followSmoothRef.current ? 220 : 0);
      followSmoothRef.current = true;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [pinned, botId, snapshot?.epoch]);
  // 软键盘弹起/收起、旋转屏幕会改变滚动区高度：贴底时重新贴到底部，避免最新消息被键盘/输入框挡住
  useEffect(() => {
    if (!pinned) return;
    const node = scrollRef.current;
    if (!node) return;
    let frame = 0;
    const align = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        followBottom(node, 0);
      });
    };
    const vv = window.visualViewport;
    window.addEventListener("resize", align);
    vv?.addEventListener("resize", align);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", align);
      vv?.removeEventListener("resize", align);
    };
  }, [pinned]);
  useEffect(
    () => () => {
      cancelFollowBottom(scrollRef.current);
    },
    [],
  );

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
    sidebar.closeDrawer();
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
    sidebar.closeDrawer();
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


  useEffect(() => {
    if (activePage !== "settings") return;
    const onKey = (event: KeyboardEvent): void => {
      // 模型编辑、MCP / Skills 详情会先处理 Escape；有模态浮层时不把整页设置一起关掉
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      setActivePage(null);
      navigate({ page: null, dialog: null, panel: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activePage]);

  // 「更多」菜单：点外部或 Escape 关闭，Escape 后焦点回到触发按钮
  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (moreMenuRef.current?.contains(event.target as Node)) return;
      setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  // 打开后把焦点交给第一项，键盘用户可直接用上下键选择
  useEffect(() => {
    if (!moreOpen) return;
    moreMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [moreOpen]);

  function scrollToBottom(): void {
    const node = scrollRef.current;
    if (node) {
      followSmoothRef.current = true;
      followBottom(node, 260);
    }
    setPinned(true);
  }

  /** 发送消息时即使之前翻在历史里，也立刻平滑追到最新消息（与 OpenCode 发送后自动贴底一致） */
  function forceFollowLatest(): void {
    followSmoothRef.current = true;
    setPinned(true);
    const run = (): void => {
      const node = scrollRef.current;
      if (node) followBottom(node, 260);
    };
    run();
    if (typeof window !== "undefined") window.requestAnimationFrame(run);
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

  useEffect(() => {
    const onVisibility = (): void => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // 回复已经显示在当前对话底部时就不该继续算未读；弹窗/其它页面或正在翻旧历史时保留未读
  const conversationVisible =
    pageVisible &&
    pinned &&
    !authRequired &&
    !historyOpen &&
    !searchOpen &&
    !helpOpen &&
    !botPanelOpen &&
    !creatingBot &&
    activePage === null &&
    !approval;

  useEffect(() => {
    if (!meta || bots.length === 0 || !conversationVisible || autoReadPendingRef.current) return;
    const current = bots.find((entry) => entry.id === botId);
    if (!current || current.unread <= 0) return;
    autoReadPendingRef.current = true;
    void api
      .markInboxRead({ botId })
      .catch(() => undefined)
      .finally(() => {
        autoReadPendingRef.current = false;
      });
  }, [bots, botId, conversationVisible, meta]);

  /** 本地 pending 任务块只在服务端 turn.start 前存在；按 clientTurnId 精准增删，避免误删其他任务块 */
  function addPendingTurn(pending: PendingSend): void {
    const next = pendingTurn(pending.clientTurnId, pending.input, pending.botId, pending.attachments);
    setActiveTurns((current) =>
      current.some((turn) => turn.clientTurnId === pending.clientTurnId)
        ? current.map((turn) => (turn.clientTurnId === pending.clientTurnId ? next : turn))
        : [...current, next],
    );
  }

  function removePendingTurn(clientTurnId: string): void {
    setActiveTurns((current) => current.filter((turn) => turn.clientTurnId !== clientTurnId));
  }

  async function postTurn(pending: PendingSend): Promise<void> {
    if (!botId || pending.botId !== botId) return;
    const targetBotId = pending.botId;
    // 发送/插话/重试都先贴底，新消息与后续流式回复才会自动“跟飞上去”
    forceFollowLatest();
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
            { steerTurnId: pending.steerTurnId, forceNew: pending.forceNew },
          );
      if (result.queued) {
        // 任务已入队：turn.start 事件会把本地 pending 块换成真实任务块。
        pendingRef.current = null;
        setSending(false);
        return;
      }
      if (result.steered) {
        // 插话不产生 turn.start，发送状态在这里收尾
        pendingRef.current = null;
        setSending(false);
        return;
      }
      if (result.failed) {
        // 远端超时/调用失败：后端已把消息和错误落盘为失败 turn，对话里直接显示，
        // 这里只清掉本地乐观块并刷新，不弹窗、不把输入框塞回原文（消息已在对话里）。
        pendingRef.current = null;
        removePendingTurn(pending.clientTurnId);
        setSending(false);
        void refreshSnapshot();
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
        removePendingTurn(pending.clientTurnId);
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
        removePendingTurn(pending.clientTurnId);
        setSending(false);
        composer.setInput(pending.input);
        composer.restoreAttachments(pending);
        setError(caught.message);
        return;
      }
      if (caught instanceof ApiError && caught.code === "TURN_BUSY") {
        pendingRef.current = null;
        removePendingTurn(pending.clientTurnId);
        setSending(false);
        composer.setInput(pending.input);
        composer.restoreAttachments(pending);
        setError("Bot 正在处理上一条消息");
        return;
      }
      if (caught instanceof ApiError && caught.code === "STEER_ATTACHMENTS_UNSUPPORTED") {
        setSending(false);
        composer.setInput(pending.input);
        composer.restoreAttachments(pending);
        setError(caught.message);
        return;
      }
      // 远端节点离线/调用失败等：清掉 pending 临时块并恢复输入，避免消息"消失"
      pendingRef.current = null;
      removePendingTurn(pending.clientTurnId);
      setSending(false);
      composer.setInput(pending.input);
      composer.restoreAttachments(pending);
      setError(caught instanceof Error ? caught.message : "发送失败，可点击重试（会复用同一个 clientTurnId）");
      void refreshSnapshot();
    }
  }

  async function retry(): Promise<void> {
    const pending = pendingRef.current;
    if (!pending || !botId || pending.botId !== botId) return;
    if (!pending.steerTurnId) addPendingTurn(pending);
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
    addPendingTurn(pending);
    composer.setInput("");
    setError(null);
    await postTurn(pending);
  }

  async function stop(turnId?: string): Promise<void> {
    if (!botId || activeTurns.length === 0 || stopping) return;
    setStopping(true);
    try {
      await api.cancel(botId, turnId ?? active?.id);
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

  // 这些页面都是整屏覆盖层，互斥：同一时刻只有一个可见。
  function closePages(): void {
    navSeqRef.current += 1;
    setActivePage(null);
    setGatewayPanel(null);
    navigate({ page: null, dialog: null, panel: null });
  }

  const allArtifacts = useMemo(
    () => collectArtifacts(snapshot, activeTurns, olderTurns),
    [snapshot, activeTurns, olderTurns],
  );

  // 拉取工作区概要（真实名称），给空状态与面板头部展示
  useEffect(() => {
    let alive = true;
    void api
      .workspaceInfo(botId)
      .then((value) => {
        if (alive) setWorkspaceInfo(value);
      })
      .catch(() => {
        if (alive) setWorkspaceInfo(null);
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  function openArtifact(file: ArtifactRef): void {
    const key = artifactKey(file);
    setArtifactTabs((current) =>
      current.some((entry) => artifactKey(entry) === key) ? current : [...current, file],
    );
    setActiveArtifactKey(key);
    setArtifactListView(false);
    // 右侧只有一个 slot：开产物前先收起工作区与浏览器，避免两块面板并排挤压对话。
    closeWorkspacePanel();
    closeBrowserPanel();
    setArtifactWindowOpen(true);
  }

  function openAllArtifacts(): void {
    setArtifactListView(true);
    closeWorkspacePanel();
    closeBrowserPanel();
    setArtifactWindowOpen(true);
  }

  async function deleteArtifact(file: ArtifactRef): Promise<void> {
    const key = artifactKey(file);
    const pathKey = (value: string): string =>
      value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const matches = (entry: { path?: string; url?: string }, owner: string): boolean =>
      pathKey(entry.path ?? "") === pathKey(file.path) &&
      botIdFromArtifactUrl({ url: entry.url ?? "" }, owner) === file.botId;
    try {
      await api.deleteWorkspaceArtifact(botId, file.botId, file.path);
      setArtifactTabs((current) => current.filter((entry) => artifactKey(entry) !== key));
      setActiveArtifactKey((current) => (current === key ? null : current));
      setOlderTurns((current) =>
        current.map((turn) => ({
          ...turn,
          files: turn.files?.filter((entry) => !matches(entry, turn.botId)),
        })),
      );
      setActiveTurns((current) =>
        current.map((turn) => ({
          ...turn,
          files: turn.files?.filter((entry) => !matches(entry, turn.botId)),
        })),
      );
      await refreshSnapshot();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  function newWorkspaceTabId(prefix: string): string {
    workspaceTabSeq.current += 1;
    return prefix + "-" + workspaceTabSeq.current;
  }

  /** 从「新建」标签里选择面板：就地把当前 new 标签转成目标面板。 */
  function addWorkspaceTab(kind: TabKind, title: string): void {
    const active = workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId);
    if (active?.kind === "new") {
      setWorkspaceTabs((current) =>
        current.map((tab) => (tab.id === active.id ? { ...tab, kind, title } : tab)),
      );
      return;
    }
    const id = newWorkspaceTabId(kind);
    setWorkspaceTabs((current) => [...current, { id, kind, title }]);
    setActiveWorkspaceTabId(id);
  }

  function openWorkspaceFile(file: ArtifactRef): void {
    const path = file.path;
    const existing = workspaceTabs.find((tab) => tab.kind === "file" && tab.path === path);
    if (existing) {
      setActiveWorkspaceTabId(existing.id);
      return;
    }
    const title = file.name || path.split("/").at(-1) || path;
    const active = workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId);
    if (active?.kind === "new") {
      setWorkspaceTabs((current) =>
        current.map((tab) =>
          tab.id === active.id ? { ...tab, kind: "file" as const, title, path } : tab,
        ),
      );
      return;
    }
    const id = newWorkspaceTabId("file");
    setWorkspaceTabs((current) => [...current, { id, kind: "file", title, path }]);
    setActiveWorkspaceTabId(id);
  }

  function newWorkspaceTab(): void {
    const id = newWorkspaceTabId("new");
    setWorkspaceTabs((current) => [...current, { id, kind: "new", title: "新建" }]);
    setActiveWorkspaceTabId(id);
  }

  function closeWorkspaceTab(id: string): void {
    const next = workspaceTabs.filter((tab) => tab.id !== id);
    setWorkspaceTabs(next);
    if (id === activeWorkspaceTabId) setActiveWorkspaceTabId(next[0]?.id ?? null);
  }

  /** 顶栏工作区面板开关：与产物、原生浏览器面板互斥，避免右侧叠两层。 */
  function toggleWorkspacePanel(): void {
    if (workspaceOpen) {
      closeWorkspacePanel();
      return;
    }
    setWorkspaceMode(true);
    setArtifactWindowOpen(false);
    closeBrowserPanel();
    responsiveCollapsedRef.current = null;
    setWorkspaceOpen(true);
  }

  /**
   * 先确保目标面板的 chunk 就绪，再切换视图。
   * 这样切换瞬间当前界面（对话或设置弹窗）一直在，不会露出整页白色占位。
   */
  async function openPage(page: PageKey, arg?: string, tab?: string): Promise<void> {
    if (!gatewayEnabled && isGatewayOnlyPage(page)) page = "remoteHosts";
    const seq = ++navSeqRef.current;
    sidebar.closeDrawer();
    setGatewayPanel(null);
    await preloadPage(page).catch(() => undefined);
    if (seq !== navSeqRef.current) return;
    setVisitedPages((current) => (current.has(page) ? current : new Set(current).add(page)));
    setCheckpointOpen(false);
    setActivePage(page);
    if (page === "settings") {
      setSettingsSection(
        arg && SETTINGS_SECTION_KEYS.has(arg as SettingsSection)
          ? (arg as SettingsSection)
          : "general",
      );
    } else if (page === "agentSettings") {
      setAgentSettingsBotId(arg ?? null);
      setBotSettingsTab(
        tab && BOT_SETTINGS_TAB_KEYS.has(tab as BotSettingsTab)
          ? (tab as BotSettingsTab)
          : "general",
      );
    }
    // 写入 hash：[page] 深链；前进/后退由 route effect 反向同步 state。
    navigate({ page, dialog: null, panel: null, dialogArg: arg, dialogTab: tab });
    setMoreOpen(false);
  }

  const destination = destinationOfPage(activePage);
  const redesignShell = appearance.shell === "redesign";
  // 新壳所有页面共用同一列 Bot 侧栏；只有侧栏收起后才显示 52px 图标导航轨。
  const botSidebarCollapsed = redesignShell && sidebar.rail;
  const showStandaloneRail = botSidebarCollapsed;
  const reservedSidebarWidth = redesignShell
    ? sidebar.rail
      ? 52
      : sidebar.sidebarWidth
    : sidebar.rail
      ? 60
      : sidebar.sidebarWidth;
  const panelReservedWidth = redesignShell
    ? sidebar.rail
      ? 0
      : sidebar.sidebarWidth
    : sidebar.rail
      ? 60
      : sidebar.sidebarWidth;

  /** 常驻页面的回调保持稳定，避免父级无关状态变化把整页重新渲染 */
  const closeActivePage = useCallback(() => {
    setActivePage(null);
    navigate({ page: null, dialog: null, panel: null });
  }, []);
  const openWorkflowsFromPage = useCallback(() => {
    void openPage("workflows");
  }, []);
  const openScheduledFromPage = useCallback(() => {
    void openPage("scheduled");
  }, []);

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
    if (hit.kind === "memory") {
      void openPage("memory", "timeline").then(() => {
        if (!hit.id) return;
        navigate({ page: "memory", dialog: null, panel: null, dialogArg: "timeline", focus: hit.id });
      });
    }
    else if (hit.kind === "knowledge") void openPage("knowledge");
    else if (hit.kind === "scheduled") void openPage("scheduled");
    else if (hit.kind === "workflow") void openPage("workflows");
  }

  async function openSettings(section: SettingsSection = "general"): Promise<void> {
    await openPage("settings", section);
  }

  async function openBotSettings(
    botSettingsBotId: string,
    tab: BotSettingsTab = "general",
  ): Promise<void> {
    await openPage("agentSettings", botSettingsBotId, tab);
  }

  function openAgentOverview(targetBotId: string): void {
    void openPage("agent", targetBotId);
  }

  function openBotChat(targetBotId: string): void {
    if (targetBotId !== botId) switchBot(targetBotId);
    else {
      closeActivePage();
      sidebar.closeDrawer();
    }
  }

  function openHistoryForBot(targetBotId: string): void {
    if (targetBotId !== botId) switchBot(targetBotId);
    closeActivePage();
    openHistory();
  }

  function openWorkspaceForBot(targetBotId: string): void {
    if (targetBotId !== botId) switchBot(targetBotId);
    setWorkspaceMode(true);
    setArtifactWindowOpen(false);
    closeBrowserPanel();
    responsiveCollapsedRef.current = null;
    setWorkspaceOpen(true);
    closeActivePage();
    sidebar.closeDrawer();
  }

  function navigateDestination(next: NavDestination): void {
    sidebar.closeDrawer();
    if (next === "chats") {
      closeActivePage();
      return;
    }
    if (next === "settings") {
      void openSettings("general");
      return;
    }
    if (next === "connections" && !gatewayEnabled) {
      void openPage("remoteHosts");
      return;
    }
    void openPage(next);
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

  function toggleRoomSidebar(): void {
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
      if (sidebar.drawerOpen) sidebar.closeDrawer();
      else sidebar.openDrawer();
      return;
    }
    sidebar.setCollapsed(!sidebar.collapsed);
  }

  function switchBot(nextBotId: string): void {
    closePages();
    setActiveRoomId(null);
    setActiveSharedRoomId(null);
    if (nextBotId === botId) {
      sidebar.closeDrawer();
      return;
    }
    markCompletionSeen(bots.find((entry) => entry.id === botId));
    setBotPanelOpen(false);
    setPanelBotId(null);
    setArtifactWindowOpen(false);
    setArtifactTabs([]);
    setActiveArtifactKey(null);
    setArtifactListView(false);
    composer.discardDraft();
    modelContext.dismiss();
    pendingRef.current = null;
    setSending(false);
    setStopping(false);
    setError(null);
    setPanelSnapshot(null);
    setPanelActive(null);
    // 同步清掉旧 Bot 的历史分页，首帧不会混入上一个 Bot 更早的 Turn
    resetChatHistory();
    setPinned(true);
    setCheckpointOpen(false);
    // 换 Bot 即换对话：快照/序列/滚动状态全部重置（SSE effect 会自动重连）
    setActiveBotId(nextBotId);
    sidebar.closeDrawer();
    // 打开某 Bot 的对话即视为读完它的收件箱条目：清未读并刷新侧栏徽标。
    // 异步执行、不阻塞切换；host 也会广播 inbox.changed 触发对账刷新。
    void api.markInboxRead({ botId: nextBotId }).catch(() => undefined);
  }

  // 语音通话配置（只含 ready/hasApiKey 视图），用于决定点通话按钮是直接呼叫还是去配置
  useEffect(() => {
    if (!meta || authRequired) return;
    let alive = true;
    void api
      .settings()
      .then((settings) => {
        if (alive) setVoiceSettings(settings.voice ?? null);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [meta, authRequired]);

  function isVoiceReady(view: VoiceSettingsView): boolean {
    return view.engine === "realtime"
      ? view.realtime.ready
      : view.stt.ready && view.tts.ready;
  }

  const voiceCallReady = voiceSettings ? isVoiceReady(voiceSettings) : undefined;

  async function openVoiceCall(): Promise<void> {
    let view = voiceSettings;
    if (!view) {
      try {
        view = (await api.settings()).voice ?? null;
        setVoiceSettings(view);
      } catch {
        // 读取失败时仍尝试呼叫，由 Host 返回明确错误
      }
    }
    if (view && !isVoiceReady(view)) {
      setNotice("语音通话尚未配置：请在 设置 → 语音通话 中填写语音服务配置并保存。");
      void openSettings("voice");
      return;
    }
    setVoiceCallOpen(true);
  }

  /** 设置保存后刷新 Bot 列表与 meta 中的默认模型 */
  const refreshAfterSettings = useCallback(async () => {
    composer.reloadVoice();
    try {
      const [nextMeta, nextBots, nextSettings] = await Promise.all([
        api.meta(),
        api.bots(),
        api.settings().catch(() => null),
      ]);
      setMeta(nextMeta);
      applyBots(nextBots);
      if (nextSettings) setVoiceSettings(nextSettings.voice ?? null);
    } catch {
      // 设置弹窗内已展示错误；这里静默刷新
    }
  }, [composer.reloadVoice]);

  async function logout(): Promise<void> {
    await api.logout().catch(() => undefined);
    clearViewCache();
    clearConversationCache();
    clearConversationSync();
    // 退出后整页回到入口 `/`：Gateway 用户入口会显示与“新开页面”一致的入口登录页
    // （而不是 App 内嵌的登录界面）；本地直连模式则直接重新加载应用。
    window.location.replace("/");
  }

  openSettingsRef.current = () => {
    void openSettings();
  };
  openBotSettingsRef.current = (id) => {
    void openBotSettings(id);
  };
  switchBotRef.current = switchBot;

  // TurnBlock 已 memo：编辑/重发回调保持稳定引用，历史轮次才能真正跳过重渲染；
  // 实际执行始终取最新的 replay 实现，避免闭包停留在旧的 botId / sending 状态。
  const replayRef = useRef(replay);
  replayRef.current = replay;
  const editTurn = useCallback((target: TurnView, nextInput: string) => {
    void replayRef.current(target, nextInput);
  }, []);
  const regenerateTurn = useCallback((target: TurnView) => {
    void replayRef.current(target);
  }, []);

  if (authRequired) {
    return (
      <Suspense fallback={null}>
        <AuthRequired
          onRetry={() => {
            setAuthRequired(false);
            void loadInitial();
            // 统一账号后 Host 登录即 Gateway 登录：刷新好友/私聊状态，避免重复登录
            void social.refresh();
          }}
        />
      </Suspense>
    );
  }

  if (!meta) {
    return <BootScreen />;
  }

  // 多用户隔离后新账号可能没有任何 bot：显示引导空状态，而不是永远卡在“正在连接”。
  if (bots.length === 0) {
    return (
      <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 py-10 text-zinc-800">
        <div className="sheet w-full max-w-md p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.05] text-base font-semibold text-zinc-800">hl</div>
          <h1 className="mt-4 text-lg font-semibold tracking-tight text-zinc-900">还没有 Bot</h1>
          <p className="mt-2 text-[13px] leading-6 text-zinc-500">
            当前账号名下还没有 Bot。创建一个 Bot 后即可开始对话。
          </p>
          <button
            type="button"
            onClick={() => setCreatingBot(true)}
            className="mt-5 h-10 w-full rounded-xl bg-zinc-900 text-[13px] font-medium text-white transition hover:bg-zinc-700"
          >
            新建 Bot
          </button>
          <button
            type="button"
            onClick={() => void loadInitial()}
            className="mt-2 h-9 w-full rounded-xl border border-black/10 text-[12px] text-zinc-600 transition hover:bg-black/[0.04]"
          >
            刷新
          </button>
          {creatingBot ? (
            <Suspense fallback={null}><CreateBotDialog
              groups={[]}
              onClose={() => setCreatingBot(false)}
              onCreated={(created) => {
                setCreatingBot(false);
                setActiveBotId(created.id);
                void api.bots().then(applyBots);
              }}
            />
            </Suspense>
          ) : null}
        </div>
      </div>
    );
  }

  const bot = bots.find((entry) => entry.id === botId) ?? bots[0];
  const avatarOf = (id?: string): BotAvatarStyle | undefined =>
    id ? bots.find((entry) => entry.id === id)?.avatar : undefined;
  const botPhase = displayPhaseOf(bot);
  const botGroupOptions = [
    ...new Set(
      bots
        .map((entry) => entry.group?.trim())
        .filter((group): group is string => Boolean(group)),
    ),
  ].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const visibleSnapshotTurns = snapshotTurns.slice(-visibleTurnCount);
  /** 尚无当前 Bot 快照（首次进入/无缓存切换）：显示骨架，不要闪一下空状态欢迎页 */
  const loadingConversation = snapshot === null;
  const emptyChat =
    !loadingConversation &&
    snapshotTurns.length === 0 &&
    olderTurns.length === 0 &&
    activeTurns.length === 0;
  // 压缩提示只属于“刚发生压缩的那一轮”：lastCompaction 会一直留在会话记录里，
  // 若不按轮次边界过滤，它会始终沉在最新回复下方，看起来像每答一次就压一次。
  const pendingActiveTurns = activeTurns.filter(
    (turn) => !snapshotTurns.some((entry) => entry.id === turn.id),
  );
  const previousTurn =
    pendingActiveTurns.length > 0
      ? visibleSnapshotTurns.at(-1)
      : visibleSnapshotTurns.at(-2);
  const compactionBoundary = previousTurn?.endedAt ?? previousTurn?.startedAt ?? 0;
  const compactionAt =
    snapshot?.contextUsage?.lastCompaction?.at ??
    snapshot?.contextUsage?.lastCompactionError?.at;
  const showCompactionNotice =
    compactionAt !== undefined && compactionAt >= compactionBoundary;
  const pendingForBot = todayNeedsByBot?.[botId] ?? 0;
  const composerBlock = (
    <>
      {pendingForBot > 0 ? (
        <div className="mx-auto mb-2 flex w-full max-w-3xl justify-center px-3">
          <button
            type="button"
            onClick={() => void openPage("today")}
            className="inline-flex items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] px-3 py-1.5 text-[12px] font-medium text-[var(--text-1)] transition hover:border-[var(--accent)]"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
            {bot.name} 有 {pendingForBot} 件事等你决定 · 去处理
          </button>
        </div>
      ) : null}
      <Composer
        composer={composer}
        bot={bot}
        bots={bots}
        botId={botId}
        active={active}
        sending={sending}
        stopping={stopping}
        stop={stop}
        meta={meta}
        contextUsage={snapshot?.contextUsage}
        panels={modelContext}
        openSettings={() => void openSettings()}
        onVoiceCall={() => void openVoiceCall()}
        voiceCallReady={voiceCallReady}
        workspaceMode={workspaceMode}
      />
    </>
  );

  function renderTurn(turn: TurnView, readOnly = false) {
    const editable = !readOnly && turn.status === "done" && !turn.internal && !turn.forwardedTo && !turn.displayInput;
    // 失败/中断/中止的 Turn 若服务端标记为可重试，也提供重试入口（阶段 4）
    const retryable =
      !readOnly && turn.retryable === true &&
      (turn.status === "failed" || turn.status === "interrupted" || turn.status === "aborted") &&
      !turn.internal && !turn.forwardedTo && !turn.displayInput;
    return (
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
            ? (bots.find((entry) => entry.id === turn.forwardedTo)?.name ?? turn.forwardedTo)
            : undefined
        }
        forwardedFromName={
          turn.forwardedBy
            ? (bots.find((entry) => entry.id === turn.forwardedBy)?.name ?? turn.forwardedBy)
            : undefined
        }
        onOpenDelegation={openPanel}
        onOpenMatter={() => void openPage("today")}
        onOpenArtifact={openArtifact}
        onOpenAllArtifacts={openAllArtifacts}
        allArtifactCount={allArtifacts.length}
        onSpeak={composer.voice.output ? composer.speak : undefined}
        onEdit={editable ? editTurn : undefined}
        onRegenerate={editable || retryable ? regenerateTurn : undefined}
      />
    );
  }

  const destinationIcon: Record<NavDestination, React.ReactNode> = {
    chats: <MessageSquareIcon size={13} />,
    today: <InboxIcon size={13} />,
    agents: <BotIcon size={13} />,
    connections: <LinkIcon size={13} />,
    capabilities: <LayersIcon size={13} />,
    library: <BookIcon size={13} />,
    routines: <RepeatIcon size={13} />,
    settings: <SettingsIcon size={13} />,
  };
  const commandActions: CommandAction[] = [
    ...NAV_DESTINATIONS.map((entry) => ({
      id: `nav:${entry.id}`,
      label: `前往${entry.label}`,
      description: entry.description,
      group: "导航",
      icon: destinationIcon[entry.id],
      keywords: `go navigate ${entry.id}`,
      onSelect: () => navigateDestination(entry.id),
    })),
    {
      id: "agent:overview",
      label: `查看 ${bot.name} 概览`,
      description: "状态、工作目录与最近对话",
      group: "当前 Bot",
      icon: <BotIcon size={13} />,
      onSelect: () => openAgentOverview(botId),
    },
    {
      id: "agent:settings",
      label: `打开 ${bot.name} 配置`,
      description: "模型、工具、技能、人格与自学习",
      group: "当前 Bot",
      icon: <SettingsIcon size={13} />,
      onSelect: () => void openBotSettings(botId),
    },
    {
      id: "workspace:open",
      label: "打开右侧工作区",
      description: "文件、终端、浏览器与远程桌面",
      group: "当前 Bot",
      icon: <PanelRightIcon size={13} />,
      onSelect: toggleWorkspacePanel,
    },
    ...bots.map((entry) => ({
      id: `bot:${entry.id}`,
      label: `切换到 ${entry.name}`,
      description: `${entry.primary || entry.id === "main" ? "主 Bot" : entry.group?.trim() || "未分组"} · ${statusLabel(displayPhaseOf(entry))}`,
      group: "切换 Bot",
      icon: <BotIcon size={13} />,
      keywords: `${entry.id} ${entry.group ?? ""}`,
      onSelect: () => openBotChat(entry.id),
    })),
    {
      id: "settings:appearance",
      label: "设置外观与界面密度",
      description: "Hermes / 经典界面、Simple / Advanced、强调色",
      group: "设置",
      icon: <SlidersIcon size={13} />,
      onSelect: () => void openSettings("appearance"),
    },
    {
      id: "settings:models",
      label: "设置模型与供应商",
      description: "模型池、API Key 与默认模型",
      group: "设置",
      icon: <SettingsIcon size={13} />,
      onSelect: () => void openSettings("models"),
    },
    ...(gatewayEnabled
      ? [
          {
            id: "connection:gateway",
            label: "打开 Gateway 账号",
            description: "地址、证书与 Host 绑定；尚未连接 Gateway 也可本地使用",
            group: "连接",
            icon: <LinkIcon size={13} />,
            onSelect: () => void openPage("gateway"),
          },
        ]
      : []),
    {
      id: "agents:new",
      label: "新建 Bot",
      description: "选择头像、名称与分组，创建新的 Agent",
      group: "动作",
      icon: <SparkleIcon size={13} />,
      onSelect: () => setCreatingBot(true),
    },
  ];
  const agentSettingsTargetId = agentSettingsBotId ?? botId;
  const overviewTargetId =
    activePage === "agent" && routeArg && bots.some((entry) => entry.id === routeArg)
      ? routeArg
      : botId;
  const overviewTarget = bots.find((entry) => entry.id === overviewTargetId) ?? bot;
  const todayNeedsYou = todayNeedsTotal;
  const activePageLabel =
    activePage === "settings" ? SETTINGS_SECTION_LABELS[settingsSection] : pageLabel(activePage);

  return (
    <div
      className="app-shell relative flex h-[100dvh] w-full overflow-hidden text-zinc-900"
      data-shell={appearance.shell}
      data-density={appearance.density}
    >
      {showStandaloneRail ? (
        <NavRail destination={destination} onNavigate={navigateDestination} badges={{ today: todayNeedsYou }} />
      ) : null}
      <Sidebar
        mode={redesignShell ? "workspace" : "classic"}
        destination={destination}
        onNavigate={navigateDestination}
        todayCount={todayNeedsYou}
        sidebar={sidebar}
        bots={botsWithTodayNeeds}
        botId={botId}
        rooms={rooms}
        activeRoomId={activePage === null && !checkpointOpen && !activeSharedRoomId ? activeRoomId : null}
        onOpenRoom={(roomId) => {
          setGatewayPanel(null);
          closePages();
          setActiveSharedRoomId(null);
          setActiveRoomId(roomId);
        }}
        onCreateRoom={() => {
          setGatewayPanel(null);
          setActiveSharedRoomId(null);
          setCreatingRoom(true);
        }}
        sharedRooms={sharedRooms}
        activeSharedRoomId={activePage === null && !checkpointOpen ? activeSharedRoomId : null}
        sharedInviteCount={sharedInviteCount}
        onOpenSharedRoom={(roomId) => {
          setGatewayPanel(null);
          closePages();
          setActiveRoomId(null);
          setActiveSharedRoomId(roomId);
        }}
        onCreateSharedRoom={() => {
          setGatewayPanel(null);
          closePages();
          setCreatingSharedRoom(true);
        }}
        onOpenSharedInviteCenter={() => {
          sidebar.closeDrawer();
          setSharedInviteCenterOpen(true);
        }}
        connection={connection}
        onSwitchBot={onSwitchBot}
        onOpenBotSettings={onOpenBotSettings}
        onPrefetchBot={onPrefetchBot}
        onOpenSettings={onOpenSettings}
        onCreateBot={() => {
          setGatewayPanel(null);
          setCreatingBot(true);
        }}
        warmSettings={warmDialog("settings")}
        social={social}
        gatewayEnabled={gatewayEnabled}
        onOpenGatewayFriends={() => {
          sidebar.closeDrawer();
          if (redesignShell) {
            void openPage("connections");
          } else {
            closePages();
            setGatewayPanel({ kind: "friends" });
          }
        }}
        onOpenGatewayDm={(friend: FriendContactView) => {
          sidebar.closeDrawer();
          // 新壳也在当前对话上直接打开私聊浮层，不再跳到「连接」整页
          closePages();
          setGatewayPanel({ kind: "dm", friend });
        }}
      />

      <main className="relative flex min-w-0 flex-1 flex-col">
        {gatewayEnabled ? <PwaInstallBanner /> : null}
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
        {!error && notice ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-[90] flex justify-center px-3 sm:px-6">
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-auto flex w-full max-w-2xl items-center gap-3 rounded-xl border border-emerald-500/25 bg-emerald-50/95 px-3 py-2 text-[12px] text-emerald-800 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.28)] backdrop-blur"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              <span className="min-w-0 flex-1 break-words">{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="shrink-0 rounded-md border border-emerald-300/30 px-2 py-1 text-[12px] hover:bg-emerald-500/10"
              >
                关闭
              </button>
            </div>
          </div>
        ) : null}
        {redesignShell ? (
          <ShellTitlebar
            destination={destination}
            pageLabel={activePageLabel}
            bot={bot}
            density={appearance.density}
            showSidebarMenu
            onOpenSidebar={() => sidebar.openDrawer()}
            sidebarCollapsed={redesignShell && sidebar.rail}
            onExpandSidebar={() => sidebar.setCollapsed(false)}
            voiceCallReady={voiceCallReady}
            onVoiceCall={() => void openVoiceCall()}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenHistory={(turnId) => openHistory(turnId)}
            botPanelOpen={botPanelOpen}
            onToggleBotPanel={toggleBotPanel}
            onOpenCheckpoints={() => {
              closePages();
              setCheckpointOpen(true);
            }}
            onOpenAgentOverview={() => openAgentOverview(botId)}
            onOpenDocuments={() => void openPage("documents")}
            onOpenWebJobs={() => void openPage("webjobs")}
            onOpenSafety={() => void openSettings("safety")}
            workspaceOpen={workspaceOpen}
            onToggleWorkspace={toggleWorkspacePanel}
          />
        ) : null}
        {redesignShell && activePage !== null ? (
          <SectionNav
            destination={destination}
            activePage={activePage}
            gatewayEnabled={gatewayEnabled}
            onOpenPage={(page) => void openPage(page)}
            onOpenWorkspace={() => openWorkspaceForBot(botId)}
          />
        ) : null}
        <div className={redesignShell ? "flex min-h-0 min-w-0 flex-1" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        <div className={activePage !== null || checkpointOpen ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        {redesignShell ? null : (
        <header className="titlebar desktop-drag flex shrink-0 items-center gap-2 px-3 sm:px-5">
          <button
            type="button"
            onClick={() => sidebar.openDrawer()}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-600 hover:bg-black/[0.05] hover:text-zinc-900 max-sm:h-10 max-sm:w-10 md:hidden"
            aria-label="打开侧栏"
          >
            <MenuIcon size={17} />
          </button>

          <div className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <BotAvatar
              name={bot.name}
              seed={bot.id}
              avatar={bot.avatar}
              phase={botPhase}
              size={26}
              animated
            />
          </div>

          <div className="flex min-w-0 shrink items-center gap-2">
            <h1 className="truncate text-[13.5px] font-semibold tracking-tight text-zinc-900">
              {bot.name}
            </h1>
            <span
              role="img"
              className={"status-dot shrink-0 " + statusDotClass(botPhase)}
              title={statusLabel(botPhase)}
              aria-label={statusLabel(botPhase)}
            />
          </div>

          <div
            className={
              "ml-auto flex min-w-0 items-center gap-0.5 sm:gap-1 " +
              // 菜单展开时必须放开窄屏的横向滚动容器，否则绝对定位弹层会被裁掉。
              (moreOpen ? "overflow-visible" : "overflow-x-auto sm:overflow-visible")
            }
          >
            <button
              type="button"
              onClick={() => void openVoiceCall()}
              data-testid="open-voice-call"
              aria-label="语音通话"
              title={
                voiceCallReady === false
                  ? "语音通话（未配置，点击前往设置）"
                  : "语音通话"
              }
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 max-sm:h-9 max-sm:w-9"
            >
              <MicIcon size={15} />
            </button>
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="全局搜索"
              title="全局搜索（Ctrl / ⌘ K）"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 max-sm:h-9 max-sm:w-9"
            >
              <SearchIcon size={15} />
            </button>
            <button
              type="button"
              onClick={() => openHistory()}
              aria-label="历史对话"
              title="历史对话"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 max-sm:hidden"
            >
              <ClockIcon size={15} />
            </button>
            <span className="mx-1 h-5 w-px shrink-0 bg-black/[0.08]" aria-hidden="true" />
            <button
              type="button"
              onClick={toggleBotPanel}
              aria-label="Bot 面板"
              aria-pressed={botPanelOpen}
              title="Bot 面板"
              className={
                "flex h-7 w-7 items-center justify-center rounded-lg transition max-sm:hidden " +
                (botPanelOpen
                  ? "bg-black/[0.07] text-zinc-900"
                  : "text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900")
              }
            >
              <ListChecksIcon size={15} />
            </button>
            <div className="relative" ref={moreMenuRef}>
              <button
                ref={moreButtonRef}
                type="button"
                onClick={() => setMoreOpen((value) => !value)}
                aria-label="更多"
                title="更多"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-controls={moreOpen ? "app-more-menu" : undefined}
                className={
                  "flex h-7 w-7 items-center justify-center rounded-lg transition max-sm:h-9 max-sm:w-9 " +
                  (moreOpen
                    ? "bg-black/[0.07] text-zinc-900"
                    : "text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800")
                }
              >
                <MoreIcon size={16} />
              </button>
              {moreOpen ? (
                <div
                  id="app-more-menu"
                  role="menu"
                  aria-label="更多入口"
                  className="menu-popover absolute right-0 top-full z-50 mt-1 w-44 overflow-hidden py-1"
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                    const items = Array.from(
                      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
                    );
                    if (items.length === 0) return;
                    event.preventDefault();
                    const index = items.indexOf(document.activeElement as HTMLButtonElement);
                    const next =
                      event.key === "ArrowDown"
                        ? (index + 1 + items.length) % items.length
                        : (index - 1 + items.length) % items.length;
                    items[next]?.focus();
                  }}
                >
                  {/* 窄屏顶栏收起的历史与 Bot 入口，避免按钮溢出被裁切 */}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      void openHistory();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05] sm:hidden"
                  >
                    <ClockIcon size={14} className="text-zinc-400" />
                    历史对话
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      toggleBotPanel();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05] sm:hidden"
                  >
                    <ListChecksIcon size={14} className="text-zinc-400" />
                    Bot 面板
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="open-checkpoints"
                    onClick={() => {
                      setMoreOpen(false);
                      closePages();
                      setCheckpointOpen(true);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <ClockIcon size={14} className="text-zinc-400" />
                    检查点
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openPage("documents")}
                    {...warmPage("documents")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <FileTextIcon size={14} className="text-zinc-400" />
                    文档
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openPage("webjobs")}
                    {...warmPage("webjobs")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <RepeatIcon size={14} className="text-zinc-400" />
                    网页任务
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openSettings("safety")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <LockIcon size={14} className="text-zinc-400" />
                    助手安全
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openPage("memory")}
                    {...warmPage("memory")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <SparkleIcon size={14} className="text-zinc-400" />
                    长期记忆
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openPage("knowledge")}
                    {...warmPage("knowledge")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <FileTextIcon size={14} className="text-zinc-400" />
                    知识库
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="open-scheduled-tasks"
                    onClick={() => void openPage("scheduled")}
                    {...warmPage("scheduled")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <ClockIcon size={14} className="text-zinc-400" />
                    定时任务
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="open-plugins"
                    onClick={() => void openPage("plugins")}
                    {...warmPage("plugins")}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <SparkleIcon size={14} className="text-zinc-400" />
                    插件
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      window.location.reload();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
                  >
                    <RepeatIcon size={14} className="text-zinc-400" />
                    重新加载页面
                  </button>
                </div>
              ) : null}
            </div>
            {workspaceOpen ? null : (
              <button
                type="button"
                data-testid="toggle-workspace-panel"
                onClick={toggleWorkspacePanel}
                onPointerEnter={() => void preloadPanel("workspace")}
                onFocus={() => void preloadPanel("workspace")}
                aria-label="打开工作区面板"
                title="打开工作区面板"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 max-sm:h-9 max-sm:w-9"
              >
                <PanelRightIcon size={15} />
              </button>
            )}
          </div>
          {workspaceOpen ? null : (
            <>
              <span className="mx-1 h-5 w-px shrink-0 bg-black/[0.08]" aria-hidden="true" />
              <WindowControls />
            </>
          )}
        </header>
        )}

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              // 平滑贴底动画会经过非底部位置，不能把它误判成用户上滚而中断跟随
              if (isFollowBottomActive(el)) return;
              setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
              if (el.scrollTop <= 120 && canLoadEarlier) void loadOlder();
            }}
            onWheel={() => cancelFollowBottom(scrollRef.current)}
            onTouchStart={() => cancelFollowBottom(scrollRef.current)}
            onPointerDown={(event) => {
              if (event.target === event.currentTarget) cancelFollowBottom(scrollRef.current);
            }}
            className="chat-scroll h-full overflow-x-hidden overflow-y-auto"
          >
            <div
              ref={contentRef}
              className="mx-auto flex min-h-full w-full min-w-0 max-w-[1040px] flex-col gap-6 px-4 pb-8 pt-6 xl:max-w-[1200px] 2xl:max-w-[1400px] sm:gap-7 sm:px-6 sm:pb-10 sm:pt-10 lg:px-8"
            >
              {loadingConversation ? (
                <ConversationSkeleton />
              ) : emptyChat ? (
                <EmptyState
                  bot={bot}
                  workspaceName={
                    workspaceMode && workspaceInfo?.available ? workspaceInfo.root : bot.name
                  }
                  onPrompt={(text) => composer.setInput(text)}
                >
                  {composerBlock}
                </EmptyState>
              ) : null}
              {canLoadEarlier ? (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    data-testid="load-earlier-turns"
                    onClick={() => void loadOlder()}
                    disabled={historyLoading}
                    className="rounded-full border border-black/[0.08] bg-white/70 px-3 py-1 text-[11.5px] text-zinc-500 transition hover:border-black/20 hover:text-zinc-800 disabled:opacity-60"
                  >
                    {historyLoading ? "正在加载更早的对话…" : "加载更早的对话"}
                  </button>
                </div>
              ) : null}
              {historyError ? (
                <p className="text-center text-[11.5px] text-rose-600">
                  {historyError}
                  <button
                    type="button"
                    onClick={() => void loadOlder()}
                    className="ml-2 underline"
                  >
                    重试
                  </button>
                </p>
              ) : null}
              {!canLoadEarlier && historyCursor !== undefined && olderTurns.length > 0 ? (
                <p className="text-center text-[12px] text-zinc-400">已经到最早的对话了</p>
              ) : null}
              {olderTurns.map((turn) => renderTurn(turn, true))}
              {visibleSnapshotTurns.map((turn) => renderTurn(turn))}
              {showCompactionNotice ? (
                <CompactionNotice usage={snapshot?.contextUsage} />
              ) : null}
              {activeTurns
                .filter((turn) => !snapshotTurns.some((entry) => entry.id === turn.id))
                .map((turn) => (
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
                    active
                    onStop={() => void stop(turn.id)}
                  />
                ))}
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

        {emptyChat || loadingConversation ? null : (
          <div className="composer-dock shrink-0 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2 sm:px-6">
            <div className="mx-auto w-full max-w-[1040px] xl:max-w-[1200px] 2xl:max-w-[1400px]">{composerBlock}</div>
          </div>
        )}
        </div>
        <Suspense fallback={<PageLoading />}>
        {checkpointOpen ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <CheckpointPage
              botId={botId}
              onClose={() => setCheckpointOpen(false)}
              onRestored={() => {
                setCheckpointOpen(false);
                void refreshSnapshot();
              }}
            />
          </div>
        ) : null}
        {visitedPages.has("settings") ? (
          <div className={activePage === "settings" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <SettingsPage
              meta={meta}
              presentation="page"
              hideHeader
              initialSection={settingsSection}
              onSectionChange={(section) =>
                navigate({ page: "settings", dialog: null, panel: null, dialogArg: section })
              }
              onClose={closeActivePage}
              onLogout={() => void logout()}
              onChanged={() => void refreshAfterSettings()}
            />
          </div>
        ) : null}
        {visitedPages.has("agentSettings") ? (
          <div className={activePage === "agentSettings" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <AgentSettingsPage
              botId={agentSettingsTargetId}
              initialTab={botSettingsTab}
              presentation="page"
              onClose={closeActivePage}
              onSaved={() => void refreshAfterSettings()}
              onLifecycleChange={(changedId, status) => {
                void refreshAfterSettings();
                if (status === "retired" && changedId === botId) {
                  switchBot("main");
                }
              }}
              onOpenMcp={() => void openPage("mcp")}
              onOpenConnectors={() => void openPage("connectors")}
            />
          </div>
        ) : null}
        {visitedPages.has("today") ? (
          <div className={activePage === "today" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <TodayPage
              refreshToken={matterVersion + proactiveVersion}
              bots={bots}
              onOpenPage={(page) => void openPage(page)}
              onError={(message) => {
                if (message) setError(message);
              }}
            />
          </div>
        ) : null}
        {visitedPages.has("agents") ? (
          <div className={activePage === "agents" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <AgentsPage
              bots={botsWithTodayNeeds}
              activeBotId={botId}
              connection={connection}
              onOpenAgent={openAgentOverview}
              onOpenChat={openBotChat}
              onOpenAgentSettings={(targetId) => void openBotSettings(targetId)}
              refreshToken={matterVersion}
              onBotsChanged={() => void refreshBots()}
              onCreateBot={() => {
                setGatewayPanel(null);
                setCreatingBot(true);
              }}
            />
          </div>
        ) : null}
        {visitedPages.has("agent") ? (
          <div className={activePage === "agent" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <AgentOverviewPage
              bot={overviewTarget}
              connection={connection}
              onOpenChat={openBotChat}
              onOpenSettings={(targetId) => void openBotSettings(targetId)}
              onOpenHistory={openHistoryForBot}
              onOpenWorkspace={openWorkspaceForBot}
            />
          </div>
        ) : null}
        {gatewayEnabled && visitedPages.has("connections") ? (
          <div className={activePage === "connections" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <ConnectionsPage
              social={social}
              initialFriendId={activePage === "connections" && routeArg ? routeArg : undefined}
            />
          </div>
        ) : null}
        {CONNECTION_PAGE_KEYS.map((pageKey) =>
          (gatewayEnabled || (pageKey !== "gateway" && pageKey !== "pwa")) && visitedPages.has(pageKey) ? (
            <div
              key={pageKey}
              className={activePage === pageKey ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}
            >
              <ConnectionPage pageKey={pageKey} />
            </div>
          ) : null,
        )}
        {visitedPages.has("capabilities") ? (
          <div className={activePage === "capabilities" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <CapabilitiesPage
              bot={bot}
              onOpenPage={(page) => void openPage(page)}
              onOpenAgentOverview={openAgentOverview}
            />
          </div>
        ) : null}
        {visitedPages.has("templates") ? (
          <div className={activePage === "templates" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <TemplatesPage />
          </div>
        ) : null}
        {visitedPages.has("library") ? (
          <div className={activePage === "library" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <LibraryPage
              bot={bot}
              artifactCount={allArtifacts.length}
              onOpenPage={(page) => void openPage(page)}
              onOpenWorkspace={() => openWorkspaceForBot(botId)}
              onOpenAgentOverview={openAgentOverview}
            />
          </div>
        ) : null}
        {visitedPages.has("documents") ? (
          <div className={activePage === "documents" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <DocumentsPage onClose={closeActivePage} />
          </div>
        ) : null}
        {visitedPages.has("sites") ? (
          <div className={activePage === "sites" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <SitesPage bots={bots} activeBotId={botId} onClose={closeActivePage} />
          </div>
        ) : null}
        {visitedPages.has("routines") ? (
          <div className={activePage === "routines" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <RoutinesPage
              bot={bot}
              tasksVersion={tasksVersion}
              onOpenPage={(page) => void openPage(page)}
              onOpenAgentOverview={openAgentOverview}
              onOpenBot={openBotChat}
            />
          </div>
        ) : null}
        {visitedPages.has("webjobs") ? (
          <div className={activePage === "webjobs" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <WebJobsPage bots={bots} activeBotId={botId} onClose={closeActivePage} />
          </div>
        ) : null}
        {visitedPages.has("inbox") ? (
          <div className={activePage === "inbox" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <InboxPage
              refreshToken={proactiveVersion}
              proactiveBotId={bots.find((entry) => entry.primary === true || entry.id === "main")?.id ?? "main"}
              onError={setError}
              onOpenTurn={(entryBotId, turnId) => {
                closeActivePage();
                if (entryBotId !== botId) switchBot(entryBotId);
                openHistory(turnId);
              }}
            />
          </div>
        ) : null}
        {visitedPages.has("knowledge") ? (
          <div className={activePage === "knowledge" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <KnowledgePage
              botId={botId}
              botName={bot.name}
              onClose={closeActivePage}
              onError={setError}
              active={activePage === "knowledge"}
            />
          </div>
        ) : null}
        {visitedPages.has("memory") ? (
          <div className={activePage === "memory" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <MemoryPage
              botId={botId}
              botName={bot.name}
              active={activePage === "memory"}
              tab={memoryTab}
              focusId={memoryFocus}
              onTabChange={(tab) => {
                setMemoryTab(tab);
                setMemoryFocus(null);
                navigate({ page: "memory", dialog: null, panel: null, dialogArg: tab });
              }}
              onFocusClose={() => setMemoryFocus(null)}
              onOpenTurn={(turnId) => {
                closeActivePage();
                openHistory(turnId);
              }}
              onClose={closeActivePage}
              onError={setError}
            />
          </div>
        ) : null}
        {visitedPages.has("vault") ? (
          <div className={activePage === "vault" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <VaultPage
              onClose={closeActivePage}
              onError={setError}
              refreshToken={vaultVersion}
            />
          </div>
        ) : null}
        {visitedPages.has("skills") ? (
          <div className={activePage === "skills" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <SkillsPage
              onClose={closeActivePage}
              onError={setError}
              active={activePage === "skills"}
            />
          </div>
        ) : null}
        {visitedPages.has("mcp") ? (
          <div className={activePage === "mcp" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <McpPage
              onClose={closeActivePage}
              onError={setError}
              active={activePage === "mcp"}
            />
          </div>
        ) : null}
        {visitedPages.has("connectors") ? (
          <div className={activePage === "connectors" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <ConnectorsPage onClose={closeActivePage} onError={setError} />
          </div>
        ) : null}
        {visitedPages.has("scheduled") ? (
          <div className={activePage === "scheduled" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <ScheduledTasksPage
              onClose={closeActivePage}
              onError={setError}
              refreshToken={scheduledVersion}
              onOpenWorkflows={openWorkflowsFromPage}
              currentBotId={botId}
            />
          </div>
        ) : null}
        {visitedPages.has("workflows") ? (
          <div className={activePage === "workflows" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <WorkflowsPage
              onClose={closeActivePage}
              onError={setError}
              refreshToken={workflowsVersion}
              focusRunId={new URLSearchParams(window.location.search).get("workflowRun")}
              onOpenScheduled={openScheduledFromPage}
              currentBotId={botId}
            />
          </div>
        ) : null}
        {visitedPages.has("plugins") ? (
          <div className={activePage === "plugins" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
            <PluginsPage
              onClose={closeActivePage}
              onError={setError}
              refreshToken={pluginsVersion}
              currentBotId={botId}
            />
          </div>
        ) : null}
        </Suspense>
        </div>
        {gatewayEnabled && gatewayPanel ? (
          <Suspense fallback={null}>
          <GatewayPanel
            social={social}
            view={gatewayPanel}
            onClose={() => setGatewayPanel(null)}
            onOpenFriends={() => setGatewayPanel({ kind: "friends" })}
            onOpenDm={(friend) => setGatewayPanel({ kind: "dm", friend })}
          />
          </Suspense>
        ) : null}
        {activeSharedRoomId && activePage === null && !checkpointOpen ? (
          <SharedRoomPage
            key={activeSharedRoomId}
            roomId={activeSharedRoomId}
            friends={social.friends}
            initialAddBotOpen={pendingSharedAddBotRoomId === activeSharedRoomId}
            onAddBotOpened={() => setPendingSharedAddBotRoomId((current) => (current === activeSharedRoomId ? null : current))}
            onClose={() => {
              setActiveSharedRoomId(null);
              onSwitchBot(botId);
            }}
            onOpenSidebar={() => sidebar.openDrawer()}
            sidebarCollapsed={sidebar.rail}
            onToggleSidebar={toggleRoomSidebar}
            onOpenInviteCenter={() => setSharedInviteCenterOpen(true)}
            onRemoved={() => {
              const removedId = activeSharedRoomId;
              setSharedRooms((current) => current.filter((item) => item.id !== removedId));
              setActiveSharedRoomId(null);
              onSwitchBot(botId);
            }}
          />
        ) : null}
        {activeRoomId && !activeSharedRoomId && activePage === null && !checkpointOpen ? (
          <RoomPage
            key={activeRoomId}
            roomId={activeRoomId}
            onClose={() => {
              setActiveRoomId(null);
              onSwitchBot(botId);
            }}
            onDeleted={(roomId) => {
              setRooms((current) => current.filter((item) => item.id !== roomId));
              setActiveRoomId(null);
            }}
            onOpenSidebar={() => sidebar.openDrawer()}
            sidebarCollapsed={sidebar.rail}
            onToggleSidebar={toggleRoomSidebar}
            onPromoted={gatewayEnabled ? (sharedRoomId) => {
              setActiveRoomId(null);
              setActiveSharedRoomId(sharedRoomId);
              void refreshShared();
            } : undefined}
          />
        ) : null}
      </main>
      {creatingRoom ? (
        <CreateRoomDialog
          onClose={() => setCreatingRoom(false)}
          onCreated={(room: RoomView) => {
            setCreatingRoom(false);
            void refreshRooms();
            setActiveSharedRoomId(null);
            setActiveRoomId(room.id);
          }}
        />
      ) : null}
      {creatingSharedRoom ? (
        <CreateSharedRoomDialog
          friends={social.friends}
          onClose={() => setCreatingSharedRoom(false)}
          onCreated={(room) => {
            setCreatingSharedRoom(false);
            void refreshShared();
            setActiveRoomId(null);
            setActiveSharedRoomId(room.id);
          }}
        />
      ) : null}
      {sharedInviteCenterOpen ? (
        <SharedInviteCenterDialog
          onClose={() => setSharedInviteCenterOpen(false)}
          onOpenRoom={(roomId, options) => {
            if (options?.openMyBots) setPendingSharedAddBotRoomId(roomId);
            setGatewayPanel(null);
            closePages();
            setActiveRoomId(null);
            setActiveSharedRoomId(roomId);
          }}
          onChanged={() => {
            void refreshShared();
          }}
        />
      ) : null}

      {botPanelOpen ? (
        <Suspense fallback={null}>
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
          currentTurns={snapshotTurns}
          currentActive={active}
          targetTurns={panelSnapshot?.turns ?? []}
          targetActive={panelActive}
          input={panelInput}
          onInput={setPanelInput}
          sending={panelSending}
          onSend={() => void panelSend()}
          scrollRef={panelScrollRef}
        />
        </Suspense>
      ) : null}

      {approval ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
          <ResizablePanel
            storageKey="hl.dialog.size.approval"
            defaultWidth={576}
            minWidth={320}
            role="dialog"
            aria-modal="true"
            aria-label={approval.source === "workflow" ? "工作流审批" : "危险操作确认"}
            className="sheet max-w-[96vw] p-5"
          >
            {approval.source === "workflow" ? (
              <>
                <div className="flex items-center gap-2">
                  <div className="text-[15px] font-semibold text-zinc-900">工作流需要你的确认</div>
                  {approvalQueue.length > 1 ? (
                    <span className="rounded-full bg-black/[0.05] px-2 py-px text-[11.5px] text-zinc-600">
                      还有 {approvalQueue.length - 1} 项等待
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                  「{approval.title ?? approval.tool}」等待你确认后继续执行。
                </p>
                {approvalDetail ? (
                  <p className="mt-3 whitespace-pre-wrap rounded-xl bg-[var(--surface-2)] p-3 text-[12px] leading-5 text-[var(--text-2)]">
                    {approvalDetail}
                  </p>
                ) : null}
                {approvalTechnical ? (
                  <details className="mt-2 rounded-xl border border-[var(--hairline)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                    <summary className="cursor-pointer select-none hover:text-[var(--text-1)]">技术详情</summary>
                    <pre className="thin-scroll mt-2 max-h-52 overflow-auto font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
                      {approvalTechnical}
                    </pre>
                  </details>
                ) : null}
                <div className="mt-4 flex justify-end gap-2 max-sm:flex-col-reverse max-sm:items-stretch">
                  <button
                    type="button"
                    onClick={() => void decideApproval(false)}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40 max-sm:h-11"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() => dismissApproval(approval.id)}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40 max-sm:h-11"
                  >
                    稍后处理
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void decideApproval(true);
                      void openPage("workflows");
                    }}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 max-sm:h-11"
                  >
                    {approvalBusy ? "处理中…" : "批准并查看工作流"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="text-[15px] font-semibold text-zinc-900">需要确认危险操作</div>
                <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                  Bot 请求执行「{toolLabel(approval.tool)}」
                  {approval.title ? `：${approval.title}` : ""}（风险：{approval.risk}）。确认后本次调用才会执行。
                </p>
                {approvalDetail ? (
                  <p className="mt-3 whitespace-pre-wrap rounded-xl bg-[var(--surface-2)] p-3 text-[12px] leading-5 text-[var(--text-2)]">
                    {approvalDetail}
                  </p>
                ) : null}
                {approvalTechnical ? (
                  <details className="mt-2 rounded-xl border border-[var(--hairline)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                    <summary className="cursor-pointer select-none hover:text-[var(--text-1)]">技术详情</summary>
                    <pre className="thin-scroll mt-2 max-h-52 overflow-auto font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
                      {approvalTechnical}
                    </pre>
                  </details>
                ) : null}
                <div className="mt-4 flex justify-end gap-2 max-sm:flex-col-reverse max-sm:items-stretch">
                  <button
                    type="button"
                    onClick={() => void decideApproval(false)}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40 max-sm:h-11"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() => dismissApproval(approval.id)}
                    disabled={approvalBusy}
                    className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40 max-sm:h-11"
                  >
                    稍后处理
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
          </ResizablePanel>
        </div>
      ) : null}

      {creatingBot ? (
        <Suspense fallback={null}>
        <CreateBotDialog
          groups={botGroupOptions}
          onClose={() => setCreatingBot(false)}
          onCreated={(created) => {
            setCreatingBot(false);
            setActiveBotId(created.id);
            void api.bots().then(applyBots);
          }}
        />
        </Suspense>
      ) : null}
      {historyOpen ? (
        <Suspense fallback={null}>
          <HistoryDialog
            open
            botId={botId}
            botName={bot.name}
            botAvatar={bot.avatar}
            focusTurnId={historyFocusId}
            onClose={() => {
              setHistoryOpen(false);
              setHistoryFocusId(null);
            }}
          />
        </Suspense>
      ) : null}
      {searchOpen ? (
        <Suspense fallback={null}>
          <SearchDialog
            open
            activeBotId={botId}
            onClose={() => setSearchOpen(false)}
            onSelect={openSearchHit}
            actions={commandActions}
          />
        </Suspense>
      ) : null}
      {helpOpen ? (
        <Suspense fallback={null}>
          <ShortcutHelpDialog
            open
            onClose={() => setHelpOpen(false)}
            commands={composer.quickCommands}
            onChange={composer.updateQuickCommands}
          />
        </Suspense>
      ) : null}
      {voiceCallOpen ? (
        <Suspense fallback={null}>
          <VoiceCallOverlay
            botId={bot.id}
            botName={bot.name}
            botAvatar={bot.avatar}
            settings={voiceSettings}
            onClose={() => setVoiceCallOpen(false)}
            onOpenVoiceSettings={() => {
              setVoiceCallOpen(false);
              void openSettings("voice");
            }}
          />
        </Suspense>
      ) : null}
      <Suspense fallback={null}>
        {workspaceOpen ? (
          <WorkspacePanel
            botId={botId}
            files={allArtifacts}
            tabs={workspaceTabs}
            activeId={activeWorkspaceTabId}
            maximized={workspaceMaximized}
            onOpenTab={addWorkspaceTab}
            onOpenFile={openWorkspaceFile}
            onSelectTab={setActiveWorkspaceTabId}
            onNewTab={newWorkspaceTab}
            onCloseTab={closeWorkspaceTab}
            onToggleMaximized={() => setWorkspaceMaximized((value) => !value)}
            onClosePanel={closeWorkspacePanel}
            reservedWidth={reservedSidebarWidth}
            onReview={() =>
              composer.setInput("请审查当前工作区最近的代码改动，指出问题并给出修复建议。")
            }
            onOpenBrowser={openNativeBrowser}
            browserBridge={browserBridge}
            tasksVersion={tasksVersion}
            onOpenBot={setActiveBotId}
            onSaved={() => void refreshSnapshot()}
          />
        ) : null}
        {artifactWindowOpen ? (
          <ArtifactPanel
            files={artifactTabs}
            allFiles={allArtifacts}
            activeKey={activeArtifactKey}
            listView={artifactListView}
            onShowList={() => setArtifactListView(true)}
            onOpenFile={openArtifact}
            onDelete={deleteArtifact}
            onSelect={(key) => {
              setActiveArtifactKey(key);
              setArtifactListView(false);
            }}
            onCloseTab={(key) => {
              const next = artifactTabs.filter((entry) => artifactKey(entry) !== key);
              setArtifactTabs(next);
              if (key === activeArtifactKey) {
                setActiveArtifactKey(next.length > 0 ? artifactKey(next[0]) : null);
              }
              if (next.length === 0) setArtifactListView(true);
            }}
            onAdd={openArtifact}
            onClose={() => setArtifactWindowOpen(false)}
            onSaved={() => void refreshSnapshot()}
            onAgentEdit={(file) =>
              composer.setInput(`请修改工作区文件 \`${file.path}\`：`)
            }
            reservedWidth={panelReservedWidth}
          />
        ) : null}
        {browserOpen && browserBridge ? (
          <BrowserPanel
            bridge={browserBridge}
            onClose={closeBrowserPanel}
            reservedWidth={panelReservedWidth}
          />
        ) : null}
      </Suspense>
      {updateReady ? (
        <div
          className="fixed inset-x-3 bottom-[max(12px,env(safe-area-inset-bottom))] z-[220] flex items-center justify-between gap-3 rounded-xl bg-zinc-900 px-3 py-2 text-[12px] text-white shadow-xl"
          role="status"
        >
          <span>新版本已就绪，刷新后生效</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg bg-white px-2.5 py-1 text-[12px] font-medium text-zinc-900"
            >
              刷新
            </button>
            <button type="button" onClick={() => setUpdateReady(false)} className="text-zinc-300">
              稍后
            </button>
          </div>
        </div>
      ) : null}
      <DebugOverlay />
    </div>
  );
}
