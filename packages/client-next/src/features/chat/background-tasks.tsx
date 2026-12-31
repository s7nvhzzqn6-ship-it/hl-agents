import { useMutation, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api } from "../../core/index.ts";
import { Badge, Button } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";

const JOB_STATUS: Record<string, { label: string; tone: "info" | "success" | "danger" | "warning" }> = {
  running: { label: "运行中", tone: "warning" },
  done: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
};

const WORKER_STATUS: Record<string, { label: string; tone: "info" | "success" | "danger" | "warning" | "neutral" }> = {
  running: { label: "运行中", tone: "warning" },
  done: { label: "已完成", tone: "success" },
  blocked: { label: "受阻", tone: "warning" },
  budget: { label: "预算耗尽", tone: "warning" },
  error: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断/取消", tone: "neutral" },
};

/** 统一后台任务面板：展示工作区后台命令与后台子代理，并支持单独取消。 */
export function BackgroundTasksPanel({ botId }: { botId: string }) {
  const query = useQuery({
    queryKey: ["background-tasks", botId],
    queryFn: () => api.backgroundTasks(botId),
    refetchInterval: (q) => {
      const data = q.state.data;
      const hasRunning =
        data &&
        (data.jobs.some((job) => job.status === "running") ||
          data.workers.some((worker) => worker.status === "running"));
      return hasRunning ? 2_500 : 10_000;
    },
  });
  const cancelJob = useMutation({
    mutationFn: (jobId: string) => api.cancelBackgroundJob(botId, jobId),
    onSuccess: (data) => {
      toast.success(data.result.stopped ? "已请求停止后台任务" : "任务已结束");
      void query.refetch();
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });
  const cancelWorker = useMutation({
    mutationFn: (workerId: string) => api.cancelBackgroundWorker(botId, workerId),
    onSuccess: (data) => {
      toast.success(data.result.cancelled ? "已取消后台子任务" : "子任务当前未在运行");
      void query.refetch();
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });
  const data = query.data;
  if (!data || (data.jobs.length === 0 && data.workers.length === 0)) return null;
  const recentJobs = data.jobs.slice(-8).reverse();
  const recentWorkers = data.workers.slice(-8).reverse();
  const busy = cancelJob.isPending || cancelWorker.isPending;
  return (
    <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/90 px-3 py-2 text-[12px]">
      <div className="mb-1.5 flex items-center gap-2 text-[11.5px] font-medium text-[var(--text-2)]">
        <span>后台任务</span>
        <span className="font-normal text-[var(--text-3)]">
          {data.jobs.filter((job) => job.status === "running").length +
            data.workers.filter((worker) => worker.status === "running").length}{" "}
          个运行中
        </span>
      </div>
      <div className="thin-scroll max-h-40 space-y-1 overflow-y-auto">
        {recentJobs.map((job) => {
          const status = job.stopped
            ? { label: "已停止", tone: "warning" as const }
            : JOB_STATUS[job.status] ?? { label: job.status, tone: "neutral" as const };
          return (
            <div key={job.jobId} className="flex items-center gap-2 rounded-lg px-1 py-0.5">
              <Badge tone={status.tone}>{status.label}</Badge>
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-1)]" title={job.command}>
                {job.jobId} · {job.command}
              </span>
              {job.status === "running" ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`停止 ${job.jobId}`}
                  onClick={() => cancelJob.mutate(job.jobId)}
                >
                  <X size={12} /> 停止
                </Button>
              ) : null}
            </div>
          );
        })}
        {recentWorkers.map((worker) => {
          const status = WORKER_STATUS[worker.status] ?? { label: worker.status, tone: "neutral" as const };
          return (
            <div key={worker.workerId} className="flex items-center gap-2 rounded-lg px-1 py-0.5">
              <Badge tone={status.tone}>{status.label}</Badge>
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-1)]" title={worker.task}>
                子代理 {worker.workerId} · {worker.task}
              </span>
              {worker.status === "running" ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`取消子任务 ${worker.workerId}`}
                  onClick={() => cancelWorker.mutate(worker.workerId)}
                >
                  <X size={12} /> 取消
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
