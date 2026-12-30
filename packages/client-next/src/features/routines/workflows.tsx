import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkflowDefinition, WorkflowRunView } from "@hl/contracts";
import { ListChecks, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  BotSwitcher,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";
import {
  WORKFLOW_TEMPLATES,
  workflowTemplateInput,
} from "./workflow-templates.ts";
import {
  WorkflowEditorModal,
  type WorkflowBotChoice,
} from "./workflow-editor.tsx";
import { WorkflowRunCard } from "./workflow-runs.tsx";

function stepSummary(step: WorkflowDefinition["steps"][number]): string {
  if (step.type === "agent") return `${step.label || step.id}：${step.prompt || "未设置指令"}`;
  if (step.type === "condition") return `${step.label || step.id}：${step.expression}`;
  if (step.type === "approval") return `${step.label || step.id}：${step.title}`;
  if (step.type === "notify") return `${step.label || step.id}：${step.message}`;
  return `${step.label || step.id}：${
    step.untilCron ? `等待至 ${step.untilCron}` : `等待 ${step.durationMs ?? 0}ms`
  }`;
}

export function WorkflowsPage() {
  const {
    bots,
    activeBotId,
    scopeBotId,
    setScopeBotId,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();
  const queryClient = useQueryClient();
  const scopeKey = scopeBotId ?? "all";
  const [tab, setTab] = useState<"definitions" | "runs" | "approvals">("definitions");
  const [editing, setEditing] = useState<WorkflowDefinition | "new" | null>(null);
  const [detail, setDetail] = useState<WorkflowDefinition | null>(null);
  const [deleting, setDeleting] = useState<WorkflowDefinition | null>(null);
  const [webhookToken, setWebhookToken] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const viewQuery = useQuery({
    queryKey: ["workflows", scopeKey],
    queryFn: () => api.workflows(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const triggersQuery = useQuery({
    queryKey: ["scheduled-tasks", scopeKey],
    queryFn: () => api.scheduledTasks(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const invalidate = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ["workflows"] });
  };
  const invalidateTriggers = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });
  };

  const saveMutation = useMutation({
    mutationFn: ({ id, definition }: { id: string | null; definition: Partial<WorkflowDefinition> }) =>
      id ? api.workflowUpdate(id, definition) : api.workflowCreate(definition),
    onSuccess: async () => {
      setActionError(null);
      toast.success("工作流已保存");
      await invalidate();
    },
    onError: (error) => {
      const message = errorMessage(error);
      setActionError(message);
      toast.error(message);
    },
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
      toast.success("已停止运行");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const retryMutation = useMutation({
    mutationFn: (runId: string) => api.workflowRetry(runId),
    onSuccess: async () => {
      setActionError(null);
      toast.success("已重新运行");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const approveMutation = useMutation({
    mutationFn: ({ id, approved }: { id: string; approved: boolean }) =>
      api.resolveApproval(id, approved),
    onSuccess: async (_data, variables) => {
      setActionError(null);
      toast.success(variables.approved ? "已批准" : "已拒绝");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const busy =
    saveMutation.isPending ||
    toggleMutation.isPending ||
    runMutation.isPending ||
    deleteMutation.isPending ||
    cancelMutation.isPending ||
    retryMutation.isPending ||
    approveMutation.isPending;

  const view = viewQuery.data;
  const workflows = view?.workflows ?? [];
  const runs = [...(view?.runs ?? [])].sort((a, b) => b.startedAt - a.startedAt);
  const approvals = runs.filter((run) => run.status === "waiting_approval");
  const triggers = (triggersQuery.data?.tasks ?? []).filter((task) => Boolean(task.workflowId));
  const botChoices: WorkflowBotChoice[] =
    view && view.bots.length > 0
      ? view.bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }))
      : bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }));
  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  for (const bot of view?.bots ?? []) botNames.set(bot.id, bot.name);
  const ownerBotId =
    (activeBotId && botChoices.some((bot) => bot.id === activeBotId && bot.status === "active")
      ? activeBotId
      : null) ??
    botChoices.find((bot) => bot.status === "active")?.id ??
    activeBotId ??
    bots[0]?.id ??
    "";

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    try {
      await deleteMutation.mutateAsync(deleting.id);
      setDeleting(null);
    } catch {
      // 错误已由 onError 记录并在页面展示
    }
  }

  async function addTrigger(
    workflowId: string,
    mode: "cron" | "file" | "webhook",
    options?: { cron?: string; path?: string },
  ): Promise<void> {
    const saved = await api.scheduledTaskCreate({
      name: "工作流触发器",
      workflowId,
      ...(mode === "cron"
        ? { repeat: "cron" as const, cron: options?.cron || "0 9 * * 1-5" }
        : {
            repeat: "daily" as const,
            time: "09:00",
            ...(mode === "file"
              ? {
                  trigger: {
                    type: "file" as const,
                    paths: [options?.path ?? ""],
                    debounceMs: 1000,
                  },
                }
              : { trigger: { type: "webhook" as const } }),
          }),
    });
    if (saved.webhookToken) setWebhookToken(saved.webhookToken);
    await invalidateTriggers();
    toast.success("触发器已添加");
  }

  async function createFromTemplate(template: (typeof WORKFLOW_TEMPLATES)[number]): Promise<void> {
    try {
      await saveMutation.mutateAsync({
        id: null,
        definition: workflowTemplateInput(template, ownerBotId),
      });
    } catch {
      // 错误已由 onError 记录并在页面展示
    }
  }

  function renderRun(run: WorkflowRunView): ReactNode {
    return (
      <WorkflowRunCard
        key={run.id}
        run={run}
        busy={busy}
        onApprove={(id, approved) => approveMutation.mutate({ id, approved })}
        onCancel={(id) => cancelMutation.mutate(id)}
        onRetry={(id) => retryMutation.mutate(id)}
      />
    );
  }

  const detailTriggers = detail ? triggers.filter((task) => task.workflowId === detail.id) : [];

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
  } else if (bots.length === 0) {
    body = (
      <EmptyState
        fill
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
      <div className="space-y-4">
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}
        <Tabs
          value={tab}
          onValueChange={(value) =>
            setTab(value === "runs" ? "runs" : value === "approvals" ? "approvals" : "definitions")
          }
        >
          <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
            <TabsTrigger value="definitions" className="shrink-0 whitespace-nowrap">
              流程定义 ({workflows.length})
            </TabsTrigger>
            <TabsTrigger value="runs" className="shrink-0 whitespace-nowrap">
              运行记录 ({runs.length})
            </TabsTrigger>
            <TabsTrigger value="approvals" className="shrink-0 whitespace-nowrap">
              待我审批 ({approvals.length})
            </TabsTrigger>
          </TabsList>

          <TabsContent value="definitions" className="mt-4 space-y-3">
            {workflows.length === 0 ? (
              <div className="flex min-h-[calc(100dvh-300px)] flex-col items-center justify-center gap-3">
                <EmptyState
                  icon={<ListChecks size={20} />}
                  title="还没有工作流"
                  description="从模板开始，或新建后逐步添加步骤。"
                  action={
                    <Button variant="primary" icon={<Plus size={13} />} onClick={() => setEditing("new")}>
                      新建工作流
                    </Button>
                  }
                />
                <div className="flex flex-wrap justify-center gap-2">
                  {WORKFLOW_TEMPLATES.map((template) => (
                    <Button
                      key={template.name}
                      variant="secondary"
                      size="xs"
                      disabled={busy || !ownerBotId}
                      onClick={() => void createFromTemplate(template)}
                    >
                      从「{template.name}」开始
                    </Button>
                  ))}
                </div>
              </div>
            ) : (
              workflows.map((workflow) => (
                <Card key={workflow.id} className="p-4" data-testid="workflow-card">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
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
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => setEditing(workflow)}
                    >
                      编辑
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
              ))
            )}
          </TabsContent>

          <TabsContent value="runs" className="mt-4 space-y-2">
            {runs.length === 0 ? (
              <EmptyState
                fill
                icon={<ListChecks size={20} />}
                title="还没有运行记录"
                description="手动运行或触发器启动后会出现在这里。"
              />
            ) : (
              runs.map(renderRun)
            )}
          </TabsContent>

          <TabsContent value="approvals" className="mt-4 space-y-2">
            {approvals.length === 0 ? (
              <EmptyState
                fill
                icon={<ListChecks size={20} />}
                title="没有待审批的运行"
                description="工作流执行到人工卡点时，会在这里等待你批准或拒绝。"
              />
            ) : (
              approvals.map(renderRun)
            )}
          </TabsContent>
        </Tabs>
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
              {bots.length > 0 ? (
                <BotSwitcher
                  bots={bots}
                  activeBotId={scopeBotId}
                  includeAll
                  onChange={(value) => setScopeBotId(value === "all" ? null : value)}
                />
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw size={13} />}
                disabled={botsLoading}
                loading={viewQuery.isFetching && !viewQuery.isLoading}
                onClick={() => void viewQuery.refetch()}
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
                onClick={() => setEditing("new")}
                data-testid="workflow-create"
                aria-label="新建工作流"
                title="新建工作流"
              >
                <span className="hidden sm:inline">新建工作流</span>
              </Button>
            </>
          }
        />
      }
    >
      {webhookToken ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
          <span className="font-medium">Webhook token（仅显示一次）：</span>
          <code className="min-w-0 flex-1 break-all font-mono text-[11.5px]">{webhookToken}</code>
          <Button size="xs" variant="ghost" onClick={() => setWebhookToken(null)}>
            知道了
          </Button>
        </div>
      ) : null}
      <div data-testid="workflows-page">{body}</div>

      {editing !== null ? (
        <WorkflowEditorModal
          key={editing === "new" ? "new" : editing.id}
          initial={editing === "new" ? null : editing}
          bots={botChoices}
          triggers={editing === "new" ? [] : triggers.filter((task) => task.workflowId === editing.id)}
          currentBotId={ownerBotId}
          saving={saveMutation.isPending}
          onClose={() => setEditing(null)}
          onSave={async (definition) => {
            await saveMutation.mutateAsync({
              id: editing === "new" ? null : editing.id,
              definition,
            });
            setEditing(null);
          }}
          onAddTrigger={addTrigger}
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
                      <span className="font-mono text-[11px] text-[var(--text-3)]">{index + 1}</span>
                      <span className="text-[12.5px] font-medium text-[var(--text-1)]">
                        {step.label || step.id}
                      </span>
                      <Badge tone="outline">{step.type}</Badge>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                      {stepSummary(step)}
                    </p>
                  </li>
                ))}
              </ol>
            )}

            {detailTriggers.length > 0 ? (
              <div>
                <h3 className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">触发器</h3>
                <ul className="space-y-1 text-[11.5px] text-[var(--text-2)]">
                  {detailTriggers.map((task) => (
                    <li key={task.id} className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{task.name}</span>
                      <Badge tone={task.enabled ? "success" : "neutral"}>
                        {task.enabled ? "启用" : "暂停"}
                      </Badge>
                      {task.nextRunAt > 0 && !task.trigger ? (
                        <span className="text-[11px] text-[var(--text-3)]">
                          {formatDateTime(task.nextRunAt)}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div>
              <h3 className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">运行记录</h3>
              {runs.filter((run) => run.workflowId === detail.id).length === 0 ? (
                <p className="text-[11.5px] text-[var(--text-3)]">还没有运行记录。</p>
              ) : (
                <div className="space-y-2">
                  {runs
                    .filter((run) => run.workflowId === detail.id)
                    .slice(0, 8)
                    .map(renderRun)}
                </div>
              )}
            </div>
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


