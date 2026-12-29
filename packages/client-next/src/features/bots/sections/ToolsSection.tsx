import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Switch,
} from "../../../ui/kit/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";
import { toolDescription, toolLabel } from "../helpers/toolLabels.ts";

const FILE_TOOLS = new Set([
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

function isMemoryTool(name: string): boolean {
  return name === "history_search" || name.startsWith("note_");
}

export function ToolsSection({ botId }: { botId: string }) {
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const [query, setQuery] = useState("");
  const settings = settingsQuery.data;

  const groups = useMemo(() => {
    if (!settings) return [];
    const all = settings.availableTools.filter((tool) => !tool.name.startsWith("mcp."));
    const term = query.trim().toLowerCase();
    const matches = (tool: { name: string; description: string }) =>
      !term ||
      tool.name.toLowerCase().includes(term) ||
      toolLabel(tool.name).toLowerCase().includes(term) ||
      toolDescription(tool.name, tool.description).toLowerCase().includes(term);
    return [
      { title: "文件与命令", tools: all.filter((tool) => FILE_TOOLS.has(tool.name)).filter(matches) },
      { title: "记忆", tools: all.filter((tool) => isMemoryTool(tool.name)).filter(matches) },
      { title: "协作与委派", tools: all.filter((tool) => tool.name.startsWith("bot_")).filter(matches) },
      { title: "电脑操作", tools: all.filter((tool) => tool.name.startsWith("computer_")).filter(matches) },
      {
        title: "扩展工具",
        tools: all
          .filter(
            (tool) =>
              !FILE_TOOLS.has(tool.name) &&
              !isMemoryTool(tool.name) &&
              !tool.name.startsWith("bot_") &&
              !tool.name.startsWith("computer_"),
          )
          .filter(matches),
      },
    ].filter((group) => group.tools.length > 0);
  }, [settings, query]);

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载工具配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载工具配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的工具配置。" />;

  const all = settings.availableTools.filter((tool) => !tool.name.startsWith("mcp."));
  const enabled = new Set(settings.enabledTools ?? settings.availableTools.map((tool) => tool.name));
  const enabledCount = all.filter((tool) => enabled.has(tool.name)).length;

  const toggleTool = (name: string, next: boolean) => {
    const current = settings.enabledTools ?? settings.availableTools.map((tool) => tool.name);
    const updated = next ? Array.from(new Set([...current, name])) : current.filter((entry) => entry !== name);
    void patch({ enabledTools: updated }, "工具设置已更新");
  };

  const setAllTools = (next: boolean) => {
    const names = all.map((tool) => tool.name);
    void patch({ enabledTools: next ? names : [] }, "工具设置已更新");
  };

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>工具</CardTitle>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
            关闭后模型无法调用该工具；MCP 工具在 MCP 页单独控制。
          </p>
        </div>
        <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">
          已启用 {enabledCount}/{all.length}
        </span>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-8">
          <div className="relative min-w-[180px] flex-1">
            <Search
              size={13}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="搜索工具"
              spellCheck={false}
              placeholder="搜索工具名或说明…"
              className="pl-8"
            />
          </div>
          <Button size="sm" variant="secondary" disabled={isPending} onClick={() => setAllTools(true)}>
            全部开启
          </Button>
          <Button size="sm" variant="secondary" disabled={isPending} onClick={() => setAllTools(false)}>
            全部关闭
          </Button>
        </div>

        {groups.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-5 text-center text-[12px] text-[var(--text-3)]">
            {all.length === 0 ? "该 Bot 暂无可配置工具。" : "无匹配工具"}
          </p>
        ) : (
          <div className="space-y-2">
            {groups.map((group) => (
              <section key={group.title} className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]">
                <div className="flex items-center justify-between px-3.5 pb-1.5 pt-2.5">
                  <span className="text-[11.5px] font-medium text-[var(--text-3)]">{group.title}</span>
                  <span className="text-[11.5px] text-[var(--text-3)]">
                    {group.tools.filter((tool) => enabled.has(tool.name)).length}/{group.tools.length}
                  </span>
                </div>
                <div className="space-y-0.5 p-1.5 pt-0">
                  {group.tools.map((tool) => (
                    <div
                      key={tool.name}
                      className="flex items-center gap-3 rounded-lg px-2 py-1.5 transition hover:bg-[var(--surface-1)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                          {toolLabel(tool.name)}
                        </div>
                        <div className="truncate text-[11.5px] text-[var(--text-3)]">
                          {toolDescription(tool.name, tool.description)}
                        </div>
                      </div>
                      <Switch
                        checked={enabled.has(tool.name)}
                        disabled={isPending}
                        aria-label={`${enabled.has(tool.name) ? "停用" : "启用"}工具 ${toolLabel(tool.name)}`}
                        onCheckedChange={(checked) => toggleTool(tool.name, checked)}
                      />
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
