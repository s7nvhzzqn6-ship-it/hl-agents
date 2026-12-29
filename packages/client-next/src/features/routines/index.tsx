import { useQuery } from "@tanstack/react-query";
import { Clock, Globe, Inbox, ListChecks, Repeat } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Avatar,
  Badge,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { errorMessage } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

export { ScheduledPage } from "./scheduled.tsx";
export { WorkflowsPage } from "./workflows.tsx";
export { WebJobsPage } from "./webjobs.tsx";
export { InboxPage } from "./inbox.tsx";

interface OverviewCard {
  to: string;
  title: string;
  description: string;
  icon: ReactNode;
  count: string;
}

export function RoutinesPage() {
  const [searchParams] = useSearchParams();
  const botParam = searchParams.get("bot");
  const suffix = botParam ? `?bot=${encodeURIComponent(botParam)}` : "";
  const {
    activeBot,
    activeBotId,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();

  const scheduledQuery = useQuery({
    queryKey: ["scheduled-tasks", activeBotId],
    queryFn: () => api.scheduledTasks(activeBotId ?? undefined),
    enabled: Boolean(activeBotId),
  });
  const workflowsQuery = useQuery({
    queryKey: ["workflows", activeBotId],
    queryFn: () => api.workflows(activeBotId ?? undefined),
    enabled: Boolean(activeBotId),
  });
  const webJobsQuery = useQuery({
    queryKey: ["web-jobs", activeBotId],
    queryFn: () => api.webJobs(activeBotId ? { botId: activeBotId } : {}),
    enabled: Boolean(activeBotId),
  });
  const inboxQuery = useQuery({
    queryKey: ["inbox"],
    queryFn: () => api.inbox(),
  });

  const countText = (
    isLoading: boolean,
    value: string | null,
  ): string => (isLoading ? "…" : value ?? "—");

  const cards: OverviewCard[] = [
    {
      to: `/scheduled${suffix}`,
      title: "定时任务",
      description: "按时间计划自动执行提示词任务，查看下次执行时间与最近运行结果。",
      icon: <Clock size={18} />,
      count: countText(
        scheduledQuery.isLoading,
        scheduledQuery.data ? `${scheduledQuery.data.tasks.length} 个任务` : null,
      ),
    },
    {
      to: `/workflows${suffix}`,
      title: "工作流",
      description: "编排多步骤流程，串联 Bot 步骤、条件分支、审批节点与通知。",
      icon: <ListChecks size={18} />,
      count: countText(
        workflowsQuery.isLoading,
        workflowsQuery.data ? `${workflowsQuery.data.workflows.length} 个工作流` : null,
      ),
    },
    {
      to: `/webjobs${suffix}`,
      title: "网页任务",
      description: "多步骤网页操作持久化记录步骤、检查点与人工接管状态。",
      icon: <Globe size={18} />,
      count: countText(
        webJobsQuery.isLoading,
        webJobsQuery.data ? `${webJobsQuery.data.jobs.length} 个任务` : null,
      ),
    },
    {
      to: "/inbox",
      title: "收件箱",
      description: "查看主动建议、待处理回复与失败提醒。",
      icon: <Inbox size={18} />,
      count: countText(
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
    content = <LoadingState label="正在加载 Bot…" />;
  } else if (botsError) {
    content = (
      <ErrorState
        title="无法加载 Bot"
        message={errorMessage(botsError)}
        onRetry={() => void refetchBots()}
      />
    );
  } else {
    content = (
      <div className="space-y-4">
        {activeBot ? (
          <Card className="flex flex-wrap items-center gap-3 p-4">
            <Avatar name={activeBot.name} seed={activeBot.id} size={36} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="min-w-0 max-w-full truncate text-[13px] font-semibold text-[var(--text-1)]">
                  {activeBot.name}
                </span>
                <Badge tone={activeBot.status === "active" ? "success" : "neutral"}>
                  {activeBot.status === "active" ? "活跃" : activeBot.status}
                </Badge>
              </div>
              <p className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
                定时任务、工作流与网页任务默认归属当前 Bot；收件箱汇总所有 Bot 的消息。
              </p>
            </div>
          </Card>
        ) : (
          <EmptyState
            icon={<Repeat size={20} />}
            title="还没有可用的 Bot"
            description="请先到「助理团队」创建或启用一个 Bot，再配置例行任务。"
          />
        )}

        {statError ? (
          <ErrorState
            title="部分统计加载失败"
            message={errorMessage(statError)}
            onRetry={retryStats}
          />
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          {cards.map((card) => (
            <Link
              key={card.to}
              to={card.to}
              className="group block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
            >
              <Card className="flex h-full flex-col gap-3 p-4 transition group-hover:border-[var(--hairline-strong)] group-hover:shadow-[var(--shadow-2)]">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--surface-2)] text-[var(--text-2)]">
                    {card.icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-[13.5px] font-semibold text-[var(--text-1)]">
                        {card.title}
                      </h2>
                      <Badge tone="outline">{card.count}</Badge>
                    </div>
                    <p className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">
                      {card.description}
                    </p>
                  </div>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      </div>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Repeat size={16} className="text-[var(--text-2)]" />}
          title="例行任务"
          subtitle="把重复工作交给定时任务、工作流、网页任务与收件箱"
        />
      }
    >
      <div data-testid="routines-hub">{content}</div>
    </PageLayout>
  );
}
