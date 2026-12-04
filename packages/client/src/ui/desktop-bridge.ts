/** 桌面壳注入到页面的 bridge；浏览器中不存在 */
export interface DesktopBridge {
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
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { hlDesktop?: DesktopBridge }).hlDesktop;
}
