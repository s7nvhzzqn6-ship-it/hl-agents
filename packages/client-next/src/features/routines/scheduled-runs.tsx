import type { ScheduledTaskRunView } from "@hl/contracts";
import { History } from "lucide-react";
import { Badge, Card, EmptyState } from "../../ui/kit/index.ts";
import { formatDateTime } from "./helpers.ts";

export type RunTone = "info" | "success" | "danger" | "warning" | "neutral";

export const RUN_META: Record<ScheduledTaskRunView["status"], { label: string; tone: RunTone }> = {
  running: { label: "运行中", tone: "info" },
  succeeded: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断", tone: "neutral" },
  missed: { label: "已错过", tone: "warning" },
};

function delayLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `延迟 ${minutes} 分钟补跑`;
  const hours = Math.floor(minutes / 60);
  return `延迟 ${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}补跑`;
}

function durationLabel(run: ScheduledTaskRunView): string | null {
  if (!run.endedAt) return null;
  const seconds = Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000));
  if (seconds < 60) return `耗时 ${seconds} 秒`;
  return `耗时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function ScheduledRunsTab({
  runs,
  botNames,
}: {
  runs: ScheduledTaskRunView[];
  botNames: Map<string, string>;
}) {
  if (runs.length === 0) {
    return (
      <EmptyState
        fill
        icon={<History size={20} />}
        title="还没有运行记录"
        description="任务到点执行或点击「立即运行」后会出现在这里。"
      />
    );
  }
  const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt);
  return (
    <div className="space-y-2">
      {sorted.map((run) => {
        const meta = RUN_META[run.status];
        const duration = durationLabel(run);
        return (
          <Card key={run.id} className="p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-1)]">
                {run.taskName}
              </span>
              <span className="text-[11.5px] text-[var(--text-3)]">
                {botNames.get(run.botId) ?? run.botId}
              </span>
              <Badge tone={meta.tone}>{meta.label}</Badge>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-[var(--text-3)]">
              <span>计划 {formatDateTime(run.scheduledAt)}</span>
              <span>开始 {formatDateTime(run.startedAt)}</span>
              {run.endedAt ? <span>结束 {formatDateTime(run.endedAt)}</span> : null}
              {duration ? <span>{duration}</span> : null}
              {run.delayedByMs ? <span>{delayLabel(run.delayedByMs)}</span> : null}
              {run.trigger ? (
                <span>
                  触发：{run.trigger.kind === "file" ? "文件变化" : "Webhook"} ·{" "}
                  {run.trigger.summary}
                </span>
              ) : null}
            </div>
            {run.summary ? (
              <p className="mt-2 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                {run.summary}
              </p>
            ) : null}
            {run.error ? (
              <p className="mt-1.5 break-words rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-1.5 text-[12px] leading-5 text-[var(--danger)]">
                {run.error === "MISSED_WINDOW"
                  ? "超过 24 小时补跑窗口，本次触发未执行"
                  : run.error}
              </p>
            ) : null}
            {run.notifications && run.notifications.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {run.notifications.map((delivery, index) => (
                  <Badge
                    key={`${delivery.channel}-${index}`}
                    tone={delivery.ok ? "success" : "danger"}
                  >
                    {delivery.channel} · {delivery.ok ? "已送达" : delivery.error ?? "失败"}
                  </Badge>
                ))}
              </div>
            ) : null}
            {run.workflowRunId ? (
              <div className="mt-1.5 text-[11px] text-[var(--text-3)]">
                工作流运行：{run.workflowRunId}
              </div>
            ) : null}
          </Card>
        );
      })}
    </div>
  );
}
