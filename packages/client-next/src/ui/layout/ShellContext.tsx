import { createContext, useContext, type ReactNode } from "react";

export interface ShellContextValue {
  sidebarCollapsed: boolean;
  mobileSidebarOpen: boolean;
  toggleSidebar: () => void;
  openMobileSidebar: () => void;
  closeMobileSidebar: () => void;
  closePage: () => void;
  /** 当前是否处于应用根页面（根页面关闭按钮用于关闭窗口）。 */
  isRootPage?: boolean;
  /** 桌面端窗口控制按钮（最小化/最大化/关闭窗口）。 */
  windowControls?: ReactNode;
  /** 移动端顶部显示的连接状态指示（桌面端在侧栏顶部显示）。 */
  mobileStatus?: ReactNode;
  /** 双击标题栏切换最大化（桌面端）。 */
  toggleMaximizeWindow?: () => void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

export function useShell(): ShellContextValue {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell must be used inside AppShell");
  return value;
}
