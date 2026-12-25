import { useCallback, useEffect, useState } from "react";
import type { BotSummary, WebJobStatus, WebJobView } from "@hl/contracts";
import { api } from "../../../../core/index.ts";
import { PlusIcon, RepeatIcon, XIcon } from "../../../icons.tsx";
import { Badge, Button, Card, EmptyState, PageContent } from "../../ui/controls.tsx";

const STATUS_META: Record<WebJobStatus, { label: string; tone: "neutral" | "accent" | "success" | "warning" | "danger" }> = {
  queued: { label: "排队中", tone: "neutral" },
  running: { label: "运行中", tone: "accent" },
  waiting_human: { label: "等待人工", tone: "warning" },
  waiting_approval: { label: "等待确认", tone: "warning" },
  succeeded: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  interrupted: { label: "已中断", tone: "warning" },
};

const STEP_META: Record<string, { label: string; tone: "neutral" | "accent" | "success" | "warning" | "danger" }> = {
  pending: { label: "待办", tone: "neutral" },
  running: { label: "进行中", tone: "accent" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  skipped: { label: "跳过", tone: "neutral" },
};

const ACTIVE_STATUSES: WebJobStatus[] = ["queued", "running", "waiting_human", "waiting_approval"];

function formatTime(ts?: number): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

export function WebJobsPanel({
  bots,
  activeBotId,
}: {
  bots: BotSummary[];
  activeBotId: string;
}) {
  const [jobs, setJobs] = useState<WebJobView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [domain, setDomain] = useState("");
  const [url, setUrl] = useState("");
  const [stepsText, setStepsText] = useState("");
  const [botId, setBotId] = useState(activeBotId);

  useEffect(() => {
    setBotId(activeBotId);
  }, [activeBotId]);

  const loadJobs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.webJobs(onlyCurrent ? { botId: activeBotId } : {});
      setJobs(result.jobs);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [onlyCurrent, activeBotId]);

  useEffect(() => {
    void loadJobs();
    const timer = window.setInterval(() => {
      void loadJobs();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [loadJobs]);

  async function createJob(): Promise<void> {
    if (!title.trim() || !goal.trim() || busyId) return;
    setBusyId("create");
    setError(null);
    try {
      const steps = stepsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 40)
        .map((line) => ({ title: line }));
      await api.createWebJob({
        title: title.trim(),
        goal: goal.trim(),
        botId,
        ...(domain.trim() ? { domain: domain.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(steps.length > 0 ? { steps } : {}),
      });
      setTitle("");
      setGoal("");
      setDomain("");
      setUrl("");
      setStepsText("");
      setCreating(false);
      await loadJobs();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  }

  async function cancelJob(id: string): Promise<void> {
    if (busyId) return;
    setBusyId(id);
    setError(null);
    try {
      await api.cancelWebJob(id);
      await loadJobs();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <PageContent>
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="min-w-0 sm:flex-1">
          <div className="text-[13px] font-semibold text-[var(--text-1)]">持久化网页任务</div>
          <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
            多步骤网页操作会记录目标、步骤、检查点与人工接管状态；Host 重启后中断的任务可继续处理。
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-2)]">
            <input
              type="checkbox"
              checked={onlyCurrent}
              onChange={(event) => setOnlyCurrent(event.target.checked)}
            />
            只看当前 Bot
          </label>
          <Button size="sm" variant="secondary" onClick={() => void loadJobs()} disabled={loading}>
            {loading ? "刷新中…" : "刷新"}
          </Button>
          <Button size="sm" variant="primary" onClick={() => setCreating((open) => !open)}>
            <PlusIcon size={13} />
            新建网页任务
          </Button>
        </div>
      </div>

      {error ? (
        <div className="mb-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700" role="alert">
          {error}
        </div>
      ) : null}

      {creating ? (
        <Card className="mb-4 p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-1)]">新建网页任务</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                写下目标与站点；执行中的每步、检查点和需要你人工接管的验证会显示在任务里。
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭新建网页任务"
              onClick={() => setCreating(false)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--surface-2)]"
            >
              <XIcon size={12} />
            </button>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">任务名称</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="例如：预约体检"
                aria-label="网页任务名称"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">执行 Bot</span>
              <select
                value={botId}
                onChange={(event) => setBotId(event.target.value)}
                aria-label="网页任务执行 Bot"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              >
                {bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>{bot.name}（{bot.id}）</option>
                ))}
              </select>
            </label>
            <label className="block sm:col-span-2">
              <span className="text-[11.5px] text-[var(--text-3)]">目标</span>
              <textarea
                value={goal}
                onChange={(event) => setGoal(event.target.value)}
                rows={2}
                placeholder="要完成什么、约束是什么…"
                aria-label="网页任务目标"
                className="mt-1 w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[12.5px] leading-5 text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">站点域名（可选）</span>
              <input
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
                placeholder="example.com"
                aria-label="网页任务域名"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">起始 URL（可选）</span>
              <input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com/login"
                aria-label="网页任务起始 URL"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 font-mono text-[12px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="text-[11.5px] text-[var(--text-3)]">步骤清单（可选，每行一步）</span>
              <textarea
                value={stepsText}
                onChange={(event) => setStepsText(event.target.value)}
                rows={3}
                placeholder={"登录账号\n填写预约信息\n提交并确认结果"}
                aria-label="网页任务步骤"
                className="mt-1 w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[12.5px] leading-5 text-[var(--text-1)] focus:outline-none"
              />
            </label>
          </div>
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busyId !== null || !title.trim() || !goal.trim()}
              onClick={() => void createJob()}
            >
              {busyId === "create" ? "创建中…" : "创建任务"}
            </Button>
          </div>
        </Card>
      ) : null}

      {jobs.length === 0 && !loading ? (
        <EmptyState
          icon={<RepeatIcon size={18} />}
          title="还没有网页任务"
          description="复杂网页流程可以创建为持久化任务，记录每一步状态、检查点与需要你接管的验证。"
          action={
            <Button variant="primary" onClick={() => setCreating(true)}>
              <PlusIcon size={13} />
              新建网页任务
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {jobs.map((job) => {
            const meta = STATUS_META[job.status];
            const active = ACTIVE_STATUSES.includes(job.status);
            const doneSteps = job.steps.filter((step) => step.status === "done").length;
            return (
              <Card key={job.id} className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13.5px] font-semibold text-[var(--text-1)]">{job.title}</span>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      <span className="font-mono text-[11px] text-[var(--text-3)]">Bot {job.botId}</span>
                      {job.domain ? <span className="font-mono text-[11px] text-[var(--text-3)]">{job.domain}</span> : null}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-5 text-[var(--text-2)]">{job.goal}</p>
                  </div>
                  {active ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busyId !== null}
                      onClick={() => void cancelJob(job.id)}
                    >
                      {busyId === job.id ? "取消中…" : "取消任务"}
                    </Button>
                  ) : null}
                </div>

                {job.error ? (
                  <div className="mt-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-700">
                    {job.error}
                  </div>
                ) : null}

                {job.steps.length > 0 ? (
                  <div className="mt-3">
                    <div className="mb-1.5 text-[11.5px] text-[var(--text-3)]">
                      步骤进度 {doneSteps}/{job.steps.length}
                    </div>
                    <ol className="space-y-1.5">
                      {job.steps.map((step) => {
                        const stepMeta = STEP_META[step.status] ?? STEP_META.pending!;
                        const current = step.id === job.currentStepId;
                        return (
                          <li
                            key={step.id}
                            className={
                              "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-[12px] " +
                              (current ? "bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]" : "bg-[var(--surface-2)]")
                            }
                          >
                            <Badge tone={stepMeta.tone}>{stepMeta.label}</Badge>
                            <div className="min-w-0 flex-1">
                              <div className="text-[var(--text-1)]">{step.title}</div>
                              {step.note ? <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">{step.note}</div> : null}
                            </div>
                            {current ? <span className="shrink-0 text-[10.5px] text-[var(--accent)]">当前</span> : null}
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                ) : null}

                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-2.5 text-[11.5px] text-[var(--text-3)]">
                  <span>更新 {formatTime(job.updatedAt)}</span>
                  {job.url ? <span className="max-w-[260px] truncate font-mono">URL {job.url}</span> : null}
                  {job.checkpoint ? (
                    <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5">
                      检查点：{job.checkpoint.note || job.checkpoint.url || job.checkpoint.spaceId || formatTime(job.checkpoint.at)}
                    </span>
                  ) : null}
                  {job.handoffId ? (
                    <Badge tone="warning">等待人工接管 · {job.handoffId}</Badge>
                  ) : null}
                  {job.accountId ? <span>账号 {job.accountId}</span> : null}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </PageContent>
  );
}
