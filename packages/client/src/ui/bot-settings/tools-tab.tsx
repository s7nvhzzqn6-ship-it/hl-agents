import type { BotSettingsView } from "@hl/contracts";
import { Toggle } from "../dialog-shell.tsx";
import { toolDescription, toolLabel } from "./tool-labels.ts";

/** 工具开关：按用途分组，过滤掉 MCP 工具（由 MCP 页单独管理） */
export function ToolsTab({
  view,
  saving,
  query,
  onQuery,
  onAllTools,
  onToggle,
}: {
  view: BotSettingsView | null;
  saving: boolean;
  query: string;
  onQuery: (value: string) => void;
  onAllTools: (enabled: boolean) => void;
  onToggle: (name: string, enabled: boolean) => void;
}) {
  return (
  <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <input
        value={query}
        aria-label="搜索工具"
        onChange={(event) => onQuery(event.target.value)}
        spellCheck={false}
        placeholder="搜索工具名或说明…"
        className="h-9 min-w-[180px] flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
      />
      <button
        type="button"
        onClick={() => onAllTools(true)}
        disabled={saving || !view}
        className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
      >
        全部开启
      </button>
      <button
        type="button"
        onClick={() => onAllTools(false)}
        disabled={saving || !view}
        className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
      >
        全部关闭
      </button>
    </div>

    {(() => {
      const all = (view?.availableTools ?? []).filter(
        (tool) => !tool.name.startsWith("mcp."),
      );
      const enabledNames = new Set(view?.enabledTools ?? all.map((tool) => tool.name));
      const enabledCount = all.filter((tool) => enabledNames.has(tool.name)).length;
      const term = query.trim().toLowerCase();
      const matches = (tool: { name: string; description: string }): boolean =>
        !term ||
        tool.name.toLowerCase().includes(term) ||
        toolLabel(tool.name).includes(term) ||
        toolDescription(tool.name, tool.description).includes(term);
      const fileTools = new Set([
        "read",
        "write",
        "edit",
        "bash",
        "http_request",
        "browser",
        "web_search",
        "workspace_search",
        "image_generate",
      ]);
      const isMemoryTool = (name: string): boolean =>
        name === "history_search" || name.startsWith("note_");
      const isComputerTool = (name: string): boolean => name.startsWith("computer_");
      const groups = [
        {
          title: "文件与命令",
          tools: all.filter((tool) => fileTools.has(tool.name)).filter(matches),
        },
        {
          title: "记忆",
          tools: all.filter((tool) => isMemoryTool(tool.name)).filter(matches),
        },
        {
          title: "协作与委派",
          tools: all.filter((tool) => tool.name.startsWith("bot_")).filter(matches),
        },
        {
          title: "电脑操作",
          tools: all.filter((tool) => isComputerTool(tool.name)).filter(matches),
        },
        {
          title: "扩展工具",
          tools: all
            .filter(
              (tool) =>
                !fileTools.has(tool.name) &&
                !isMemoryTool(tool.name) &&
                !tool.name.startsWith("bot_") &&
                !isComputerTool(tool.name),
            )
            .filter(matches),
        },
      ];
      return (
        <>
          <div className="flex items-center justify-between px-0.5 text-[12px] text-zinc-500">
            <span>
              已启用 {enabledCount} / {all.length}
            </span>
            <span>关闭后模型无法调用该工具</span>
          </div>

          {groups.every((group) => group.tools.length === 0) ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-4 text-center text-[12px] text-zinc-500">
              无匹配工具
            </p>
          ) : null}
          {groups.filter((group) => group.tools.length > 0).map((group) => (
            <section key={group.title} className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="flex items-center justify-between px-3.5 pb-1.5 pt-2.5">
                <span className="text-[11.5px] font-medium text-zinc-500">
                  {group.title}
                </span>
                <span className="text-[11.5px] text-zinc-500">
                  {group.tools.filter((tool) => enabledNames.has(tool.name)).length}/
                  {group.tools.length}
                </span>
              </div>
              <div className="p-1.5 pt-0">
                {group.tools.map((tool) => (
                  <div
                    key={tool.name}
                    className="flex h-9 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                  >
                    <span className="w-[104px] shrink-0 truncate text-[13px] text-zinc-900">
                      {toolLabel(tool.name)}
                    </span>
                    <span className="hidden min-w-0 flex-1 truncate text-[12px] text-zinc-500 sm:block">
                      {toolDescription(tool.name, tool.description)}
                    </span>
                    <Toggle
                      checked={enabledNames.has(tool.name)}
                      disabled={saving || !view}
                      label={toolLabel(tool.name)}
                      onChange={(next) => onToggle(tool.name, next)}
                    />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </>
      );
    })()}
  </div>
  );
}
