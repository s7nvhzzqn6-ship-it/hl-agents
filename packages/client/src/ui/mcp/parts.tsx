import type { McpToolView } from "@hl/protocol";
import { WrenchIcon } from "../icons.tsx";

export function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-5 w-9 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className={
          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all " +
          (checked ? "left-[18px]" : "left-0.5")
        }
      />
    </button>
  );
}

export function ToolRows({ tools }: { tools: McpToolView[] }) {
  if (tools.length === 0) {
    return <div className="text-[11px] text-zinc-500">未发现工具</div>;
  }
  return (
    <div className="space-y-1">
      {tools.map((tool) => (
        <div
          key={tool.name}
          className="flex items-center gap-2 rounded-lg bg-black/[0.03] px-2.5 py-1.5"
        >
          <WrenchIcon size={11} className="shrink-0 text-zinc-400" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700">
            {tool.name}
          </span>
          <span
            className={
              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] " +
              (tool.risk === "destructive"
                ? "bg-rose-500/10 text-rose-700"
                : "bg-black/[0.05] text-zinc-500")
            }
          >
            {tool.risk}
          </span>
        </div>
      ))}
    </div>
  );
}

export function Meta({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-black/[0.03] px-2.5 py-1.5">
      <div className="text-[10px] text-zinc-500">{label}</div>
      <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-800" title={value}>
        {value || "—"}
      </div>
    </div>
  );
}
