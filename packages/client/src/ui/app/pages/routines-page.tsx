import type { BotSummary } from "@hl/contracts";
import type { PageKey } from "../chunk-preload.ts";
import { ClockIcon, InboxIcon, ListChecksIcon, RepeatIcon } from "../../icons.tsx";
import { TaskCenterPanel } from "../../task-center-panel.tsx";
import { PageHeader } from "../primitives.tsx";
import { Card, PageContent } from "../ui/controls.tsx";
import { CurrentBotBanner, HubCard } from "./page-kit.tsx";

export function RoutinesPage({
  bot,
  tasksVersion,
  onOpenPage,
  onOpenAgentOverview,
  onOpenBot,
}: {
  bot: BotSummary;
  tasksVersion: number;
  onOpenPage: (page: PageKey) => void;
  onOpenAgentOverview: (botId: string) => void;
  onOpenBot: (botId: string) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="routines-hub">
      <PageHeader
        icon={<RepeatIcon size={16} />}
        title="例行任务"
        subtitle="把重复工作交给定时任务、工作流和任务中心。"
      />
      <PageContent>
        <CurrentBotBanner
          bot={bot}
          hint="定时任务与工作流默认归属当前 Bot；任务中心汇总所有 Bot 的运行状态。"
          onOpen={() => onOpenAgentOverview(bot.id)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <HubCard
            icon={<ClockIcon size={17} />}
            title="定时任务"
            description="按时间计划自动执行提示词任务，查看运行记录与下次执行时间。"
            onClick={() => onOpenPage("scheduled")}
          />
          <HubCard
            icon={<ListChecksIcon size={17} />}
            title="工作流"
            description="编排多步骤任务，串联不同 Bot 并接入审批节点。"
            onClick={() => onOpenPage("workflows")}
          />
          <HubCard
            icon={<RepeatIcon size={17} />}
            title="网页任务"
            description="多步骤网页操作持久化记录步骤、检查点与人工接管状态。"
            onClick={() => onOpenPage("webjobs")}
          />
          <HubCard
            icon={<InboxIcon size={17} />}
            title="收件箱"
            description="查看主动建议、待处理回复与失败提醒。"
            onClick={() => onOpenPage("inbox")}
          />
        </div>

        <Card className="mt-5 overflow-hidden">
          <div className="border-b border-[var(--hairline)] px-4 py-3">
            <div className="text-[13px] font-semibold text-[var(--text-1)]">任务中心</div>
            <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              运行中、排队、等待审批与最近失败任务
            </div>
          </div>
          <div className="p-3">
            <TaskCenterPanel version={tasksVersion} onOpenBot={onOpenBot} />
          </div>
        </Card>
      </PageContent>
    </div>
  );
}
