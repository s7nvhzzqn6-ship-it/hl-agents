import { useEffect, useRef, useState } from "react";
import type { BotSummary } from "@hl/contracts";
import { BotAvatar } from "../../bot-avatar.tsx";
import {
  ClockIcon,
  FileTextIcon,
  ListChecksIcon,
  LockIcon,
  MenuIcon,
  MicIcon,
  MoreIcon,
  PanelLeftOpenIcon,
  PanelRightIcon,
  RepeatIcon,
  SearchIcon,
  SparkleIcon,
} from "../../icons.tsx";
import { displayPhaseOf, statusDotClass, statusLabel } from "../helpers.ts";
import { DESTINATION_LABEL, type NavDestination } from "../navigation.ts";
import { WindowControls } from "../window-controls.tsx";

/** 新壳顶栏：所有页面共用，承载上下文、全局动作与窗口控制。 */
export function ShellTitlebar({
  destination,
  pageLabel,
  bot,
  density,
  showSidebarMenu,
  onOpenSidebar,
  sidebarCollapsed,
  onExpandSidebar,
  voiceCallReady,
  onVoiceCall,
  onOpenSearch,
  onOpenHistory,
  botPanelOpen,
  onToggleBotPanel,
  onOpenCheckpoints,
  onOpenAgentOverview,
  onOpenDocuments,
  onOpenWebJobs,
  onOpenSafety,
  workspaceOpen,
  onToggleWorkspace,
}: {
  destination: NavDestination;
  pageLabel?: string | null;
  bot: BotSummary;
  density: "simple" | "advanced";
  showSidebarMenu: boolean;
  onOpenSidebar: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  voiceCallReady?: boolean;
  onVoiceCall: () => void;
  onOpenSearch: () => void;
  onOpenHistory: (turnId?: string) => void;
  botPanelOpen: boolean;
  onToggleBotPanel: () => void;
  onOpenCheckpoints: () => void;
  onOpenAgentOverview: () => void;
  onOpenDocuments: () => void;
  onOpenWebJobs: () => void;
  onOpenSafety: () => void;
  workspaceOpen: boolean;
  onToggleWorkspace: () => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const phase = displayPhaseOf(bot);
  const isChat = destination === "chats";

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && (moreMenuRef.current?.contains(target) || moreButtonRef.current?.contains(target))) {
        return;
      }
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

  useEffect(() => {
    if (!moreOpen) return;
    moreMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [moreOpen]);

  const menuItems: Array<{
    id: string;
    label: string;
    icon: React.ReactNode;
    onClick: () => void;
    testId?: string;
    mobileOnly?: boolean;
  }> = [
    {
      id: "history",
      label: "历史对话",
      icon: <ClockIcon size={14} className="text-[var(--text-3)]" />,
      onClick: () => onOpenHistory(),
      mobileOnly: true,
    },
    ...(density === "advanced"
      ? [
          {
            id: "botPanel",
            label: "Bot 面板",
            icon: <ListChecksIcon size={14} className="text-[var(--text-3)]" />,
            onClick: onToggleBotPanel,
            mobileOnly: true,
          },
        ]
      : []),
    {
      id: "checkpoints",
      label: "检查点",
      icon: <ClockIcon size={14} className="text-[var(--text-3)]" />,
      onClick: onOpenCheckpoints,
      testId: "open-checkpoints",
    },
    {
      id: "documents",
      label: "文档",
      icon: <FileTextIcon size={14} className="text-[var(--text-3)]" />,
      onClick: onOpenDocuments,
    },
    {
      id: "webjobs",
      label: "网页任务",
      icon: <RepeatIcon size={14} className="text-[var(--text-3)]" />,
      onClick: onOpenWebJobs,
    },
    {
      id: "safety",
      label: "助手安全",
      icon: <LockIcon size={14} className="text-[var(--text-3)]" />,
      onClick: onOpenSafety,
    },
    {
      id: "agent",
      label: "当前助理概览",
      icon: <SparkleIcon size={14} className="text-[var(--text-3)]" />,
      onClick: onOpenAgentOverview,
    },
  ];

  return (
    <header className="titlebar shell-titlebar desktop-drag flex shrink-0 items-center gap-2 px-3 sm:px-5">
      {sidebarCollapsed && onExpandSidebar ? (
        <button
          type="button"
          data-testid="expand-sidebar"
          onClick={onExpandSidebar}
          title="展开侧栏（Ctrl/⌘ + B）"
          aria-label="展开侧栏"
          className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] md:flex"
        >
          <PanelLeftOpenIcon size={17} />
        </button>
      ) : null}
      {showSidebarMenu ? (
        <button
          type="button"
          onClick={onOpenSidebar}
          className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] max-sm:h-10 max-sm:w-10 md:hidden"
          aria-label="打开侧栏"
        >
          <MenuIcon size={17} />
        </button>
      ) : null}


      {isChat ? (
        <>
          <div className="relative flex h-7 w-7 shrink-0 items-center justify-center">
            <BotAvatar
              name={bot.name}
              seed={bot.id}
              avatar={bot.avatar}
              phase={phase}
              size={26}
              animated
            />
          </div>
          <div className="flex min-w-0 shrink items-center gap-2">
            <button
              type="button"
              onClick={onOpenAgentOverview}
              title="查看当前助理概览"
              className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-1)] hover:text-[var(--accent)]"
            >
              {bot.name}
            </button>
            <span
              role="img"
              className={"status-dot shrink-0 " + statusDotClass(phase)}
              title={statusLabel(phase)}
              aria-label={statusLabel(phase)}
            />
          </div>
        </>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">
            {DESTINATION_LABEL[destination]}
          </span>
          {pageLabel && pageLabel !== DESTINATION_LABEL[destination] ? (
            <>
              <span className="text-[var(--text-3)]" aria-hidden="true">/</span>
              <span className="truncate text-[12px] text-[var(--text-2)]">{pageLabel}</span>
            </>
          ) : (
            <>
              <span className="text-[var(--text-3)]" aria-hidden="true">/</span>
              <button
                type="button"
                onClick={onOpenAgentOverview}
                title="查看当前 Bot 概览"
                className="flex min-w-0 items-center gap-1.5 truncate text-[12px] text-[var(--text-2)] hover:text-[var(--text-1)]"
              >
                <span className={"status-dot " + statusDotClass(phase)} title={statusLabel(phase)} />
                <span className="truncate">{bot.name}</span>
              </button>
            </>
          )}
        </div>
      )}

      <div
        className={
          "ml-auto flex min-w-0 items-center gap-0.5 sm:gap-1 " +
          (moreOpen ? "overflow-visible" : "overflow-x-auto sm:overflow-visible")
        }
      >
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="全局搜索"
          title="命令面板（Ctrl / ⌘ K）"
          className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] max-sm:h-9 max-sm:w-9"
        >
          <SearchIcon size={15} />
        </button>
        <button
          type="button"
          onClick={onVoiceCall}
          data-testid="open-voice-call"
          aria-label="语音通话"
          title={voiceCallReady === false ? "语音通话（未配置，点击前往设置）" : "语音通话"}
          className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] max-sm:h-9 max-sm:w-9"
        >
          <MicIcon size={15} />
        </button>
        {density === "advanced" ? (
          <>
            <button
              type="button"
              onClick={() => onOpenHistory()}
              aria-label="历史对话"
              title="历史对话"
              className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] max-sm:hidden"
            >
              <ClockIcon size={15} />
            </button>
            <span className="mx-1 h-5 w-px shrink-0 bg-[var(--hairline)]" aria-hidden="true" />
            <button
              type="button"
              onClick={onToggleBotPanel}
              aria-label="Bot 面板"
              aria-pressed={botPanelOpen}
              title="Bot 面板"
              className={
                "flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] transition-colors max-sm:hidden " +
                (botPanelOpen
                  ? "bg-[color-mix(in_srgb,var(--text-1)_8%,transparent)] text-[var(--text-1)]"
                  : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]")
              }
            >
              <ListChecksIcon size={15} />
            </button>
          </>
        ) : null}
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
              "flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] transition-colors max-sm:h-9 max-sm:w-9 " +
              (moreOpen
                ? "bg-[color-mix(in_srgb,var(--text-1)_8%,transparent)] text-[var(--text-1)]"
                : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]")
            }
          >
            <MoreIcon size={16} />
          </button>
          {moreOpen ? (
            <div
              id="app-more-menu"
              role="menu"
              aria-label="更多入口"
              className="menu-popover absolute right-0 top-full z-50 mt-1 w-48 overflow-hidden py-1"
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
              {menuItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  data-testid={item.testId}
                  onClick={() => {
                    setMoreOpen(false);
                    item.onClick();
                  }}
                  className={
                    "flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-[var(--text-2)] transition-colors hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)] " +
                    (item.mobileOnly ? "sm:hidden" : "")
                  }
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {!workspaceOpen ? (
          <button
            type="button"
            data-testid="toggle-workspace-panel"
            onClick={onToggleWorkspace}
            aria-label="打开工作区面板"
            title="右侧分屏：工作区"
            className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] max-sm:h-9 max-sm:w-9"
          >
            <PanelRightIcon size={15} />
          </button>
        ) : null}
      </div>
      {workspaceOpen ? null : (
        <>
          <span className="mx-1 h-5 w-px shrink-0 bg-[var(--hairline)]" aria-hidden="true" />
          <WindowControls />
        </>
      )}
    </header>
  );
}
