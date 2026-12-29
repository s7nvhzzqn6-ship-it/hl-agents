import type { WorkflowRunView, WorkflowStepStatus } from "@hl/contracts";
import { Ban, RotateCcw } from "lucide-react";
import { Badge, Button, Card } from "../../ui/kit/index.ts";
import { formatDateTime } from "./helpers.ts";

export type WorkflowRunTone = "info" | "success" | "danger" | "warning" | "neutral";

export const WORKFLOW_RUN_META: Record<
  WorkflowRunView["status"],
  { label: string; tone: WorkflowRunTone }
> = {
  running: { label: "运行中", tone: "info" },
  waiting_approval: { label: "等待审批", tone: "warning" },
  waiting: { label: "等待中", tone: "warning" },
  succeeded: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

const STEP_STATUS_META: Record<
  WorkflowStepStatus,
  { label: string; tone: WorkflowRunTone }
> = {
  pending: { label: "待执行", tone: "neutral" },
  running: { label: "进行中", tone: "info" },
  succeeded: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  skipped: { label: "已跳过", tone: "neutral" },
  waiting_approval: { label: "等待审批", tone: "warning" },
  waiting: { label: "等待中", tone: "warning" },
  interrupted: { label: "已中断", tone: "neutral" },
};

function durationLabel(run: WorkflowRunView): string | null {
  if (!run.endedAt) return null;
  const seconds = Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000));
  if (seconds < 60) return `耗时 ${seconds} 秒`;
  return `耗时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function WorkflowRunCard({
  run,
  busy,
  onApprove,
  onCancel,
  onRetry,
}: {
  run: WorkflowRunView;
  busy: boolean;
  onApprove: (approvalId: string, approved: boolean) => void;
  onCancel: (runId: string) => void;
  onRetry: (runId: string) => void;
}) {
  const meta = WORKFLOW_RUN_META[run.status];
  const duration = durationLabel(run);
  const active =
    run.status === "running" || run.status === "waiting" || run.status === "waiting_approval";
  const retryable =
    run.status === "failed" || run.status === "interrupted" || run.status === "cancelled";
  return (
    <Card className="p-4" data-testid="workflow-run-card">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-1)]">
          {run.workflowName}
        </span>
        <Badge tone={meta.tone}>{meta.label}</Badge>
        <span className="text-[11.5px] text-[var(--text-3)]">
          {formatDateTime(run.startedAt)}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-[var(--text-3)]">
        {run.endedAt ? <span>结束 {formatDateTime(run.endedAt)}</span> : null}
        {duration ? <span>{duration}</span> : null}
        {run.trigger ? (
          <span>
            触发：{run.trigger.kind} · {run.trigger.summary}
          </span>
        ) : null}
        {run.resumeAt && (run.status === "waiting" || run.status === "waiting_approval") ? (
          <span>恢复时间 {formatDateTime(run.resumeAt)}</span>
        ) : null}
        {run.currentStepId ? <span>当前步骤 {run.currentStepId}</span> : null}
      </div>
      {run.error ? (
        <p className="mt-1.5 break-words rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-1.5 text-[12px] leading-5 text-[var(--danger)]">
          {run.error}
        </p>
      ) : null}
      {run.stepRecords.length > 0 ? (
        <ol className="mt-2 space-y-1.5 border-l border-[var(--hairline-strong)] pl-3">
          {run.stepRecords.map((record, index) => {
            const stepMeta = STEP_STATUS_META[record.status] ?? STEP_STATUS_META.pending;
            const current = record.stepId === run.currentStepId;
            return (
              <li key={`${record.stepId}-${index}`} className="text-[12px] leading-5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[var(--text-1)]">
                    {record.label || record.stepId}
                  </span>
                  <Badge tone={stepMeta.tone}>{stepMeta.label}</Badge>
                  {current ? <span className="text-[10.5px] text-[var(--accent)]">当前</span> : null}
                  {record.branch ? (
                    <span className="text-[11px] text-[var(--text-3)]">分支 → {record.branch}</span>
                  ) : null}
                  {record.startedAt ? (
                    <span className="text-[11px] text-[var(--text-3)]">
                      {formatDateTime(record.startedAt)}
                      {record.endedAt ? ` → ${formatDateTime(record.endedAt)}` : ""}
                    </span>
                  ) : null}
                </div>
                {record.summary ? (
                  <p className="whitespace-pre-wrap break-words text-[11.5px] text-[var(--text-2)]">
                    {record.summary}
                  </p>
                ) : null}
                {record.error ? (
                  <p className="break-words text-[11.5px] text-[var(--danger)]">{record.error}</p>
                ) : null}
                {record.approvalId ? (
                  <p className="text-[11px] text-[var(--text-3)]">审批 ID：{record.approvalId}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        {run.status === "waiting_approval" && run.pendingApprovalId ? (
          <>
            <Button
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => onApprove(run.pendingApprovalId!, false)}
            >
              拒绝
            </Button>
            <Button
              variant="primary"
              size="xs"
              disabled={busy}
              onClick={() => onApprove(run.pendingApprovalId!, true)}
            >
              批准
            </Button>
          </>
        ) : null}
        {active ? (
          <Button
            variant="secondary"
            size="xs"
            icon={<Ban size={12} />}
            disabled={busy}
            onClick={() => onCancel(run.id)}
          >
            停止
          </Button>
        ) : null}
        {retryable ? (
          <Button
            variant="secondary"
            size="xs"
            icon={<RotateCcw size={12} />}
            disabled={busy}
            onClick={() => onRetry(run.id)}
          >
            重试
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
