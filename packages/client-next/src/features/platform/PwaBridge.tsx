import { useCallback, useEffect, useState } from "react";
import { Button } from "../../ui/kit/index.ts";
import { setAppBadgeCount, syncPushSubscription } from "./pwa.ts";

/** Chromium `beforeinstallprompt` 事件的最小类型（lib.dom 尚未内置）。 */
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface InstallPromptState {
  /** 是否已捕获到浏览器安装提示事件（可主动触发安装）。 */
  available: boolean;
  /** 触发浏览器安装提示；用户接受返回 true。 */
  promptInstall: () => Promise<boolean>;
}

/**
 * 捕获 Chromium 的 `beforeinstallprompt` 事件，供 UI 主动弹出安装提示；
 * iOS Safari 不支持该事件，仍走 `PwaInstallBanner` 的手动引导。
 */
export function useInstallPrompt(): InstallPromptState {
  const [promptEvent, setPromptEvent] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBeforeInstall = (event: Event): void => {
      event.preventDefault();
      setPromptEvent(event as BeforeInstallPromptEvent);
    };
    const onInstalled = (): void => setPromptEvent(null);
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<boolean> => {
    if (!promptEvent) return false;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === "accepted") setPromptEvent(null);
      return choice.outcome === "accepted";
    } catch {
      return false;
    }
  }, [promptEvent]);

  return { available: promptEvent !== null, promptInstall };
}

export interface PwaBridgeOptions {
  /** 仅 Gateway 模式且已登录后启用推送订阅同步；本地匿名模式传 false。 */
  enabled?: boolean;
  /** 待审批数量，写入主屏图标角标（不支持的环境静默忽略）。 */
  badgeCount?: number;
}

export interface PwaBridgeState extends InstallPromptState {
  /** 新版本 Service Worker 已激活，等待用户刷新。 */
  updateReady: boolean;
  dismissUpdate: () => void;
  reload: () => void;
}

const UPDATE_DISMISS_KEY = "hl.pwa.updateReady.dismissed";

function readUpdateDismissed(): boolean {
  try {
    return sessionStorage.getItem(UPDATE_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * PWA 运行时桥接 hook：
 * - Gateway 模式登录后对齐推送订阅（启动 / 回前台 / 恢复网络，5 分钟内节流）；
 * - 监听 `hl:update-ready`（Service Worker 新版本激活）并暴露刷新提示状态；
 * - 捕获 `beforeinstallprompt` 安装提示；
 * - 同步待审批数量到主屏角标；首次挂载请求持久化存储。
 */
export function usePwaBridge(options: PwaBridgeOptions = {}): PwaBridgeState {
  const { enabled = true, badgeCount = 0 } = options;
  const [updateReady, setUpdateReady] = useState(false);
  const install = useInstallPrompt();

  useEffect(() => {
    if (!enabled) return;
    try {
      void navigator.storage?.persist?.().catch(() => undefined);
    } catch {
      // 忽略不支持的环境
    }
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
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    setAppBadgeCount(badgeCount);
  }, [enabled, badgeCount]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (readUpdateDismissed()) return;
    const onReady = (): void => setUpdateReady(true);
    window.addEventListener("hl:update-ready", onReady);
    return () => window.removeEventListener("hl:update-ready", onReady);
  }, []);

  const dismissUpdate = useCallback((): void => {
    setUpdateReady(false);
    try {
      sessionStorage.setItem(UPDATE_DISMISS_KEY, "1");
    } catch {
      // ignore
    }
  }, []);

  const reload = useCallback((): void => {
    window.location.reload();
  }, []);

  return {
    updateReady,
    dismissUpdate,
    reload,
    available: install.available,
    promptInstall: install.promptInstall,
  };
}

/**
 * 挂在 App 内的轻量 PWA 桥接组件：
 * 负责后台推送同步/角标/Service Worker 更新提示（`hl:update-ready`）。
 * 更新就绪时渲染刷新提示条（移动端顶部、桌面端右下角），可"刷新"或"稍后"。
 */
export function PwaBridge(props: PwaBridgeOptions = {}): React.JSX.Element | null {
  const { updateReady, dismissUpdate, reload } = usePwaBridge(props);
  if (!updateReady) return null;
  return (
    <div
      className="fixed inset-x-3 top-[max(12px,env(safe-area-inset-top))] z-[220] flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--elevated)] px-3 py-2 text-[12px] text-[var(--text-1)] shadow-[var(--shadow-3)] sm:bottom-[max(12px,env(safe-area-inset-bottom))] sm:top-auto sm:left-auto sm:right-4 sm:w-[360px]"
      role="status"
      aria-live="polite"
    >
      <span>新版本已就绪，刷新后生效</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button variant="primary" size="xs" onClick={reload}>
          刷新
        </Button>
        <Button variant="ghost" size="xs" onClick={dismissUpdate}>
          稍后
        </Button>
      </div>
    </div>
  );
}
