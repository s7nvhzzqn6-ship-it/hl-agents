import { ArrowLeft, Menu, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useShell } from "./ShellContext.tsx";
import { useIsMobile } from "./use-mobile.ts";
import { IconButton } from "../kit/IconButton.tsx";
import { cn } from "../kit/utils.ts";

/** 统一页面头部：自动提供左侧侧栏开合按钮、页面关闭/返回按钮与桌面窗口控制，页面只声明内容与操作。 */
export function PageHeader({
  title,
  icon,
  badges,
  subtitle,
  actions,
  mobileActions,
  menu,
  leading,
  trailing,
  onClose,
  showSidebarToggle = true,
  showClose = true,
  embedded = false,
  className,
}: {
  title: ReactNode;
  icon?: ReactNode;
  badges?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** 移动端专属操作区：渲染在标题行下方独立一行；桌面端忽略。 */
  mobileActions?: ReactNode;
  menu?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  onClose?: () => void;
  showSidebarToggle?: boolean;
  showClose?: boolean;
  /** 嵌入在 IM 右栏等分栏容器内时隐藏侧栏开关、页面关闭与窗口控制，仅保留内容头部。 */
  embedded?: boolean;
  className?: string;
}) {
  const shell = useShell();
  const isMobile = useIsMobile();
  const close = onClose ?? shell.closePage;
  const hasWindowControls = !embedded && Boolean(shell.windowControls);
  // 桌面端根页面由窗口控制条的关闭按钮负责关闭窗口；浏览器/根页面无窗口控制时保留页面关闭按钮。
  const showPageClose = !embedded && showClose && !(shell.isRootPage && hasWindowControls);
  // 移动端根页面（/chats）不显示关闭/返回按钮。
  const showCloseButton = showPageClose && !(isMobile && shell.isRootPage);
  const showSidebarToggleButton = showSidebarToggle && !embedded;
  const sidebarToggleLabel = isMobile
    ? shell.mobileSidebarOpen
      ? "收起侧栏"
      : "展开侧栏"
    : shell.sidebarCollapsed
      ? "展开侧栏"
      : "收起侧栏";
  const closeLabel = isMobile ? "返回" : shell.isRootPage ? "关闭窗口" : "关闭页面";
  const showMobileActions = isMobile && Boolean(mobileActions);
  const onDoubleClick = (event: MouseEvent<HTMLElement>): void => {
    const target = event.target as HTMLElement | null;
    if (!shell.toggleMaximizeWindow) return;
    if (target?.closest("button, a, input, textarea, select, [role='menu'], [role='dialog']")) return;
    shell.toggleMaximizeWindow();
  };
  return (
    <header
      className={cn(
        "titlebar desktop-drag sticky top-0 z-30 flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 py-2 backdrop-blur sm:px-4",
        embedded && "z-20 bg-[var(--surface-1)]/95 py-1.5 sm:px-4",
        className,
      )}
      onDoubleClick={embedded ? undefined : onDoubleClick}
    >
      {showSidebarToggleButton ? (
        <div className="desktop-no-drag flex items-center">
          <button
            type="button"
            onClick={shell.toggleSidebar}
            aria-label={sidebarToggleLabel}
            title={sidebarToggleLabel}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] pointer-coarse:h-10 pointer-coarse:w-10"
          >
            <span className="hidden mobile:inline-flex">
              <Menu size={17} />
            </span>
            <span className="mobile:hidden">
              {shell.sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </span>
          </button>
        </div>
      ) : null}
      {leading}
      {icon ? <span className="desktop-no-drag shrink-0">{icon}</span> : null}
      {/* 标题区域自身也声明 drag：避免子元素覆盖父级 drag 区域导致中间空白处无法拖动窗口 */}
      <div className="desktop-drag min-w-0 flex-1 select-none">
        <div className="flex min-w-0 items-center gap-1.5">
          <h1 className="desktop-drag truncate text-[14px] font-semibold tracking-tight text-[var(--text-1)]">{title}</h1>
          {badges}
        </div>
        {subtitle ? <div className="desktop-drag truncate text-[11.5px] leading-4 text-[var(--text-3)]">{subtitle}</div> : null}
      </div>
      <div className="desktop-no-drag flex min-w-0 shrink-0 items-center gap-1">
        {!embedded && shell.mobileStatus ? (
          <span className="hidden shrink-0 items-center mobile:flex">{shell.mobileStatus}</span>
        ) : null}
        {!showMobileActions ? actions : null}
        {menu}
        {trailing}
      </div>
      {showCloseButton ? (
        <div className="desktop-no-drag flex shrink-0 items-center">
          <IconButton label={closeLabel} tooltip={closeLabel} onClick={close}>
            {isMobile ? <ArrowLeft size={16} /> : <X size={16} />}
          </IconButton>
        </div>
      ) : null}
      {hasWindowControls ? (
        <div className="desktop-no-drag flex shrink-0 items-center">{shell.windowControls}</div>
      ) : null}
      {showMobileActions ? (
        <div className="thin-scroll order-last flex w-full min-w-0 items-center gap-2 overflow-x-auto pb-0.5">
          {mobileActions}
        </div>
      ) : null}
    </header>
  );
}
