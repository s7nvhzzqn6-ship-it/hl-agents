export { Toggle as Switch } from "../app/ui/controls.tsx";
import type { McpToolView } from "@hl/contracts";
import { WrenchIcon } from "../icons.tsx";


export function ToolRows({ tools }: { tools: McpToolView[] }) {
  if (tools.length === 0) {
    return <div className="text-[12px] text-zinc-500">未发现工具</div>;
  }
  return (
    <div className="space-y-1">
      {tools.map((tool) => (
        <div
          key={tool.name}
          className="flex items-center gap-2 rounded-lg bg-black/[0.03] px-2.5 py-1.5"
        >
          <WrenchIcon size={11} className="shrink-0 text-zinc-400" />
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-700">
            {tool.name}
          </span>
          <span
            className={
              "shrink-0 rounded-full px-1.5 py-0.5 text-[11.5px] " +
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
      <div className="text-[11.5px] text-zinc-500">{label}</div>
      <div className="mt-0.5 truncate font-mono text-[12px] text-zinc-800" title={value}>
        {value || "—"}
      </div>
    </div>
  );
}
