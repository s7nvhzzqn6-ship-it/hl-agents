import type { BotSummary } from "@hl/contracts";
import { BotAvatar } from "../../bot-avatar.tsx";
import { XIcon } from "../../icons.tsx";
import type { SidebarController } from "../use-sidebar.ts";
import type { PageKey } from "../chunk-preload.ts";
import { NavStrip } from "./nav-rail.tsx";
import {
  CONTEXT_NAV,
  DESTINATION_LABEL,
  type ContextNavItem,
  type NavDestination,
} from "../navigation.ts";
import {
  botPresence,
  displayPhaseOf,
  presenceDotClass,
  presenceLabel,
  statusLabel,
  type Connection,
} from "../helpers.ts";

/** 非对话分区的情境侧栏：子导航 + 当前 Bot 上下文。 */
export function ContextSidebar({
  destination,
  activePage,
  sidebar,
  bot,
  connection,
  gatewayEnabled = true,
  onOpenPage,
  onNavigate,
  onOpenWorkspace,
  onOpenAgentOverview,
}: {
  destination: NavDestination;
  activePage: PageKey | null;
  sidebar: SidebarController;
  bot: BotSummary;
  connection: Connection;
  /** 本地匿名模式为 false：隐藏 Gateway / 好友 / PWA 入口 */
  gatewayEnabled?: boolean;
  onOpenPage: (page: PageKey) => void;
  onNavigate: (destination: NavDestination) => void;
  onOpenWorkspace: () => void;
  onOpenAgentOverview: (botId: string) => void;
}) {
  const gatewayOnlyIds = new Set(["friends", "gateway", "pwa"]);
  const groups = (CONTEXT_NAV[destination] ?? [])
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => gatewayEnabled || !gatewayOnlyIds.has(item.id)),
    }))
    .filter((group) => group.items.length > 0);
  const phase = displayPhaseOf(bot);
  const presence = botPresence(bot, connection);
  const { drawerOpen, closeDrawer } = sidebar;

  function openItem(item: ContextNavItem): void {
    closeDrawer();
    if (item.action === "workspace") {
      onOpenWorkspace();
      return;
    }
    if (item.page) onOpenPage(item.page);
  }

  function isActive(item: ContextNavItem): boolean {
    if (item.page) return activePage === item.page;
    if (item.action === "workspace") return false;
    return false;
  }

  return (
    <>
      {drawerOpen ? (
        <button
          type="button"
          aria-label="关闭侧栏"
          onClick={closeDrawer}
          className="fixed inset-0 z-30 bg-black/35 backdrop-blur-sm md:hidden"
        />
      ) : null}
      <aside
        className={
          "app-sidebar context-sidebar fixed inset-y-0 left-0 z-40 flex w-[min(286px,85vw)] shrink-0 flex-col border-r md:relative md:left-auto md:z-auto md:w-[244px] md:translate-x-0 " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-[150%] md:translate-x-0")
        }
        aria-label={DESTINATION_LABEL[destination] + "侧栏"}
      >
        <div className="titlebar desktop-drag flex shrink-0 items-center gap-2 border-b-0 px-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
              {DESTINATION_LABEL[destination]}
            </div>
          </div>
          <button
            type="button"
            onClick={closeDrawer}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] md:hidden"
            aria-label="关闭侧栏"
          >
            <XIcon size={16} />
          </button>
        </div>

        <NavStrip destination={destination} onNavigate={onNavigate} />

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {groups.map((group, index) => (
            <div key={group.label ?? index} className="mb-2">
              {group.label ? (
                <div className="px-2 pb-1 pt-2 text-[11px] font-medium tracking-[0.02em] text-[var(--text-3)]">
                  {group.label}
                </div>
              ) : null}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const active = isActive(item);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openItem(item)}
                      aria-current={active ? "page" : undefined}
                      title={item.description}
                      className={
                        "flex w-full items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-2 text-left transition-colors " +
                        (active
                          ? "bg-[color-mix(in_srgb,var(--text-1)_7%,transparent)] text-[var(--text-1)] shadow-[inset_2px_0_0_var(--accent)]"
                          : "text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] hover:text-[var(--text-1)]")
                      }
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] font-medium">{item.label}</span>
                        {item.description ? (
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--text-3)]">
                            {item.description}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {destination === "connections" && !gatewayEnabled ? (
            <div className="mx-2 mt-2 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-2 text-[11.5px] leading-4 text-[var(--text-3)]">
              当前为本地匿名模式：好友、私聊与手机端连接需要 Gateway 账号模式。可在桌面端「设置 → 桌面端」切回 Gateway 本机 Host 模式。
            </div>
          ) : null}
        </div>

        <div className="mt-auto border-t border-[var(--hairline)] p-3">
          <button
            type="button"
            onClick={() => {
              closeDrawer();
              onOpenAgentOverview(bot.id);
            }}
            className="flex w-full items-center gap-2.5 rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-2)]"
            title="打开当前 Bot 概览"
          >
            <div className="relative shrink-0">
              <BotAvatar
                name={bot.name}
                seed={bot.id}
                avatar={bot.avatar}
                phase={phase}
                size={30}
              />
              <span
                className={
                  "presence-ring absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full " +
                  presenceDotClass(presence)
                }
                title={presenceLabel(presence)}
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-semibold text-[var(--text-1)]">
                {bot.name}
              </div>
              <div className="truncate text-[11px] text-[var(--text-3)]">
                当前 Bot · {statusLabel(phase)}
              </div>
            </div>
          </button>
        </div>
      </aside>
    </>
  );
}
