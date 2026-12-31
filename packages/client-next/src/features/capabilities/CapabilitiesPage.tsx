import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowRight, FileText, Layers, Link2, Plug, Puzzle, RefreshCw, Wrench } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  BotContextBar,
  BotSwitcher,
  Button,
  HubCard,
  Spinner,
} from "../../ui/kit/index.ts";
import { useActiveBot } from "./shared.tsx";

function hubMeta(loading: boolean, error: boolean, value: string): ReactNode {
  if (loading) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Spinner size={12} />
        正在统计…
      </span>
    );
  }
  if (error) return <Badge tone="warning">暂时不可用</Badge>;
  return value;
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
          title="技能"
          subtitle="管理助手可以调用的技能、工具、连接器、插件与模板。"
          actions={
            <>
              <BotSwitcher bots={bots} activeBotId={botId ?? null} onChange={setBotId} />
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} />}
                onClick={refreshAll}
                aria-label="刷新技能概览"
                title="刷新技能概览"
              >
                <span className="hidden sm:inline">刷新</span>
              </Button>
            </>
          }
          mobileActions={
            <>
              <BotSwitcher bots={bots} activeBotId={botId ?? null} onChange={setBotId} />
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} />}
                onClick={refreshAll}
                aria-label="刷新技能概览"
                title="刷新技能概览"
              >
                刷新
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="capabilities-hub">
        <BotContextBar
          bot={bot}
          badges={
            bot ? (
              <>
                <Badge tone="neutral">
                  {bot.primary || bot.id === "main" ? "主 Bot" : bot.group?.trim() || "未分组"}
                </Badge>
                <Badge tone={bot.status === "active" ? "success" : "neutral"}>
                  {bot.status === "active" ? "活跃" : bot.status === "paused" ? "暂停" : "已归档"}
                </Badge>
              </>
            ) : undefined
          }
          subtitle="技能与工具全局安装；每个助理具体启用哪些工具、技能、MCP 与连接器，在助理设置中调整。"
          action={
            botId ? (
              <Link
                to={`/agents/${encodeURIComponent(botId)}`}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-2)] transition hover:border-[var(--hairline-strong)] hover:text-[var(--text-1)]"
              >
                助理设置
                <ArrowRight size={12} />
              </Link>
            ) : undefined
          }
        />
        <div className="grid gap-3 mobile:gap-2 sm:grid-cols-2">
          <HubCard
            to={`/skills${querySuffix}`}
            icon={<Wrench size={16} />}
            title="技能库"
            description="安装、更新技能库，管理本地扫描目录与助理启用状态。"
            meta={hubMeta(skillsQuery.isLoading, skillsQuery.isError, skillMeta)}
          />
          <HubCard
            to={`/mcp${querySuffix}`}
            icon={<Plug size={16} />}
            title="MCP"
            description="管理 MCP server 连接、预设、导入与可用工具。"
            meta={hubMeta(mcpQuery.isLoading, mcpQuery.isError, mcpMeta)}
          />
          <HubCard
            to={`/connectors${querySuffix}`}
            icon={<Link2 size={16} />}
            title="连接器"
            description="管理外部服务连接、本地扫描目录、信任状态与助理授权。"
            meta={hubMeta(connectorsQuery.isLoading, connectorsQuery.isError, connectorMeta)}
          />
          <HubCard
            to={`/plugins${querySuffix}`}
            icon={<Puzzle size={16} />}
            title="插件"
            description="浏览、安装和启用运行时插件，扩展助手能力。"
            meta={hubMeta(pluginsQuery.isLoading, pluginsQuery.isError, pluginMeta)}
          />
          <HubCard
            to={`/templates${querySuffix}`}
            icon={<FileText size={16} />}
            title="模板"
            description="管理助理模板与部署模板，把成熟配置复用到新助理。"
            meta={hubMeta(templateBusy, templateError, templateMeta)}
          />
        </div>
      </div>
    </PageLayout>
  );
}
