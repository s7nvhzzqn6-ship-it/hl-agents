/** 桌面壳注入到页面的 bridge；浏览器中不存在 */
import type {
  BrowserSpaceView,
  DesktopPreferences,
  DesktopPreferencesPatch,
  FrpConfig,
  FrpStatus,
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

export interface DesktopBridge {
  /** 桌面端本机偏好（仅 Electron 桌面端提供） */
  preferences?: {
    get: () => Promise<{ ok: boolean; preferences?: DesktopPreferences; message?: string }>;
    update: (
      patch: DesktopPreferencesPatch,
    ) => Promise<{ ok: boolean; preferences?: DesktopPreferences; message?: string }>;
  };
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
  /** 桌面悬浮远程桌面窗（仅 Electron 桌面端提供） */
  overlay?: {
    toggle: () => void;
    close: () => void;
  };
  /** 云端映射（frp）：配置走 IPC 存到主进程，用户不接触配置文件 */
  frp?: {
    status: () => Promise<FrpStatus>;
    save: (config: FrpConfig) => Promise<{ ok: boolean; message?: string }>;
    reconnect: () => Promise<{ ok: boolean }>;
    disconnect: () => Promise<{ ok: boolean }>;
    subscribe: (callback: (status: FrpStatus) => void) => () => void;
  };
  /** Gateway 统一账号与本机 Host 绑定（仅桌面端可配置） */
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
