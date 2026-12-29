import { BrandMark } from "../../brand.tsx";
import {
  BookIcon,
  BotIcon,
  InboxIcon,
  LayersIcon,
  LinkIcon,
  MessageSquareIcon,
  RepeatIcon,
  SettingsIcon,
} from "../../icons.tsx";
import type { NavDestination } from "../navigation.ts";
import { NAV_DESTINATIONS } from "../navigation.ts";

const NAV_ICON: Record<NavDestination, (props: { size?: number }) => React.ReactNode> = {
  chats: (props) => <MessageSquareIcon {...props} />,
  today: (props) => <InboxIcon {...props} />,
  agents: (props) => <BotIcon {...props} />,
  connections: (props) => <LinkIcon {...props} />,
  capabilities: (props) => <LayersIcon {...props} />,
  library: (props) => <BookIcon {...props} />,
  routines: (props) => <RepeatIcon {...props} />,
  settings: (props) => <SettingsIcon {...props} />,
};

/** 合并到侧栏顶部的一级导航（横向图标条）：避免左侧同时出现两条竖栏。 */
export function NavStrip({
  destination,
  onNavigate,
  badges,
}: {
  destination: NavDestination;
  onNavigate: (destination: NavDestination) => void;
  badges?: Partial<Record<NavDestination, number>>;
}) {
  return (
    <nav
      className="flex shrink-0 items-center gap-0.5 border-b border-[var(--hairline)] px-2 py-1.5 max-md:grid max-md:grid-cols-4 max-md:gap-1"
      aria-label="主导航"
    >
      {NAV_DESTINATIONS.map((entry) => {
        const active = destination === entry.id;
        const Icon = NAV_ICON[entry.id];
        return (
          <button
            key={entry.id}
            type="button"
            data-destination={entry.id}
            aria-label={entry.label}
            aria-current={active ? "page" : undefined}
            title={`${entry.label} · ${entry.description}`}
            onClick={() => onNavigate(entry.id)}
            className={
              "relative flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] transition-colors max-md:h-auto max-md:w-full max-md:flex-col max-md:gap-0.5 max-md:px-1 max-md:py-1.5 " +
              (active
                ? "bg-[color-mix(in_srgb,var(--accent)_13%,transparent)] text-[var(--accent)]"
                : "text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]")
            }
          >
            <Icon size={15} />
            {badges?.[entry.id] ? (
              <span className="absolute -right-1 -top-1 min-w-[15px] rounded-full bg-[var(--accent)] px-1 text-center text-[9px] font-semibold leading-[15px] text-white">
                {badges[entry.id]! > 99 ? "99+" : badges[entry.id]}
              </span>
            ) : null}
            <span className="hidden text-[10px] font-medium leading-none max-md:block">
              {entry.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

/** 收起状态（设置等独立整页）：单列 52px 图标导航轨。 */
export function NavRail({
  destination,
  onNavigate,
  badges,
}: {
  destination: NavDestination;
  onNavigate: (destination: NavDestination) => void;
  badges?: Partial<Record<NavDestination, number>>;
}) {
  const primary = NAV_DESTINATIONS.filter((entry) => entry.id !== "settings");
  const settings = NAV_DESTINATIONS.find((entry) => entry.id === "settings")!;
  return (
    <nav className="nav-rail desktop-drag" aria-label="主导航">
      <div className="nav-rail-brand desktop-no-drag" title="HL Agents" aria-label="HL Agents">
        <BrandMark size={20} />
      </div>
      <div className="nav-rail-group desktop-no-drag">
        {primary.map((entry) => {
          const active = destination === entry.id;
          const Icon = NAV_ICON[entry.id];
          return (
            <button
              key={entry.id}
              type="button"
              data-destination={entry.id}
              aria-label={entry.label}
              aria-current={active ? "page" : undefined}
              title={`${entry.label} · ${entry.description}`}
              onClick={() => onNavigate(entry.id)}
              className={"nav-rail-item relative" + (active ? " is-active" : "")}
            >
              <Icon size={18} />
              {badges?.[entry.id] ? (
                <span className="absolute right-0.5 top-0.5 min-w-[15px] rounded-full bg-[var(--accent)] px-1 text-center text-[9px] font-semibold leading-[15px] text-white">
                  {badges[entry.id]! > 99 ? "99+" : badges[entry.id]}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="nav-rail-spacer" />
      <div className="nav-rail-group desktop-no-drag">
        <button
          type="button"
          data-destination={settings.id}
          aria-label={settings.label}
          aria-current={destination === "settings" ? "page" : undefined}
          title={`${settings.label} · ${settings.description}`}
          onClick={() => onNavigate("settings")}
          className={"nav-rail-item" + (destination === "settings" ? " is-active" : "")}
        >
          <SettingsIcon size={18} />
        </button>
      </div>
    </nav>
  );
}
