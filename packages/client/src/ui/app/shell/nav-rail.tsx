import { BrandMark } from "../../brand.tsx";
import {
  BookIcon,
  BotIcon,
  LayersIcon,
  LinkIcon,
  MessageSquareIcon,
  RepeatIcon,
  SettingsIcon,
  SparkleIcon,
} from "../../icons.tsx";
import type { NavDestination } from "../navigation.ts";
import { NAV_DESTINATIONS } from "../navigation.ts";

const NAV_ICON: Record<NavDestination, (props: { size?: number }) => React.ReactNode> = {
  chats: (props) => <MessageSquareIcon {...props} />,
  assistant: (props) => <SparkleIcon {...props} />,
  agents: (props) => <BotIcon {...props} />,
  connections: (props) => <LinkIcon {...props} />,
  capabilities: (props) => <LayersIcon {...props} />,
  library: (props) => <BookIcon {...props} />,
  routines: (props) => <RepeatIcon {...props} />,
  settings: (props) => <SettingsIcon {...props} />,
};

/** Hermes 式最左侧单导航轨：固定 52px，仅图标 + tooltip，设置固定在底部。 */
export function NavRail({
  destination,
  onNavigate,
}: {
  destination: NavDestination;
  onNavigate: (destination: NavDestination) => void;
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
              className={"nav-rail-item" + (active ? " is-active" : "")}
            >
              <Icon size={18} />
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
