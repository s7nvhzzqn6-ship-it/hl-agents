import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WebJobStatus } from "@hl/contracts";
import { Globe, Play, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";
import { WebJobCreateModal, type WebJobCreateDraft } from "./webjobs-create-modal.tsx";
import {
  WEB_JOB_STATUS_META,
  WEB_JOB_STEP_META,
  WebJobDetailModal,
} from "./webjobs-detail-modal.tsx";

const ACTIVE_STATUSES: WebJobStatus[] = ["queued", "running", "waiting_human", "waiting_approval"];
const RETRYABLE_STATUSES: WebJobStatus[] = ["failed", "cancelled", "interrupted"];

export function WebJobsPage() {
  const {
    bots,
    activeBotId,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();
  const queryClient = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [creating, setCreating] = useState(false);
  const [detailJob, setDetailJob] = useState<{ id: string; botName: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const queryKey = ["web-jobs", showAll ? "all" : activeBotId] as const;
  const jobsQuery = useQuery({
    queryKey,
    queryFn: () => api.webJobs(showAll ? {} : activeBotId ? { botId: activeBotId } : {}),
    enabled: showAll || Boolean(activeBotId),
    refetchInterval: (query) => {
      const list = query.state.data?.jobs ?? [];
      return list.some((job) => ACTIVE_STATUSES.includes(job.status)) ? 5000 : false;
    },
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["web-jobs"] });

  const createMutation = useMutation({
    mutationFn: (input: WebJobCreateDraft) => api.createWebJob(input),
    onSuccess: async () => {
      setActionError(null);
      setCreating(false);
      toast.success("网页任务已创建");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const startMutation = useMutation({
    mutationFn: (id: string) => api.updateWebJob(id, { status: "running" }),
    onSuccess: async () => {
      setActionError(null);
      toast.success("任务已开始");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.cancelWebJob(id),
    onSuccess: async () => {
      setActionError(null);
      toast.success("网页任务已停止");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const requeueMutation = useMutation({
    mutationFn: (id: string) => api.updateWebJob(id, { status: "queued", error: "" }),
    onSuccess: async () => {
      setActionError(null);
      toast.success("任务已重新排队");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const busy =
    createMutation.isPending ||
    startMutation.isPending ||
    cancelMutation.isPending ||
    requeueMutation.isPending;

  const jobs = jobsQuery.data?.jobs ?? [];
  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  const hasActive = jobs.some((job) => ACTIVE_STATUSES.includes(job.status));

  let body: ReactNode;
  if (botsLoading) {
    body = <LoadingState label="正在加载 Bot…" />;
  } else if (botsError) {
    body = (
      <ErrorState
        title="无法加载 Bot"
        message={errorMessage(botsError)}
        onRetry={() => void refetchBots()}
      />
    );
  } else if (!showAll && !activeBotId) {
    body = (
      <EmptyState
        fill
        icon={<Globe size={20} />}
        title="没有可用的 Bot"
        description="请先到「助理团队」创建或启用一个 Bot，或勾选「显示全部 Bot」。"
      />
    );
  } else if (jobsQuery.isLoading) {
    body = <LoadingState label="正在加载网页任务…" />;
  } else if (jobsQuery.error) {
    body = (
      <ErrorState
        title="加载网页任务失败"
        message={errorMessage(jobsQuery.error)}
        onRetry={() => void jobsQuery.refetch()}
      />
    );
  } else {
    body = (
      <div className="space-y-4">
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}
        {jobs.length === 0 ? (
          <EmptyState
            fill
            icon={<Globe size={20} />}
            title="还没有网页任务"
            description="复杂网页流程可以创建为持久化任务，记录每一步状态、检查点与需要你接管的验证。"
            action={
              <Button
                variant="primary"
                icon={<Plus size={13} />}
                disabled={!activeBotId || busy}
                onClick={() => setCreating(true)}
              >
                新建网页任务
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {jobs.map((job) => {
              const meta = WEB_JOB_STATUS_META[job.status];
              const active = ACTIVE_STATUSES.includes(job.status);
              const retryable = RETRYABLE_STATUSES.includes(job.status);
              const doneSteps = job.steps.filter((step) => step.status === "done").length;
              const botName = botNames.get(job.botId) ?? job.botId;
              return (
                <Card key={job.id} className="p-4" data-testid="webjob-card">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                          {job.title}
                        </h2>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <Badge tone="outline">{botName}</Badge>
                        {job.domain ? (
                          <span className="font-mono text-[11px] text-[var(--text-3)]">
                            {job.domain}
                          </span>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {job.goal}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {job.status === "queued" ? (
                        <Button
                          variant="secondary"
                          size="xs"
                          icon={<Play size={12} />}
                          disabled={busy}
                          onClick={() => startMutation.mutate(job.id)}
                        >
                          开始
                        </Button>
                      ) : null}
                      {active ? (
                        <Button
                          variant="secondary"
                          size="xs"
                          icon={<X size={12} />}
                          disabled={busy}
                          onClick={() => cancelMutation.mutate(job.id)}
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
                          onClick={() => requeueMutation.mutate(job.id)}
                        >
                          重新排队
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setDetailJob({ id: job.id, botName })}
                      >
                        详情
                      </Button>
                    </div>
                  </div>

                  {job.error ? (
                    <p className="mt-2 break-words rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[11.5px] leading-5 text-[var(--danger)]">
                      {job.error}
                    </p>
                  ) : null}

                  {job.steps.length > 0 ? (
                    <div className="mt-3">
                      <div className="mb-1.5 text-[11.5px] text-[var(--text-3)]">
                        步骤进度 {doneSteps}/{job.steps.length}
                      </div>
                      <ol className="space-y-1.5">
                        {job.steps.map((step) => {
                          const stepMeta = WEB_JOB_STEP_META[step.status] ?? WEB_JOB_STEP_META.pending!;
                          const current = step.id === job.currentStepId;
                          return (
                            <li
                              key={step.id}
                              className={
                                "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-[12px] " +
                                (current
                                  ? "bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                                  : "bg-[var(--surface-2)]")
                              }
                            >
                              <Badge tone={stepMeta.tone}>{stepMeta.label}</Badge>
                              <div className="min-w-0 flex-1">
                                <div className="break-words text-[var(--text-1)]">{step.title}</div>
                                {step.note ? (
                                  <div className="mt-0.5 break-words text-[11.5px] text-[var(--text-3)]">
                                    {step.note}
                                  </div>
                                ) : null}
                              </div>
                              {current ? (
                                <span className="shrink-0 text-[10.5px] text-[var(--accent)]">
                                  当前
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--hairline)] pt-2.5 text-[11.5px] text-[var(--text-3)]">
                    <span>更新 {formatDateTime(job.updatedAt)}</span>
                    {job.url ? (
                      <span className="max-w-full break-all font-mono sm:max-w-[260px] sm:truncate">
                        URL {job.url}
                      </span>
                    ) : null}
                    {job.checkpoint ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5">
                        检查点：
                        {job.checkpoint.note ||
                          job.checkpoint.url ||
                          job.checkpoint.spaceId ||
                          formatDateTime(job.checkpoint.at)}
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
      </div>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Globe size={16} className="text-[var(--text-2)]" />}
          title="网页任务"
          subtitle="多步骤网页操作会记录目标、步骤、检查点与人工接管状态"
          badges={hasActive ? <Badge tone="info">自动刷新中</Badge> : undefined}
          actions={
            <>
              <label className="hidden items-center gap-1.5 text-[12px] text-[var(--text-2)] sm:flex">
                <Checkbox
                  checked={showAll}
                  onCheckedChange={(checked) => setShowAll(checked === true)}
                />
                显示全部 Bot
              </label>
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw size={13} />}
                disabled={!showAll && !activeBotId}
                loading={jobsQuery.isFetching && !jobsQuery.isLoading}
                onClick={() => void jobsQuery.refetch()}
                aria-label="刷新"
                title="刷新"
              >
                <span className="hidden sm:inline">刷新</span>
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                disabled={!activeBotId || busy}
                onClick={() => setCreating(true)}
                data-testid="webjob-create"
                aria-label="新建网页任务"
                title="新建网页任务"
              >
                <span className="hidden sm:inline">新建网页任务</span>
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="webjobs-page" className="space-y-4">
        <div className="flex items-center justify-between gap-2 sm:hidden">
          <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-2)]">
            <Checkbox
              checked={showAll}
              onCheckedChange={(checked) => setShowAll(checked === true)}
            />
            显示全部 Bot
          </label>
        </div>
        {body}
      </div>

      {creating ? (
        <WebJobCreateModal
          bots={bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }))}
          defaultBotId={activeBotId}
          saving={createMutation.isPending}
          onClose={() => setCreating(false)}
          onSave={async (input) => {
            await createMutation.mutateAsync(input);
          }}
        />
      ) : null}

      {detailJob ? (
        <WebJobDetailModal
          jobId={detailJob.id}
          botName={detailJob.botName}
          onClose={() => setDetailJob(null)}
        />
      ) : null}
    </PageLayout>
  );
}

