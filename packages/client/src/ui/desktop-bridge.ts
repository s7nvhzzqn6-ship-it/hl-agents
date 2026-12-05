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
  /** 系统文件关联 / 命令行打开的文件已导入工作区 */
  onOpenFile?: (callback: (file: { path: string; name: string; bytes: number }) => void) => void;
  /** 页面就绪后通知主进程推送排队文件 */
  notifyFileReady?: () => void;
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { hlDesktop?: DesktopBridge }).hlDesktop;
}
