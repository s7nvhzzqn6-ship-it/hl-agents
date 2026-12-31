/** 桌面壳注入到页面的 bridge；浏览器中不存在 */
import type {
  BrowserSpaceView,
  DesktopPreferences,
  DesktopPreferencesPatch,
} from "@hl/contracts";

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabView {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active: boolean;
}

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  open: boolean;
  tabs: BrowserTabView[];
  activeTabId: string;
  spaceId?: string;
  error?: string;
}

export interface BrowserBridge {
  open: () => Promise<BrowserState | null>;
  close: () => Promise<BrowserState | null>;
  state: () => Promise<BrowserState | null>;
  navigate: (url: string) => Promise<BrowserState | null>;
  back: () => Promise<BrowserState | null>;
  forward: () => Promise<BrowserState | null>;
  reload: () => Promise<BrowserState | null>;
  newTab: (url?: string) => Promise<BrowserState | null>;
  selectTab: (id: string) => Promise<BrowserState | null>;
  closeTab: (id: string) => Promise<BrowserState | null>;
  openExternal: (url: string) => Promise<boolean>;
  setBounds: (bounds: BrowserBounds) => Promise<boolean>;
  listSpaces: () => Promise<BrowserSpaceView[]>;
  selectSpace: (id: string) => Promise<BrowserState | null>;
  pauseSpace: (id: string) => Promise<boolean>;
  resumeSpace: (id: string) => Promise<boolean>;
  takeoverSpace: (id: string) => Promise<boolean>;
  closeSpace: (id: string) => Promise<boolean>;
  resolveHandoff: (id: string) => Promise<boolean>;
  cancelHandoff: (id?: string) => Promise<boolean>;
  onOpened: (callback: () => void) => () => void;
  onState: (callback: (state: BrowserState) => void) => () => void;
  onSpaces: (callback: (spaces: BrowserSpaceView[]) => void) => () => void;
  onHandoff: (callback: (handoff: { id: string; reason: string }) => void) => () => void;
}

export interface DesktopScreenshotPayload {
  base64: string;
  name: string;
  mime: string;
}

export interface DesktopScreenshotBridge {
  /** 桌面端原生全屏截图：冻结整个桌面并全屏框选，不走 getDisplayMedia */
  capture: () => Promise<{ ok: boolean; message?: string }>;
  onCapture: (callback: (payload: DesktopScreenshotPayload) => void) => () => void;
}

export interface DesktopBridge {
  /** 桌面端原生截图（全屏覆盖层），由主进程冻结画面后回传选区图片 */
  screenshot?: DesktopScreenshotBridge;
  /** 桌面端本机偏好（仅 Electron 桌面端提供） */
  preferences?: {
    get: () => Promise<{ ok: boolean; preferences?: DesktopPreferences; message?: string }>;
    update: (
      patch: DesktopPreferencesPatch,
    ) => Promise<{ ok: boolean; preferences?: DesktopPreferences; message?: string }>;
  };
  /** 界面字号 → 当前窗口缩放（1 为标准，1.08 较大，1.16 特大） */
  setZoom?: (factor: number) => void;
  setTheme?: (source: "light" | "dark" | "system") => void;
  windowControls?: {
    minimize?: () => void;
    maximize?: () => void;
    close?: () => void;
    isMaximized?: () => Promise<boolean>;
  };
  selectDirectory?: (
    env?: "windows" | "wsl",
  ) => Promise<{ ok: boolean; canceled: boolean; path: string; error?: string }>;
  /** 系统文件关联 / 命令行打开的文件已导入工作区 */
  onOpenFile?: (callback: (file: { path: string; name: string; bytes: number }) => void) => void;
  /** 页面就绪后通知主进程推送排队文件 */
  notifyFileReady?: () => void;
  /** 右侧原生浏览器面板（仅 Electron 桌面端提供） */
  browser?: BrowserBridge;
  /** 桌面端运行形态：remote = 通过 Gateway 连接远端电脑的客户端壳 */
  mode?: "local" | "remote";
  /** 打开 Gateway 远程客户端登录 / 选择电脑窗口（桌面壳注入） */
  openRemoteClient?: () => Promise<{ ok: boolean; message?: string }>;
  /** 切换到本机本地匿名模式并重启桌面端（桌面壳注入） */
  useLocalMode?: () => Promise<{ ok: boolean; message?: string }>;
  /** 从本地匿名模式切回 Gateway 本机 Host 模式并重启桌面端（桌面壳注入） */
  useGatewayHostMode?: () => Promise<{ ok: boolean; message?: string }>;
  /** 远程客户端连接管理（仅 remote 模式的桌面端提供） */
  remote?: {
    status: () => Promise<{
      configured: boolean;
      entryUrl?: string;
      defaultEntryUrl?: string;
      loggedIn: boolean;
      user?: { id?: string; name: string; role: string };
      hosts?: Array<{ id: string; name: string; role: string; isHome: boolean; online: boolean }>;
      selectedHostId?: string | null;
      online?: boolean;
      trafficLimited?: boolean;
      error?: string;
    }>;
    openSelector: () => Promise<{ ok: boolean; message?: string }>;
    logout: () => Promise<{ ok: boolean; message?: string }>;
    useLocal?: () => Promise<{ ok: boolean; message?: string }>;
  };
  /** 由主进程弹出系统通知（远程客户端模式） */
  notify?: (title: string, body: string) => void;
  /** 桌面悬浮远程桌面窗（仅 Electron 桌面端提供） */
  overlay?: {
    toggle: () => void;
    close: () => void;
  };
  /** Gateway 统一账号与本机 Host 绑定（仅桌面端可配置） */
  media?: {
    status: (
      kind: "microphone" | "camera" | "screen",
    ) => Promise<{ ok: boolean; status?: string; message?: string }>;
    requestAccess: (
      kind: "microphone" | "camera",
    ) => Promise<{ ok: boolean; granted?: boolean; status?: string; message?: string }>;
    openSystemSettings: (
      kind: "microphone" | "camera" | "screen",
    ) => Promise<{ ok: boolean; message?: string }>;
  };
  gateway?: {
    status: () => Promise<{
      configured: boolean;
      url?: string;
      caCertPath?: string;
      hostId?: string;
    }>;
    save: (input: { url: string; caCertPath?: string }) => Promise<{ ok: boolean; message?: string; restarting?: boolean }>;
    chooseCa: () => Promise<{ ok: boolean; canceled: boolean; path: string }>;
    reset: () => Promise<{ ok: boolean; message?: string }>;
  };
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { hlDesktop?: DesktopBridge }).hlDesktop;
}

export function desktopScreenshotBridge(): DesktopScreenshotBridge | undefined {
  return desktopBridge()?.screenshot;
}
