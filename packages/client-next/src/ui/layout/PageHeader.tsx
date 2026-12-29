import { Menu, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import type { ReactNode } from "react";
import { useShell } from "./ShellContext.tsx";
import { IconButton } from "../kit/IconButton.tsx";
import { cn } from "../kit/utils.ts";

/** 统一页面头部：自动提供左侧侧栏开合按钮与右侧关闭 X，页面只声明内容与操作。 */
export function PageHeader({
  title,
  icon,
  badges,
  subtitle,
  actions,
  menu,
  leading,
  trailing,
  onClose,
  showSidebarToggle = true,
  showClose = true,
  className,
}: {
  title: ReactNode;
  icon?: ReactNode;
  badges?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  menu?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  onClose?: () => void;
  showSidebarToggle?: boolean;
  showClose?: boolean;
  className?: string;
}) {
  const shell = useShell();
  const close = onClose ?? shell.closePage;
  return (
    <header
      className={cn(
        "titlebar desktop-drag relative z-30 flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 py-2 backdrop-blur sm:px-4",
        className,
      )}
    >
      {showSidebarToggle ? (
        <div className="desktop-no-drag flex items-center">
          <button
            type="button"
            onClick={shell.toggleSidebar}
            aria-label={shell.sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            title={shell.sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <span className="md:hidden">
              <Menu size={17} />
            </span>
            <span className="hidden md:inline-flex">
              {shell.sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </span>
          </button>
        </div>
      ) : null}
      {leading}
      {icon ? <span className="desktop-no-drag shrink-0">{icon}</span> : null}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <h1 className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-1)]">{title}</h1>
          {badges}
        </div>
        {subtitle ? <div className="truncate text-[11.5px] leading-4 text-[var(--text-3)]">{subtitle}</div> : null}
      </div>
      <div className="desktop-no-drag flex shrink-0 items-center gap-1">
        {actions}
        {menu}
        {trailing}
      </div>
      {showClose ? (
        <div className="desktop-no-drag flex shrink-0 items-center">
          <IconButton label="关闭页面" tooltip="关闭" onClick={close}>
            <X size={16} />
          </IconButton>
        </div>
      ) : null}
    </header>
  );
}
