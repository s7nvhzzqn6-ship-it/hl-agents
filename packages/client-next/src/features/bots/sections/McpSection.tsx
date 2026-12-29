import { Link } from "react-router-dom";
import { Badge, buttonVariants, Card, CardContent, CardHeader, CardTitle, EmptyState, ErrorState, LoadingState, Switch } from "../../../ui/kit/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";

function mcpServerOf(toolName: string): string {
  const rest = toolName.startsWith("mcp.") ? toolName.slice(4) : toolName;
  const index = rest.indexOf(".");
  return index >= 0 ? rest.slice(0, index) : rest;
}

function stateDot(state: string): string {
  if (state === "connected") return "bg-[var(--success)]";
  if (state === "connecting") return "bg-[var(--warning)]";
  if (state === "error") return "bg-[var(--danger)]";
  return "bg-[var(--text-3)]";
}

export function McpSection({ botId }: { botId: string }) {
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const settings = settingsQuery.data;

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载 MCP 配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载 MCP 配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的 MCP 配置。" />;

  const servers = settings.availableMcpServers ?? [];
  const enabledServers = new Set(
    (settings.enabledMcpServers as string[] | undefined) ?? servers.map((server) => server.name),
  );
  const mcpTools = (settings.availableTools ?? []).filter((tool) => tool.name.startsWith("mcp."));
  const enabledTools = new Set(settings.enabledMcpTools ?? []);
  const enabledCount = servers.filter((server) => enabledServers.has(server.name)).length;

  const toggleServer = (name: string, next: boolean) => {
    const current =
      (settings.enabledMcpServers as string[] | undefined) ?? servers.map((server) => server.name);
    const updated = next ? Array.from(new Set([...current, name])) : current.filter((entry) => entry !== name);
    void patch({ enabledMcpServers: updated }, "MCP 设置已更新");
  };

  const toggleTool = (name: string, next: boolean) => {
    const current = settings.enabledMcpTools ?? [];
    const updated = next ? Array.from(new Set([...current, name])) : current.filter((entry) => entry !== name);
    void patch({ enabledMcpTools: updated }, "MCP 工具设置已更新");
  };

  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>MCP server</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            选择该 Bot 可用的 MCP server；关闭后其工具不注入 runtime。
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span className="text-[11.5px] text-[var(--text-3)]">
            已启用 {enabledCount}/{servers.length}
          </span>
          <Link to="/mcp" className={buttonVariants({ variant: "secondary", size: "xs" })}>
            全局管理
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {servers.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-6 text-center text-[12px] text-[var(--text-3)]">
            全局没有启用中的 MCP server；在「MCP」页添加并启用后即可在此选择。
          </p>
        ) : (
          <div className="space-y-2.5">
            {servers.map((server) => {
              const on = enabledServers.has(server.name);
              const tools = mcpTools.filter((tool) => mcpServerOf(tool.name) === server.name);
              return (
                <section
                  key={server.name}
                  className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]"
                >
                  <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateDot(server.state)}`} />
                    <span className="min-w-0 truncate font-mono text-[12px] text-[var(--text-1)]">{server.name}</span>
                    <Badge tone="outline">{server.transport}</Badge>
                    <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{server.toolCount} 个工具</span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">
                      {on ? "已注入该 Bot" : "已关闭"}
                    </span>
                    <Switch
                      checked={on}
                      disabled={isPending}
                      aria-label={`${on ? "停用" : "启用"} MCP server ${server.name}`}
                      onCheckedChange={(checked) => toggleServer(server.name, checked)}
                    />
                  </div>
                  {on && tools.length > 0 ? (
                    <div className="space-y-0.5 border-t border-[var(--hairline)] p-1.5">
                      {tools.map((tool) => (
                        <div
                          key={tool.name}
                          className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-1)]"
                        >
                          <span
                            className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text-1)] sm:w-[170px] sm:flex-none"
                            title={tool.name}
                          >
                            {tool.name.slice(("mcp." + server.name + ".").length)}
                          </span>
                          <span className="hidden min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)] sm:block">
                            {tool.description}
                          </span>
                          {tool.risk === "destructive" ? <Badge tone="danger">destructive</Badge> : null}
                          <Switch
                            checked={enabledTools.has(tool.name)}
                            disabled={isPending}
                            aria-label={`${enabledTools.has(tool.name) ? "停用" : "启用"} MCP 工具 ${tool.name}`}
                            onCheckedChange={(checked) => toggleTool(tool.name, checked)}
                          />
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
        <p className="mt-3 text-[11.5px] leading-4 text-[var(--text-3)]">
          关闭 MCP server 后其工具不注入 runtime；启用后可逐项控制 MCP 工具。
        </p>
      </CardContent>
    </Card>
  );
}
