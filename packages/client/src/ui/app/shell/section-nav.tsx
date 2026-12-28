import type { PageKey } from "../chunk-preload.ts";
import { CONTEXT_NAV, type NavDestination } from "../navigation.ts";

const GATEWAY_ONLY_IDS = new Set(["friends", "gateway", "pwa"]);

/**
 * 分区内的二级导航条：横向铺在主内容顶部。
 * 取代旧的情境侧栏，保证左侧 Bot 侧栏在切换分区时保持稳定不变。
 */
export function SectionNav({
  destination,
  activePage,
  gatewayEnabled,
  onOpenPage,
  onOpenWorkspace,
}: {
  destination: NavDestination;
  activePage: PageKey | null;
  gatewayEnabled: boolean;
  onOpenPage: (page: PageKey) => void;
  onOpenWorkspace: () => void;
}) {
  const groups = CONTEXT_NAV[destination] ?? [];
  const items = groups
    .flatMap((group) => group.items)
    .filter((item) => gatewayEnabled || !GATEWAY_ONLY_IDS.has(item.id));
  if (items.length === 0) return null;
  return (
    <nav
      aria-label="分区导航"
      className="section-nav flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-1.5 sm:px-5"
    >
      {items.map((item) => {
        const active = item.page ? activePage === item.page : false;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={active ? "page" : undefined}
            title={item.description}
            onClick={() => {
              if (item.action === "workspace") {
                onOpenWorkspace();
                return;
              }
              if (item.page) onOpenPage(item.page);
            }}
            className={
              "inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--radius-md)] px-2.5 text-[12px] font-medium transition-colors " +
              (active
                ? "bg-[color-mix(in_srgb,var(--accent)_13%,transparent)] text-[var(--accent)]"
                : "text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]")
            }
          >
            {item.label}
          </button>
        );
      })}
      {destination === "connections" && !gatewayEnabled ? (
        <span className="ml-auto shrink-0 px-2 text-[11.5px] text-[var(--text-3)]">
          本地匿名模式：好友与私聊需要切回 Gateway 账号模式
        </span>
      ) : null}
    </nav>
  );
}
