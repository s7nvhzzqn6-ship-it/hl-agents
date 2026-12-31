import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { ShellContext, type ShellContextValue } from "./ShellContext.tsx";
import { IconButton } from "../kit/IconButton.tsx";
import { cn } from "../kit/utils.ts";
import { useIsMobile } from "./use-mobile.ts";

/** 应用外壳：桌面侧栏 + 移动端抽屉 + 主内容区；由 App 提供侧栏内容。 */
export function AppShell({
  sidebar,
  children,
  value,
}: {
  sidebar: ReactNode;
  children: ReactNode;
  value: Omit<ShellContextValue, "closeMobileSidebar" | "openMobileSidebar"> & {
    openMobileSidebar: () => void;
    closeMobileSidebar: () => void;
  };
}) {
  const isMobile = useIsMobile();
  // 退出移动端视口时关闭抽屉，避免抽屉状态滞留。
  useEffect(() => {
    if (!isMobile) value.closeMobileSidebar();
  }, [isMobile, value.closeMobileSidebar]);

  useEffect(() => {
    if (!value.mobileSidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        value.closeMobileSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [value.mobileSidebarOpen, value.closeMobileSidebar]);

  return (
    <ShellContext.Provider value={value}>
      <div className="app-shell flex h-dvh w-full overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]">
        {!isMobile && !value.sidebarCollapsed ? (
          <aside className="flex h-full w-[268px] shrink-0 flex-col border-r border-[var(--hairline)] bg-[var(--sidebar)]">
            {sidebar}
          </aside>
        ) : null}
        {isMobile && value.mobileSidebarOpen ? (
          <div className="fixed inset-0 z-[90]">
            <button
              type="button"
              aria-label="关闭侧栏遮罩"
              className="absolute inset-0 bg-black/35"
              onClick={value.closeMobileSidebar}
            />
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="侧栏"
              className="app-sidebar-drawer absolute inset-y-0 left-0 flex w-[min(86vw,300px)] flex-col border-r border-[var(--hairline)] bg-[var(--sidebar)] shadow-[var(--shadow-3)]"
            >
              <div className="flex items-center justify-end px-2 pt-2">
                <IconButton label="关闭侧栏" size="sm" autoFocus onClick={value.closeMobileSidebar}>
                  <X size={15} />
                </IconButton>
              </div>
              {sidebar}
            </aside>
          </div>
        ) : null}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
      </div>
    </ShellContext.Provider>
  );
}

export { cn };
