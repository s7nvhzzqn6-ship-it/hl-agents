import { FileText, FolderTree, Globe, Monitor, Terminal } from "lucide-react";
import { NEW_PANEL_OPTIONS, type SidePanelKind } from "../types.ts";

function OptionIcon({ kind }: { kind: SidePanelKind }) {
  if (kind === "workspace") return <FolderTree size={16} />;
  if (kind === "artifact") return <FileText size={16} />;
  if (kind === "browser") return <Globe size={16} />;
  if (kind === "terminal") return <Terminal size={16} />;
  return <Monitor size={16} />;
}

export function NewTabPicker({
  onPick,
}: {
  onPick: (kind: SidePanelKind) => void;
}): React.JSX.Element {
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-5">
      <div className="w-full max-w-xl">
        <h2 className="text-sm font-semibold text-[var(--text-1)]">新建标签页</h2>
        <p className="mt-1 text-xs text-[var(--text-2)]">选择要在右侧边栏打开的面板</p>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {NEW_PANEL_OPTIONS.map((option) => (
            <button
              key={option.kind}
              type="button"
              aria-label={`打开${option.title}`}
              onClick={() => onPick(option.kind)}
              className="group flex items-start gap-2.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] p-3 text-left transition hover:border-[var(--accent)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
            >
              <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--surface-2)] text-[var(--text-2)] transition group-hover:text-[var(--accent)]">
                <OptionIcon kind={option.kind} />
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-medium text-[var(--text-1)]">
                  {option.title}
                </span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-[var(--text-3)]">
                  {option.description}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
