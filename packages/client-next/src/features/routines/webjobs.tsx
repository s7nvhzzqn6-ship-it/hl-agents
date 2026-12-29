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
  FieldLabel,
  Input,
  LoadingState,
  Textarea,
} from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

type Tone = "info" | "success" | "danger" | "warning" | "neutral";

const STATUS_META: Record<WebJobStatus, { label: string; tone: Tone }> = {
  queued: { label: "排队中", tone: "neutral" },
  running: { label: "运行中", tone: "info" },
  waiting_human: { label: "等待人工", tone: "warning" },
  waiting_approval: { label: "等待确认", tone: "warning" },
  succeeded: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  interrupted: { label: "已中断", tone: "warning" },
};

const STEP_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "待办", tone: "neutral" },
  running: { label: "进行中", tone: "info" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  skipped: { label: "跳过", tone: "neutral" },
};

const ACTIVE_STATUSES: WebJobStatus[] = ["queued", "running", "waiting_human", "waiting_approval"];
const RETRYABLE_STATUSES: WebJobStatus[] = ["failed", "cancelled", "interrupted"];

interface CreateWebJobDraft {
  title: string;
  goal: string;
  domain?: string;
  url?: string;
  steps?: Array<{ title: string }>;
}

function WebJobCreateModal({
  saving,
  onClose,
  onSave,
}: {
  saving: boolean;
  onClose: () => void;
  onSave: (input: CreateWebJobDraft) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [domain, setDomain] = useState("");
  const [url, setUrl] = useState("");
  const [stepsText, setStepsText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const valid = title.trim().length > 0 && goal.trim().length > 0;

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setFormError(null);
    const steps = stepsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 40)
      .map((line) => ({ title: line }));
    try {
      await onSave({
        title: title.trim(),
        goal: goal.trim(),
        ...(domain.trim() ? { domain: domain.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(steps.length > 0 ? { steps } : {}),
      });
    } catch (error) {
      setFormError(errorMessage(error));
    }
  }

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="新建网页任务"
      description="记录目标、步骤与检查点；需要人工接管时会显示在任务卡片上。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!valid}
            onClick={() => void submit()}
            data-testid="webjob-save"
          >
            {saving ? "创建中…" : "创建任务"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {formError ? <ErrorState title="创建失败" message={formError} /> : null}
        <div>
          <FieldLabel htmlFor="webjob-title">任务名称</FieldLabel>
          <Input
            id="webjob-title"
            data-testid="webjob-title"
            value={title}
            maxLength={120}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：预约体检"
          />
        </div>
        <div>
          <FieldLabel htmlFor="webjob-goal">目标</FieldLabel>
          <Textarea
            id="webjob-goal"
            data-testid="webjob-goal"
            rows={3}
            value={goal}
            maxLength={4000}
            onChange={(event) => setGoal(event.target.value)}
            placeholder="要完成什么、约束是什么…"
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="webjob-domain">站点域名（可选）</FieldLabel>
            <Input
              id="webjob-domain"
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
              placeholder="example.com"
              className="font-mono"
            />
          </div>
          <div>
            <FieldLabel htmlFor="webjob-url">起始 URL（可选）</FieldLabel>
            <Input
              id="webjob-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com/login"
              className="font-mono"
            />
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="webjob-steps">步骤清单（可选，每行一步）</FieldLabel>
          <Textarea
            id="webjob-steps"
            rows={3}
            value={stepsText}
            onChange={(event) => setStepsText(event.target.value)}
            placeholder={"登录账号\n填写预约信息\n提交并确认结果"}
          />
        </div>
      </div>
    </Modal>
  );
}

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
  const [actionError, setActionError] = useState<string | null>(null);

  const queryKey = ["web-jobs", showAll ? "all" : activeBotId] as const;
  const jobsQuery = useQuery({
    queryKey,
    queryFn: () =>
      api.webJobs(showAll ? {} : activeBotId ? { botId: activeBotId } : {}),
    enabled: showAll || Boolean(activeBotId),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["web-jobs"] });

  const createMutation = useMutation({
    mutationFn: (input: CreateWebJobDraft) =>
      api.createWebJob({
        ...input,
        ...(activeBotId ? { botId: activeBotId } : {}),
      }),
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
    mutationFn: (id: string) => api.updateWebJob(id, { status: "queued" }),
    onSuccess: async () => {
      setActionError(null);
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
              const meta = STATUS_META[job.status];
              const active = ACTIVE_STATUSES.includes(job.status);
              const retryable = RETRYABLE_STATUSES.includes(job.status);
              const doneSteps = job.steps.filter((step) => step.status === "done").length;
              return (
                <Card key={job.id} className="p-4" data-testid="webjob-card">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                          {job.title}
                        </h2>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <Badge tone="outline">{botNames.get(job.botId) ?? job.botId}</Badge>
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
                          const stepMeta = STEP_META[step.status] ?? STEP_META.pending!;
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
                      <span className="max-w-[260px] truncate font-mono">URL {job.url}</span>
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
              >
                刷新
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                disabled={!activeBotId || busy}
                onClick={() => setCreating(true)}
                data-testid="webjob-create"
              >
                新建网页任务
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

      {creating && activeBotId ? (
        <WebJobCreateModal
          saving={createMutation.isPending}
          onClose={() => setCreating(false)}
          onSave={async (input) => {
            await createMutation.mutateAsync(input);
          }}
        />
      ) : null}
    </PageLayout>
  );
}
