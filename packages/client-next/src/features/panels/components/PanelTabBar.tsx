import {
  FileText,
  FolderTree,
  Globe,
  Maximize2,
  Minimize2,
  Monitor,
  PanelRightClose,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { IconButton, cn } from "../../../ui/kit/index.ts";
import type { SidePanelTab, SidePanelTabKind } from "../types.ts";
import type { ReactNode } from "react";

function TabIcon({ kind, size = 14 }: { kind: SidePanelTabKind; size?: number }) {
  if (kind === "workspace") return <FolderTree size={size} />;
  if (kind === "artifact") return <FileText size={size} />;
  if (kind === "browser") return <Globe size={size} />;
  if (kind === "terminal") return <Terminal size={size} />;
  if (kind === "remote-desktop") return <Monitor size={size} />;
  return <Plus size={size} />;
}

export function PanelTabBar({
  tabs,
  activeTabId,
  maximized,
  showMaximize = true,
  onActivate,
  onCloseTab,
  onAddTab,
  onClosePanel,
  onToggleMaximized,
  windowControls,
}: {
  tabs: SidePanelTab[];
  activeTabId: string | null;
  maximized: boolean;
  showMaximize?: boolean;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  onAddTab: () => void;
  onClosePanel: () => void;
  onToggleMaximized: () => void;
  windowControls?: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-1.5">
      <div
        role="tablist"
        aria-label="右侧边栏标签"
        className="thin-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              className={cn(
                "inline-flex h-8 shrink-0 items-center rounded-md",
                active
                  ? "border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                  : "border border-transparent text-[var(--text-2)]",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={tab.title}
                title={tab.title}
                onClick={() => onActivate(tab.id)}
                className={cn(
                  "inline-flex h-full min-w-0 items-center gap-1.5 rounded-l-md pl-2 pr-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                  active
                    ? "text-[var(--text-1)]"
                    : "text-[var(--text-2)] hover:text-[var(--text-1)]",
                )}
              >
                <span className="shrink-0">
                  <TabIcon kind={tab.kind} />
                </span>
                <span className="max-w-[110px] truncate">{tab.title}</span>
              </button>
              <button
                type="button"
                aria-label={`关闭标签 ${tab.title}`}
                title={`关闭${tab.title}`}
                onClick={() => onCloseTab(tab.id)}
                className={cn(
                  "inline-flex h-full w-6 shrink-0 items-center justify-center rounded-r-md transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                  active
                    ? "text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
                    : "text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]",
                )}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          label="新建标签"
          size="sm"
          className="rounded-md"
          onClick={onAddTab}
        >
          <Plus size={15} />
        </IconButton>
        {showMaximize ? (
          <IconButton
            label={maximized ? "还原面板" : "最大化面板"}
            size="sm"
            className="rounded-md"
            onClick={onToggleMaximized}
          >
            {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </IconButton>
        ) : null}
        <IconButton
          label="关闭面板"
          tooltip="收起右侧边栏"
          size="sm"
          className="rounded-md"
          onClick={onClosePanel}
        >
          <PanelRightClose size={15} />
        </IconButton>
        {windowControls ? <span className="ml-0.5 flex items-center">{windowControls}</span> : null}
      </div>
    </div>
  );
}
