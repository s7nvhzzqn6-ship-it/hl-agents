import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  WorkflowDefinition,
  WorkflowRunView,
  WorkflowStep,
} from "@hl/contracts";
import { ListChecks, Play, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

type Tone = "info" | "success" | "danger" | "warning" | "neutral";

const STEP_LABELS: Record<WorkflowStep["type"], string> = {
  agent: "Bot 步骤",
  condition: "条件分支",
  approval: "人工卡点",
  notify: "通知",
  wait: "等待",
};

const RUN_META: Record<WorkflowRunView["status"], { label: string; tone: Tone }> = {
  running: { label: "运行中", tone: "info" },
  waiting_approval: { label: "等待审批", tone: "warning" },
  waiting: { label: "等待中", tone: "warning" },
  succeeded: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

function stepSummary(step: WorkflowStep): string {
  if (step.type === "agent") return `${step.label || step.id}：${step.prompt || "未设置指令"}`;
  if (step.type === "condition") return `${step.label || step.id}：${step.expression}`;
  if (step.type === "approval") return `${step.label || step.id}：${step.title}`;
  if (step.type === "notify") return `${step.label || step.id}：${step.message}`;
  return `${step.label || step.id}：等待 ${step.durationMs ?? 0}ms`;
}

function WorkflowCreateModal({
  activeBotId,
  saving,
  onClose,
  onSave,
}: {
  activeBotId: string;
  saving: boolean;
  onClose: () => void;
  onSave: (definition: Partial<WorkflowDefinition>) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const valid = name.trim().length > 0 && prompt.trim().length > 0;

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setFormError(null);
    const stepId = `step-${Date.now().toString(36)}`;
    const definition: Partial<WorkflowDefinition> = {
      name: name.trim(),
      botId: activeBotId,
      enabled: true,
      draft: false,
      steps: [
        {
          id: stepId,
          label: "Bot 步骤",
          type: "agent",
          botId: activeBotId,
          prompt: prompt.trim(),
        },
      ],
    };
    try {
      await onSave(definition);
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
      title="新建工作流"
      description="先创建一个单步骤 Bot 工作流，之后可继续扩展步骤。"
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
            data-testid="workflow-save"
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {formError ? <ErrorState title="保存失败" message={formError} /> : null}
        <div>
          <FieldLabel htmlFor="workflow-name">流程名称</FieldLabel>
          <Input
            id="workflow-name"
            data-testid="workflow-name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：日报汇总"
          />
        </div>
        <div>
          <FieldLabel htmlFor="workflow-prompt">Bot 步骤指令</FieldLabel>
          <Textarea
            id="workflow-prompt"
            data-testid="workflow-prompt"
            rows={5}
            value={prompt}
            maxLength={2000}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="这个步骤要交给 Bot 完成什么…"
          />
        </div>
      </div>
    </Modal>
  );
}

export function WorkflowsPage() {
  const {
    bots,
    activeBotId,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<WorkflowDefinition | null>(null);
  const [deleting, setDeleting] = useState<WorkflowDefinition | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const viewQuery = useQuery({
    queryKey: ["workflows", activeBotId],
    queryFn: () => api.workflows(activeBotId ?? undefined),
    enabled: Boolean(activeBotId),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["workflows", activeBotId] });

  const createMutation = useMutation({
    mutationFn: (definition: Partial<WorkflowDefinition>) => api.workflowCreate(definition),
    onSuccess: async () => {
      setActionError(null);
      setCreating(false);
      toast.success("工作流已创建");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.workflowSetEnabled(id, enabled),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const runMutation = useMutation({
    mutationFn: (id: string) => api.workflowRun(id),
    onSuccess: async () => {
      setActionError(null);
      toast.success("已开始运行工作流");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.workflowDelete(id),
    onSuccess: async () => {
      setActionError(null);
      toast.success("工作流已删除");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const cancelMutation = useMutation({
    mutationFn: (runId: string) => api.workflowCancel(runId),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const retryMutation = useMutation({
    mutationFn: (runId: string) => api.workflowRetry(runId),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const approveMutation = useMutation({
    mutationFn: ({ id, approved }: { id: string; approved: boolean }) =>
      api.resolveApproval(id, approved),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const busy =
    createMutation.isPending ||
    toggleMutation.isPending ||
    runMutation.isPending ||
    deleteMutation.isPending ||
    cancelMutation.isPending ||
    retryMutation.isPending ||
    approveMutation.isPending;

  const view = viewQuery.data;
  const workflows = view?.workflows ?? [];
  const runs = [...(view?.runs ?? [])].sort((a, b) => b.startedAt - a.startedAt);
  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  for (const bot of view?.bots ?? []) botNames.set(bot.id, bot.name);

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    try {
      await deleteMutation.mutateAsync(deleting.id);
      setDeleting(null);
    } catch {
      // 错误已由 onError 记录并在页面展示
    }
  }

  const detailRuns = detail
    ? runs.filter((run) => run.workflowId === detail.id).slice(0, 5)
    : [];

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
  } else if (!activeBotId) {
    body = (
      <EmptyState
        icon={<ListChecks size={20} />}
        title="没有可用的 Bot"
        description="请先到「助理团队」创建或启用一个 Bot，再编排工作流。"
      />
    );
  } else if (viewQuery.isLoading) {
    body = <LoadingState label="正在加载工作流…" />;
  } else if (viewQuery.error) {
    body = (
      <ErrorState
        title="加载工作流失败"
        message={errorMessage(viewQuery.error)}
        onRetry={() => void viewQuery.refetch()}
      />
    );
  } else {
    body = (
      <div className="space-y-5">
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}

        {workflows.length === 0 ? (
          <EmptyState
            icon={<ListChecks size={20} />}
            title="还没有工作流"
            description="创建流程来编排 Bot 步骤、分支、审批与通知。"
            action={
              <Button variant="primary" icon={<Plus size={13} />} onClick={() => setCreating(true)}>
                新建工作流
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {workflows.map((workflow) => (
              <Card key={workflow.id} className="p-4" data-testid="workflow-card">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2 className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                        {workflow.name}
                      </h2>
                      <Badge tone={workflow.enabled ? "success" : "neutral"}>
                        {workflow.enabled ? "已启用" : "已暂停"}
                      </Badge>
                      {workflow.draft ? <Badge tone="warning">草稿</Badge> : null}
                      <Badge tone="outline">{workflow.steps.length} 步</Badge>
                    </div>
                    <p className="text-[11.5px] text-[var(--text-3)]">
                      所属 Bot：
                      {workflow.botId ? botNames.get(workflow.botId) ?? workflow.botId : "当前 Bot"}
                    </p>
                    <p className="line-clamp-2 text-[12px] leading-5 text-[var(--text-2)]">
                      {workflow.steps.length > 0
                        ? workflow.steps.map((step) => step.label || step.id).join(" → ")
                        : "还没有配置步骤"}
                    </p>
                  </div>
                  <Switch
                    checked={workflow.enabled}
                    disabled={busy}
                    aria-label={workflow.enabled ? `暂停 ${workflow.name}` : `启用 ${workflow.name}`}
                    onCheckedChange={(checked) =>
                      toggleMutation.mutate({ id: workflow.id, enabled: checked })
                    }
                  />
                </div>
                <div className="mt-3 flex flex-wrap justify-end gap-1.5 border-t border-[var(--hairline)] pt-2.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    icon={<Play size={12} />}
                    disabled={busy}
                    onClick={() => runMutation.mutate(workflow.id)}
                  >
                    立即运行
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() => setDetail(workflow)}
                  >
                    查看详情
                  </Button>
                  <Button
                    variant="danger-ghost"
                    size="xs"
                    icon={<Trash2 size={12} />}
                    disabled={busy}
                    onClick={() => setDeleting(workflow)}
                  >
                    删除
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        )}

        {runs.length > 0 ? (
          <section className="space-y-3">
            <h2 className="text-[13px] font-semibold text-[var(--text-1)]">最近运行</h2>
            {runs.slice(0, 20).map((run) => {
              const meta = RUN_META[run.status];
              return (
                <Card key={run.id} className="p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-1)]">
                      {run.workflowName}
                    </span>
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <span className="text-[11.5px] text-[var(--text-3)]">
                      {formatDateTime(run.startedAt)}
                    </span>
                  </div>
                  {run.error ? (
                    <p className="mt-1.5 break-words text-[11.5px] leading-5 text-[var(--danger)]">
                      {run.error}
                    </p>
                  ) : null}
                  {run.stepRecords.length > 0 ? (
                    <ol className="mt-2 space-y-1 border-l border-[var(--hairline-strong)] pl-3 text-[11.5px] leading-5 text-[var(--text-2)]">
                      {run.stepRecords.map((record) => (
                        <li key={record.stepId}>
                          {record.label || record.stepId} · {record.status}
                          {record.branch ? ` → ${record.branch}` : ""}
                          {record.summary ? ` · ${record.summary.slice(0, 80)}` : ""}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                  <div className="mt-3 flex flex-wrap justify-end gap-1.5">
                    {run.status === "waiting_approval" && run.pendingApprovalId ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            approveMutation.mutate({ id: run.pendingApprovalId!, approved: false })
                          }
                        >
                          拒绝
                        </Button>
                        <Button
                          variant="primary"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            approveMutation.mutate({ id: run.pendingApprovalId!, approved: true })
                          }
                        >
                          批准
                        </Button>
                      </>
                    ) : null}
                    {run.status === "running" ||
                    run.status === "waiting" ||
                    run.status === "waiting_approval" ? (
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => cancelMutation.mutate(run.id)}
                      >
                        停止
                      </Button>
                    ) : null}
                    {run.status === "failed" ||
                    run.status === "interrupted" ||
                    run.status === "cancelled" ? (
                      <Button
                        variant="secondary"
                        size="xs"
                        icon={<RotateCcw size={12} />}
                        disabled={busy}
                        onClick={() => retryMutation.mutate(run.id)}
                      >
                        重试
                      </Button>
                    ) : null}
                  </div>
                </Card>
              );
            })}
          </section>
        ) : null}
      </div>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<ListChecks size={16} className="text-[var(--text-2)]" />}
          title="工作流"
          subtitle="固定步骤流程：Bot 步骤、条件分支、人工卡点与通知"
          actions={
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw size={13} />}
                disabled={!activeBotId}
                loading={viewQuery.isFetching && !viewQuery.isLoading}
                onClick={() => void viewQuery.refetch()}
              >
                刷新
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                disabled={!activeBotId || busy}
                onClick={() => setCreating(true)}
                data-testid="workflow-create"
              >
                新建工作流
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="workflows-page">{body}</div>

      {creating && activeBotId ? (
        <WorkflowCreateModal
          activeBotId={activeBotId}
          saving={createMutation.isPending}
          onClose={() => setCreating(false)}
          onSave={async (definition) => {
            await createMutation.mutateAsync(definition);
          }}
        />
      ) : null}

      {detail ? (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open) setDetail(null);
          }}
          title={detail.name}
          description={`${detail.steps.length} 个步骤${
            detail.botId ? ` · 所属 Bot ${botNames.get(detail.botId) ?? detail.botId}` : ""
          }`}
          size="lg"
        >
          <div className="space-y-4">
            {detail.steps.length === 0 ? (
              <p className="text-[12px] text-[var(--text-3)]">该工作流还没有配置步骤。</p>
            ) : (
              <ol className="space-y-2">
                {detail.steps.map((step, index) => (
                  <li
                    key={step.id}
                    className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-[var(--text-3)]">
                        {index + 1}
                      </span>
                      <span className="text-[12.5px] font-medium text-[var(--text-1)]">
                        {step.label || step.id}
                      </span>
                      <Badge tone="outline">{STEP_LABELS[step.type]}</Badge>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                      {stepSummary(step)}
                    </p>
                  </li>
                ))}
              </ol>
            )}
            {detailRuns.length > 0 ? (
              <div>
                <h3 className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">最近运行</h3>
                <ul className="space-y-1 text-[11.5px] text-[var(--text-2)]">
                  {detailRuns.map((run) => (
                    <li key={run.id} className="flex flex-wrap items-center gap-2">
                      <span>{formatDateTime(run.startedAt)}</span>
                      <Badge tone={RUN_META[run.status].tone}>{RUN_META[run.status].label}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="删除工作流"
        description={deleting ? `确定删除工作流「${deleting.name}」？此操作无法撤销。` : undefined}
        confirmLabel="删除"
        destructive
        busy={deleteMutation.isPending}
        onConfirm={confirmDelete}
      />
    </PageLayout>
  );
}
