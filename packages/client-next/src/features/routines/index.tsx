import { useQuery } from "@tanstack/react-query";
import { Clock, Globe, Inbox, ListChecks, Repeat } from "lucide-react";
import type { ReactNode } from "react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  BotContextBar,
  BotSwitcher,
  EmptyState,
  ErrorState,
  HubCard,
  LoadingState,
} from "../../ui/kit/index.ts";
import { errorMessage } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

export { ScheduledPage } from "./scheduled.tsx";
export { WorkflowsPage } from "./workflows.tsx";
export { WebJobsPage } from "./webjobs.tsx";
export { InboxPage } from "./inbox.tsx";

export function RoutinesPage() {
  const {
    bots,
    activeBot,
    scopeBotId,
    setScopeBotId,
    isAllBots,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();
  const suffix = isAllBots
    ? "?bot=all"
    : scopeBotId
      ? `?bot=${encodeURIComponent(scopeBotId)}`
      : "";
  const scopeKey = scopeBotId ?? "all";
  const scopedBot = scopeBotId ? bots.find((bot) => bot.id === scopeBotId) ?? null : null;

  const scheduledQuery = useQuery({
    queryKey: ["scheduled-tasks", scopeKey],
    queryFn: () => api.scheduledTasks(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const workflowsQuery = useQuery({
    queryKey: ["workflows", scopeKey],
    queryFn: () => api.workflows(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const webJobsQuery = useQuery({
    queryKey: ["web-jobs", scopeKey],
    queryFn: () => api.webJobs(scopeBotId ? { botId: scopeBotId } : {}),
    enabled: !botsLoading,
  });
  const inboxQuery = useQuery({
    queryKey: ["inbox"],
    queryFn: () => api.inbox(),
  });

  const countText = (isLoading: boolean, value: string | null): string =>
    isLoading ? "正在统计…" : value ?? "—";

  const cards = [
    {
      to: `/scheduled${suffix}`,
      title: "定时任务",
      description: "按时间计划自动执行提示词任务，查看下次执行时间与最近运行结果。",
      icon: <Clock size={18} />,
      meta: countText(
        scheduledQuery.isLoading,
        scheduledQuery.data ? `${scheduledQuery.data.tasks.length} 个任务` : null,
      ),
    },
    {
      to: `/workflows${suffix}`,
      title: "工作流",
      description: "编排多步骤流程，串联 Bot 步骤、条件分支、审批节点与通知。",
      icon: <ListChecks size={18} />,
      meta: countText(
        workflowsQuery.isLoading,
        workflowsQuery.data ? `${workflowsQuery.data.workflows.length} 个工作流` : null,
      ),
    },
    {
      to: `/webjobs${suffix}`,
      title: "网页任务",
      description: "多步骤网页操作持久化记录步骤、检查点与人工接管状态。",
      icon: <Globe size={18} />,
      meta: countText(
        webJobsQuery.isLoading,
        webJobsQuery.data ? `${webJobsQuery.data.jobs.length} 个任务` : null,
      ),
    },
    {
      to: "/inbox",
      title: "收件箱",
      description: "查看主动建议、待处理回复与失败提醒。",
      icon: <Inbox size={18} />,
      meta: countText(
        inboxQuery.isLoading,
        inboxQuery.data ? `${inboxQuery.data.unreadTotal} 条未读` : null,
      ),
    },
  ];

  const statError =
    scheduledQuery.error ?? workflowsQuery.error ?? webJobsQuery.error ?? inboxQuery.error;
  const retryStats = () => {
    void scheduledQuery.refetch();
    void workflowsQuery.refetch();
    void webJobsQuery.refetch();
    void inboxQuery.refetch();
  };

  let content: ReactNode;
  if (botsLoading) {
    content = <LoadingState label="正在加载助理…" />;
  } else if (botsError) {
    content = (
      <ErrorState
        title="无法加载助理"
        message={errorMessage(botsError)}
        onRetry={() => void refetchBots()}
      />
    );
  } else if (bots.length === 0) {
    content = (
      <EmptyState
        icon={<Repeat size={20} />}
        title="还没有可用的助理"
        description="请先到「我的助理」创建或启用一个助理，再配置自动任务。"
      />
    );
  } else {
    content = (
      <>
        {scopedBot ? (
          <BotContextBar
            bot={scopedBot}
            badges={
              <>
                <Badge tone="neutral">
                  {scopedBot.primary || scopedBot.id === "main"
                    ? "主助理"
                    : scopedBot.group?.trim() || "未分组"}
                </Badge>
                <Badge tone={scopedBot.status === "active" ? "success" : "neutral"}>
                  {scopedBot.status === "active"
                    ? "活跃"
                    : scopedBot.status === "paused"
                      ? "暂停"
                      : "已归档"}
                </Badge>
              </>
            }
            subtitle="默认跟随最近打开的对话助理；收件箱汇总所有助理的消息。"
          />
        ) : (
          <BotContextBar
            title="全部助理"
            leading={<Repeat size={14} />}
            badges={<Badge tone="outline">{bots.length} 个助理</Badge>}
            subtitle={`汇总所有助理的定时任务、工作流与网页任务；新建任务默认归属 ${activeBot?.name ?? "当前助理"}。`}
          />
        )}

        {statError ? (
          <div className="mb-4">
            <ErrorState
              title="部分统计加载失败"
              message={errorMessage(statError)}
              onRetry={retryStats}
            />
          </div>
        ) : null}

        <div className="grid gap-3 mobile:gap-2 sm:grid-cols-2">
          {cards.map((card) => (
            <HubCard
              key={card.to}
              to={card.to}
              icon={card.icon}
              title={card.title}
              description={card.description}
              meta={card.meta}
            />
          ))}
        </div>
      </>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Repeat size={16} className="text-[var(--text-2)]" />}
          title="自动任务"
          subtitle="把重复的事交给自动任务：定时执行、工作流、网页任务与收件箱"
          actions={
            bots.length > 0 ? (
              <BotSwitcher
                bots={bots}
                activeBotId={scopeBotId}
                includeAll
                onChange={(value) => setScopeBotId(value === "all" ? null : value)}
              />
            ) : undefined
          }
          mobileActions={
            bots.length > 0 ? (
              <BotSwitcher
                bots={bots}
                activeBotId={scopeBotId}
                includeAll
                onChange={(value) => setScopeBotId(value === "all" ? null : value)}
              />
            ) : undefined
          }
        />
      }
    >
      <div data-testid="routines-hub">{content}</div>
    </PageLayout>
  );
}
