import type { WebJobStatus } from "@hl/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../core/index.ts";
import { Badge, ErrorState, LoadingState } from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";

type Tone = "info" | "success" | "danger" | "warning" | "neutral";

export const WEB_JOB_STATUS_META: Record<WebJobStatus, { label: string; tone: Tone }> = {
  queued: { label: "排队中", tone: "neutral" },
  running: { label: "运行中", tone: "info" },
  waiting_human: { label: "等待人工", tone: "warning" },
  waiting_approval: { label: "等待确认", tone: "warning" },
  succeeded: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  interrupted: { label: "已中断", tone: "warning" },
};

export const WEB_JOB_STEP_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "待办", tone: "neutral" },
  running: { label: "进行中", tone: "info" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  skipped: { label: "跳过", tone: "neutral" },
};

function TimeRow({ label, value }: { label: string; value?: number }) {
  if (!value) return null;
  return (
    <div className="flex items-center gap-2 text-[11.5px]">
      <span className="w-16 shrink-0 text-[var(--text-3)]">{label}</span>
      <span className="text-[var(--text-2)]">{formatDateTime(value)}</span>
    </div>
  );
}

export function WebJobDetailModal({
  jobId,
  botName,
  onClose,
}: {
  jobId: string;
  botName: string;
  onClose: () => void;
}) {
  const detailQuery = useQuery({
    queryKey: ["web-job", jobId],
    queryFn: () => api.webJob(jobId),
  });
  const job = detailQuery.data?.job;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={job?.title ?? "网页任务详情"}
      description={job ? `执行 Bot：${botName} · 更新 ${formatDateTime(job.updatedAt)}` : undefined}
      size="lg"
    >
      {detailQuery.isLoading ? (
        <LoadingState label="正在加载任务详情…" />
      ) : detailQuery.error ? (
        <ErrorState
          title="加载任务详情失败"
          message={errorMessage(detailQuery.error)}
          onRetry={() => void detailQuery.refetch()}
        />
      ) : job ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={WEB_JOB_STATUS_META[job.status].tone}>
              {WEB_JOB_STATUS_META[job.status].label}
            </Badge>
            {job.domain ? (
              <span className="font-mono text-[11.5px] text-[var(--text-3)]">{job.domain}</span>
            ) : null}
            {job.handoffId ? <Badge tone="warning">等待人工接管 · {job.handoffId}</Badge> : null}
            {job.accountId ? <Badge tone="outline">账号 {job.accountId}</Badge> : null}
          </div>
          <div>
            <div className="mb-1 text-[11.5px] font-medium text-[var(--text-3)]">目标</div>
            <p className="whitespace-pre-wrap break-words text-[12.5px] leading-5 text-[var(--text-2)]">
              {job.goal}
            </p>
          </div>
          {job.url ? (
            <div>
              <div className="mb-1 text-[11.5px] font-medium text-[var(--text-3)]">当前 / 起始 URL</div>
              <code className="block break-all rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-2)]">
                {job.url}
              </code>
            </div>
          ) : null}
          {job.error ? (
            <p className="break-words rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-1.5 text-[12px] leading-5 text-[var(--danger)]">
              {job.error}
            </p>
          ) : null}

          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">检查点</div>
            {job.checkpoint ? (
              <div className="space-y-1 text-[11.5px] text-[var(--text-2)]">
                {job.checkpoint.note ? <div>备注：{job.checkpoint.note}</div> : null}
                {job.checkpoint.url ? (
                  <div className="break-all font-mono">URL：{job.checkpoint.url}</div>
                ) : null}
                {job.checkpoint.spaceId ? <div>Space：{job.checkpoint.spaceId}</div> : null}
                {job.checkpoint.tabId ? <div>Tab：{job.checkpoint.tabId}</div> : null}
                <div className="text-[var(--text-3)]">记录时间：{formatDateTime(job.checkpoint.at)}</div>
              </div>
            ) : (
              <p className="text-[11.5px] text-[var(--text-3)]">尚未记录检查点。</p>
            )}
          </div>

          {job.steps.length > 0 ? (
            <div>
              <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">
                步骤（{job.steps.filter((step) => step.status === "done").length}/{job.steps.length}）
              </div>
              <ol className="space-y-2">
                {job.steps.map((step) => {
                  const meta = WEB_JOB_STEP_META[step.status] ?? WEB_JOB_STEP_META.pending!;
                  const current = step.id === job.currentStepId;
                  return (
                    <li
                      key={step.id}
                      className={
                        "rounded-xl border px-3 py-2 " +
                        (current
                          ? "border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_6%,var(--surface-1))]"
                          : "border-[var(--hairline)] bg-[var(--surface-1)]")
                      }
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <span className="min-w-0 flex-1 break-words text-[12.5px] text-[var(--text-1)]">
                          {step.title}
                        </span>
                        {current ? (
                          <span className="text-[10.5px] text-[var(--accent)]">当前</span>
                        ) : null}
                      </div>
                      {step.note ? (
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11.5px] text-[var(--text-2)]">
                          {step.note}
                        </p>
                      ) : null}
                      <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-[var(--text-3)]">
                        {step.startedAt ? <span>开始 {formatDateTime(step.startedAt)}</span> : null}
                        {step.endedAt ? <span>结束 {formatDateTime(step.endedAt)}</span> : null}
                      </div>
                      {step.screenshot ? (
                        <div className="mt-1 break-all font-mono text-[11px] text-[var(--text-3)]">
                          截图：{step.screenshot}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : null}

          <div className="rounded-xl border border-[var(--hairline)] p-3">
            <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">时间线</div>
            <div className="space-y-1">
              <TimeRow label="创建" value={job.createdAt} />
              <TimeRow label="开始" value={job.startedAt} />
              <TimeRow label="结束" value={job.endedAt} />
              <TimeRow label="更新" value={job.updatedAt} />
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-3)]">
              <span>任务 ID：{job.id}</span>
              {job.turnId ? <span>Turn：{job.turnId}</span> : null}
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
