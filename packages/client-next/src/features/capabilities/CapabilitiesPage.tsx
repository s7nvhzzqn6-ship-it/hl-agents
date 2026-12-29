import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, FileText, Layers, Link2, Plug, Puzzle, RefreshCw, Sparkles, Wrench } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Spinner } from "../../ui/kit/index.ts";
import { ActiveBotBanner, useActiveBot } from "./shared.tsx";

function HubCard({
  to,
  icon,
  title,
  description,
  meta,
  loading,
  error,
}: {
  to: string;
  icon: ReactNode;
  title: string;
  description: string;
  meta: string;
  loading: boolean;
  error: boolean;
}) {
  return (
    <Link
      to={to}
      className="group block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
    >
      <Card className="flex h-full flex-col transition group-hover:border-[var(--hairline-strong)] group-hover:bg-[var(--surface-2)]">
        <CardHeader className="border-b-0 pb-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--accent)]">
              {icon}
            </span>
            <CardTitle className="min-w-0 flex-1 truncate text-[13.5px]">{title}</CardTitle>
          </div>
          <ChevronRight size={15} className="text-[var(--text-3)] transition group-hover:text-[var(--text-1)]" />
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 pt-0">
          <div className="flex min-h-5 items-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
            {loading ? (
              <>
                <Spinner size={12} />
                正在统计…
              </>
            ) : error ? (
              <Badge tone="warning">暂时不可用</Badge>
            ) : (
              <span className="truncate">{meta}</span>
            )}
          </div>
          <p className="text-[12px] leading-5 text-[var(--text-3)]">{description}</p>
        </CardContent>
      </Card>
    </Link>
  );
}

export function CapabilitiesPage() {
  const queryClient = useQueryClient();
  const { bots, bot, botId, setBotId, querySuffix } = useActiveBot();

  const skillsQuery = useQuery({
    queryKey: ["capabilities", "skills", botId ?? "none"],
    queryFn: () => api.skills(),
  });
  const mcpQuery = useQuery({
    queryKey: ["capabilities", "mcp"],
    queryFn: () => api.mcpList(),
  });
  const connectorsQuery = useQuery({
    queryKey: ["capabilities", "connectors"],
    queryFn: () => api.connectors(),
  });
  const pluginsQuery = useQuery({
    queryKey: ["capabilities", "plugins"],
    queryFn: () => api.pluginList(),
  });
  const botTemplatesQuery = useQuery({
    queryKey: ["capabilities", "bot-templates"],
    queryFn: () => api.botTemplates(),
  });
  const deployTemplatesQuery = useQuery({
    queryKey: ["capabilities", "remote-bot-templates"],
    queryFn: () => api.remoteBotTemplates(),
  });

  const skills = skillsQuery.data;
  const skillMeta = skills
    ? `${skills.windows.skills.length} 个` +
      (skills.wslSupported ? ` · WSL ${skills.wsl.skills.length}` : "") +
      (skills.remoteSupported ? ` · 远端 ${skills.remote.skills.length}` : "")
    : "";
  const servers = mcpQuery.data?.servers ?? [];
  const mcpMeta = `${servers.length} 个 · ${servers.filter((server) => server.state === "connected").length} 已连接`;
  const connectors = connectorsQuery.data?.connectors ?? [];
  const connectorMeta = `${connectors.length} 个 · ${connectors.filter((item) => item.enabled).length} 已启用`;
  const plugins = pluginsQuery.data?.plugins ?? [];
  const pluginMeta = `${plugins.length} 个 · ${plugins.filter((item) => item.trusted).length} 已信任`;
  const botTemplates = botTemplatesQuery.data?.templates ?? [];
  const deployTemplates = deployTemplatesQuery.data?.templates ?? [];
  const templateMeta = `Bot ${botTemplates.length} 个 · 部署 ${deployTemplates.length} 个`;
  const templateBusy = botTemplatesQuery.isLoading || deployTemplatesQuery.isLoading;
  const templateError = botTemplatesQuery.isError || deployTemplatesQuery.isError;

  const refreshAll = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["capabilities"] });
  };

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Layers size={16} />}
          title="能力"
          subtitle="管理这个工作台可以调用的技能、MCP、连接器、插件与模板。"
          actions={
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={13} />}
              onClick={refreshAll}
              aria-label="刷新能力概览"
              title="刷新能力概览"
            >
              <span className="hidden sm:inline">刷新</span>
            </Button>
          }
        />
      }
    >
      <div data-testid="capabilities-hub" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="能力库为全局安装；每个 Bot 具体启用哪些工具、技能、MCP 与连接器，在助理设置里调整。"
        />

        <div className="grid gap-3 sm:grid-cols-2">
          <HubCard
            to={`/skills${querySuffix}`}
            icon={<Wrench size={16} />}
            title="Skills"
            description="安装、更新技能库，管理本地扫描目录与 Bot 启用状态。"
            meta={skillMeta}
            loading={skillsQuery.isLoading}
            error={skillsQuery.isError}
          />
          <HubCard
            to={`/mcp${querySuffix}`}
            icon={<Plug size={16} />}
            title="MCP"
            description="管理 MCP server 连接、预设、导入与可用工具。"
            meta={mcpMeta}
            loading={mcpQuery.isLoading}
            error={mcpQuery.isError}
          />
          <HubCard
            to={`/connectors${querySuffix}`}
            icon={<Link2 size={16} />}
            title="连接器"
            description="管理外部服务连接、本地扫描目录、信任状态与 Bot 授权。"
            meta={connectorMeta}
            loading={connectorsQuery.isLoading}
            error={connectorsQuery.isError}
          />
          <HubCard
            to={`/plugins${querySuffix}`}
            icon={<Puzzle size={16} />}
            title="插件"
            description="浏览、安装和启用运行时插件，扩展工作台工具能力。"
            meta={pluginMeta}
            loading={pluginsQuery.isLoading}
            error={pluginsQuery.isError}
          />
          <HubCard
            to={`/templates${querySuffix}`}
            icon={<FileText size={16} />}
            title="模板"
            description="管理 Bot 模板与部署模板，把成熟配置复用到新 Bot。"
            meta={templateMeta}
            loading={templateBusy}
            error={templateError}
          />
          <Card className="flex h-full flex-col border-dashed bg-transparent shadow-none">
            <CardHeader className="border-b-0 pb-2">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-3)]">
                  <Sparkles size={16} />
                </span>
                <CardTitle className="text-[13.5px]">按 Bot 生效</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-0">
              <p className="text-[12px] leading-5 text-[var(--text-3)]">
                当前 Bot 可用的工具与能力开关可在
                {botId ? (
                  <Link
                    to={`/agents/${encodeURIComponent(botId)}`}
                    className="mx-1 text-[var(--link)] underline-offset-2 hover:underline"
                  >
                    助理设置
                  </Link>
                ) : (
                  <span className="mx-1 text-[var(--text-2)]">助理设置</span>
                )}
                中调整。
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </PageLayout>
  );
}
