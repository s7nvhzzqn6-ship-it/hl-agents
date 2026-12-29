import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Clock, MessageSquare } from "lucide-react";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  buttonVariants,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { BotStatusBadge, errorMessage, formatRelativeTime } from "./shared.tsx";
import { useBotQuery, useBotSettingsQuery } from "./hooks/useBotData.ts";
import { visibleTabKeys } from "./helpers/botHelpers.ts";
import { OverviewSection } from "./sections/OverviewSection.tsx";
import { IdentitySection } from "./sections/IdentitySection.tsx";
import { PromptSection } from "./sections/PromptSection.tsx";
import { ToolsSection } from "./sections/ToolsSection.tsx";
import { SkillsSection } from "./sections/SkillsSection.tsx";
import { McpSection } from "./sections/McpSection.tsx";
import { ConnectorsSection } from "./sections/ConnectorsSection.tsx";
import { CodeAgentSection } from "./sections/CodeAgentSection.tsx";
import { LearningSection } from "./sections/LearningSection.tsx";
import { DeploymentSection } from "./sections/DeploymentSection.tsx";
import { CheckpointsSection } from "./sections/CheckpointsSection.tsx";
import { TemplatesSection } from "./sections/TemplatesSection.tsx";
import { DangerSection } from "./sections/DangerSection.tsx";

const TABS = [
  { key: "overview", label: "概览" },
  { key: "identity", label: "身份与工作区" },
  { key: "prompt", label: "模型与提示词" },
  { key: "tools", label: "工具" },
  { key: "skills", label: "Skills" },
  { key: "mcp", label: "MCP" },
  { key: "connectors", label: "连接器" },
  { key: "codeAgent", label: "编码助手" },
  { key: "learning", label: "自学习" },
  { key: "deployment", label: "部署与远端" },
  { key: "checkpoints", label: "检查点" },
  { key: "templates", label: "模板" },
  { key: "danger", label: "危险操作" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

function isTabKey(value: string): value is TabKey {
  return TABS.some((tab) => tab.key === value);
}

export function AgentDetailPage() {
  const params = useParams<{ botId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const botId = params.botId ?? "";
  const requestedTab = searchParams.get("tab");
  const [tab, setTab] = useState<TabKey>(requestedTab && isTabKey(requestedTab) ? requestedTab : "overview");

  const botQuery = useBotQuery(botId);
  const settingsQuery = useBotSettingsQuery(botId);
  const bot = botQuery.data;
  const settings = settingsQuery.data;

  const header = (
    <PageHeader
      leading={
        <IconButton label="返回助理团队" tooltip="返回助理团队" onClick={() => navigate("/agents")}>
          <ArrowLeft size={16} />
        </IconButton>
      }
      title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{bot?.name ?? "助理配置"}</span></span>}
      subtitle={
        bot
          ? bot.purpose?.trim() ||
            (bot.primary || bot.id === "main"
              ? "主 Bot · 日常助理"
              : bot.group?.trim()
                ? `分组：${bot.group}`
                : "独立 Agent")
          : botQuery.isLoading
            ? "正在加载…"
            : undefined
      }
      badges={bot ? <BotStatusBadge bot={bot} /> : undefined}
      actions={
        bot ? (
          <Link
            to={`/chats?bot=${encodeURIComponent(bot.id)}`}
            className={`${buttonVariants({ variant: "primary", size: "sm" })} min-h-9 sm:min-h-8`}
            aria-label="与助理对话"
            title="与助理对话"
          >
            <MessageSquare size={13} />
            <span className="hidden sm:inline">对话</span>
          </Link>
        ) : undefined
      }
    />
  );

  if (!botId || botQuery.isLoading) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载助理信息…" />
      </PageLayout>
    );
  }

  if (botQuery.isError) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="加载助理信息失败"
          message={errorMessage(botQuery.error)}
          onRetry={() => void botQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!bot) {
    return (
      <PageLayout header={header}>
        <EmptyState
          title="未找到该 Bot"
          description="它可能已被删除或归档。"
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              返回助理团队
            </Button>
          }
        />
      </PageLayout>
    );
  }

  const restricted = visibleTabKeys(settings?.ui);
  const visibleTabs = restricted ? TABS.filter((item) => restricted.has(item.key)) : TABS;
  const activeTab = visibleTabs.some((item) => item.key === tab)
    ? tab
    : (visibleTabs[0]?.key ?? "overview");

  return (
    <PageLayout header={header}>
      <Tabs value={activeTab} onValueChange={(value) => setTab(value as TabKey)} className="space-y-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="thin-scroll max-w-full min-w-0 overflow-x-auto overscroll-x-contain pb-1">
            <TabsList className="h-auto w-max flex-nowrap" aria-label="助理配置分区">
              {visibleTabs.map((item) => (
                <TabsTrigger
                  key={item.key}
                  value={item.key}
                  className="min-h-9 shrink-0 whitespace-nowrap px-3 sm:min-h-7 sm:px-2.5"
                >
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
            <Clock size={12} />
            最近活跃 {formatRelativeTime(bot.lastActiveAt)}
          </div>
        </div>

        <TabsContent value="overview">
          <OverviewSection bot={bot} settings={settings} />
        </TabsContent>
        <TabsContent value="identity">
          <IdentitySection botId={botId} />
        </TabsContent>
        <TabsContent value="prompt">
          <PromptSection botId={botId} />
        </TabsContent>
        <TabsContent value="tools">
          <ToolsSection botId={botId} />
        </TabsContent>
        <TabsContent value="skills">
          <SkillsSection botId={botId} />
        </TabsContent>
        <TabsContent value="mcp">
          <McpSection botId={botId} />
        </TabsContent>
        <TabsContent value="connectors">
          <ConnectorsSection botId={botId} />
        </TabsContent>
        <TabsContent value="codeAgent">
          <CodeAgentSection botId={botId} />
        </TabsContent>
        <TabsContent value="learning">
          <LearningSection botId={botId} models={settings?.models ?? []} />
        </TabsContent>
        <TabsContent value="deployment">
          <DeploymentSection bot={bot} />
        </TabsContent>
        <TabsContent value="checkpoints">
          <CheckpointsSection botId={botId} />
        </TabsContent>
        <TabsContent value="templates">
          <TemplatesSection botId={botId} botName={bot.name} />
        </TabsContent>
        <TabsContent value="danger">
          <DangerSection bot={bot} />
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}
