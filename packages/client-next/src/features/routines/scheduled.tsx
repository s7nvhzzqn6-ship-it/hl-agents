import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTaskView,
} from "@hl/contracts";
import { Clock, Copy, Pencil, Play, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  BotSwitcher,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { ScheduledTaskFormModal, type ScheduledBotChoice } from "./scheduled-form.tsx";
import { RUN_META, ScheduledRunsTab } from "./scheduled-runs.tsx";
import { useActiveBot } from "./use-active-bot.ts";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function repeatLabel(task: ScheduledTaskView): string {
  if (task.trigger?.type === "file") return `文件变化 · ${task.trigger.paths.length} 个路径`;
  if (task.trigger?.type === "webhook") {
    return task.trigger.description ? `Webhook · ${task.trigger.description}` : "Webhook";
  }
  if (task.repeat === "cron") return `Cron ${task.cron ?? ""}`;
  if (task.repeat === "weekly") return `每周${WEEKDAYS[task.weekday ?? 1] ?? "周一"} ${task.time ?? ""}`;
  if (task.repeat === "once") return `一次 ${task.time ?? ""}`;
  return `每天 ${task.time ?? ""}`;
}

function nextLabel(task: ScheduledTaskView, now: number): string {
  if (!task.enabled) return "已暂停";
  if (task.trigger) {
    return task.lastTriggeredAt ? `最近触发 ${formatDateTime(task.lastTriggeredAt)}` : "等待事件触发";
  }
  if (task.nextRunAt <= 0) return "已结束";
  const diff = task.nextRunAt - now;
  if (diff <= 0) return "即将执行";
  if (diff < 60_000) return `${Math.ceil(diff / 1000)} 秒后执行`;
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)} 分钟后执行`;
  if (diff < 86_400_000) return `${Math.ceil(diff / 3_600_000)} 小时后执行`;
  return `${formatDateTime(task.nextRunAt)} 执行`;
}

export function ScheduledPage() {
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
  const [tab, setTab] = useState<"tasks" | "runs">("tasks");
  const [filter, setFilter] = useState<"all" | "running" | "paused">("all");
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [editing, setEditing] = useState<ScheduledTaskView | "new" | null>(null);
  const [deleting, setDeleting] = useState<ScheduledTaskView | null>(null);
  const [webhookHint, setWebhookHint] = useState<{ id: string; token: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const viewQuery = useQuery({
    queryKey: ["scheduled-tasks", scopeKey],
    queryFn: () => api.scheduledTasks(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const workflowsQuery = useQuery({
    queryKey: ["workflows", scopeKey],
    queryFn: () => api.workflows(scopeBotId ?? undefined),
    enabled: !botsLoading,
  });
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const saveMutation = useMutation({
    mutationFn: ({ id, input }: { id: string | null; input: ScheduledTaskInput }) =>
      id ? api.scheduledTaskUpdate(id, input) : api.scheduledTaskCreate(input),
    onSuccess: async (saved) => {
      setActionError(null);
      setEditing(null);
      if (saved.webhookToken) {
        setWebhookHint({ id: saved.id, token: saved.webhookToken });
        toast.success("任务已保存，请复制一次性 Webhook 令牌");
      } else {
        toast.success("任务已保存");
      }
      await invalidate();
    },
    onError: (error) => {
      setActionError(errorMessage(error));
      toast.error(errorMessage(error));
    },
  });
  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.scheduledTaskSetEnabled(id, enabled),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const runMutation = useMutation({
    mutationFn: (id: string) => api.scheduledTaskRunNow(id),
    onSuccess: async () => {
      setActionError(null);
      toast.success("已触发立即运行");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const rotateMutation = useMutation({
    mutationFn: (id: string) => api.scheduledTaskRotateWebhookToken(id),
    onSuccess: async (rotated) => {
      setActionError(null);
      if (rotated.webhookToken) setWebhookHint({ id: rotated.id, token: rotated.webhookToken });
      toast.success("Webhook 令牌已轮换");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.scheduledTaskDelete(id),
    onSuccess: async () => {
      setActionError(null);
      toast.success("任务已删除");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const busy =
    saveMutation.isPending ||
    toggleMutation.isPending ||
    runMutation.isPending ||
    rotateMutation.isPending ||
    deleteMutation.isPending;

  const view = viewQuery.data;
  const tasks = view?.tasks ?? [];
  const runs = view?.runs ?? [];
  const workflows = workflowsQuery.data?.workflows ?? [];
  const botChoices: ScheduledBotChoice[] =
    view && view.bots.length > 0
      ? view.bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }))
      : bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }));
  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  for (const bot of view?.bots ?? []) botNames.set(bot.id, bot.name);

  const runningIds = useMemo(
    () => new Set(runs.filter((run) => run.status === "running").map((run) => run.taskId)),
    [runs],
  );
  const lastRunByTask = new Map<string, ScheduledTaskRunView>();
  for (const run of runs) {
    const previous = lastRunByTask.get(run.taskId);
    if (!previous || run.startedAt > previous.startedAt) lastRunByTask.set(run.taskId, run);
  }

  const keyword = search.trim().toLowerCase();
  const filtered = tasks.filter((task) => {
    if (filter === "running" && !runningIds.has(task.id)) return false;
    if (filter === "paused" && task.enabled) return false;
    if (!keyword) return true;
    return (
      task.name.toLowerCase().includes(keyword) ||
      (task.prompt ?? "").toLowerCase().includes(keyword) ||
      (botNames.get(task.botId ?? "") ?? "").toLowerCase().includes(keyword)
    );
  });

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    try {
      await deleteMutation.mutateAsync(deleting.id);
      setDeleting(null);
    } catch {
      // 错误已由 onError 记录并在页面展示
    }
  }

  async function copyWebhookUrl(id: string, token: string): Promise<void> {
    const url = `${window.location.origin}/api/triggers/webhook/${id}?token=${token}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Webhook 地址已复制");
      setWebhookHint(null);
    } catch {
      toast.error("复制失败，请手动选择文本复制");
    }
  }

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
        icon={<Clock size={20} />}
        title="没有可用的 Bot"
        description="请先到「助理团队」创建或启用一个 Bot，再设置定时任务。"
      />
    );
  } else if (viewQuery.isLoading) {
    body = <LoadingState label="正在加载定时任务…" />;
  } else if (viewQuery.error) {
    body = (
      <ErrorState
        title="加载定时任务失败"
        message={errorMessage(viewQuery.error)}
        onRetry={() => void viewQuery.refetch()}
      />
    );
  } else {
    body = (
      <div className="space-y-4">
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}
        <Tabs value={tab} onValueChange={(value) => setTab(value === "runs" ? "runs" : "tasks")}>
          <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
            <TabsTrigger value="tasks" className="shrink-0 whitespace-nowrap">
              定时任务 ({tasks.length})
            </TabsTrigger>
            <TabsTrigger
              value="runs"
              data-testid="scheduled-task-runs-tab"
              className="shrink-0 whitespace-nowrap"
            >
              运行记录 ({runs.length})
            </TabsTrigger>
          </TabsList>
          <TabsContent value="tasks" className="mt-4 space-y-3">
            {tasks.length === 0 ? (
              <EmptyState
                fill
                icon={<Clock size={20} />}
                title="还没有定时任务"
                description="新建一个任务，让它到点自动执行；支持一次、每天、每周、Cron、文件变化与 Webhook。"
                action={
                  <Button variant="primary" icon={<Plus size={13} />} onClick={() => setEditing("new")}>
                    新建任务
                  </Button>
                }
              />
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      ["all", `全部 (${tasks.length})`],
                      ["running", `运行中 (${runningIds.size})`],
                      ["paused", `已暂停 (${tasks.filter((task) => !task.enabled).length})`],
                    ] as const
                  ).map(([key, label]) => (
                    <Button
                      key={key}
                      size="xs"
                      variant={filter === key ? "primary" : "secondary"}
                      onClick={() => setFilter(key)}
                    >
                      {label}
                    </Button>
                  ))}
                  <div className="relative ml-auto min-w-[180px] flex-1 sm:max-w-xs">
                    <Search
                      size={12}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                    />
                    <Input
                      value={search}
                      aria-label="搜索任务"
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="搜索任务…"
                      className="h-8 pl-7"
                    />
                  </div>
                </div>
                {filtered.length === 0 ? (
                  <EmptyState
                    icon={<Clock size={20} />}
                    title="没有匹配的任务"
                    description="调整筛选或搜索条件后再试。"
                  />
                ) : (
                  <div className="space-y-3">
                    {filtered.map((task) => {
                      const lastRun = lastRunByTask.get(task.id);
                      const runMeta = lastRun ? RUN_META[lastRun.status] : null;
                      return (
                        <Card key={task.id} className="p-4" data-testid="scheduled-task-card">
                          <div className="flex flex-wrap items-start gap-3">
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <h2 className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                                  {task.name}
                                </h2>
                                <Badge tone="outline">
                                  {task.workflowId
                                    ? "工作流"
                                    : task.botId
                                      ? botNames.get(task.botId) ?? task.botId
                                      : "未知 Bot"}
                                </Badge>
                                {!task.enabled ? <Badge tone="neutral">已暂停</Badge> : null}
                                {runningIds.has(task.id) ? <Badge tone="info">运行中</Badge> : null}
                                {runMeta ? <Badge tone={runMeta.tone}>{runMeta.label}</Badge> : null}
                                {task.silent ? <Badge tone="outline">静默</Badge> : null}
                              </div>
                              <p className="line-clamp-2 text-[12px] leading-5 text-[var(--text-2)]">
                                {task.prompt ??
                                  (task.workflowId ? `触发工作流：${task.workflowId}` : "未设置指令")}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--text-3)]">
                                <span className="inline-flex items-center gap-1">
                                  <Clock size={12} />
                                  {repeatLabel(task)}
                                </span>
                                {!task.trigger && task.endDate ? (
                                  <span>有效期至 {task.endDate}</span>
                                ) : null}
                                <span>{nextLabel(task, now)}</span>
                                {lastRun ? (
                                  <span>最近运行：{formatDateTime(lastRun.startedAt)}</span>
                                ) : task.lastRunAt ? (
                                  <span>上次运行：{formatDateTime(task.lastRunAt)}</span>
                                ) : null}
                              </div>
                              {lastRun?.summary ? (
                                <p className="line-clamp-2 whitespace-pre-wrap text-[11.5px] leading-5 text-[var(--text-2)]">
                                  {lastRun.summary}
                                </p>
                              ) : null}
                              {lastRun?.error ? (
                                <p className="break-words text-[11.5px] leading-5 text-[var(--danger)]">
                                  {lastRun.error === "MISSED_WINDOW"
                                    ? "超过 24 小时补跑窗口，本次触发未执行"
                                    : lastRun.error}
                                </p>
                              ) : null}
                            </div>
                            <Switch
                              checked={task.enabled}
                              disabled={busy}
                              aria-label={task.enabled ? `暂停 ${task.name}` : `启用 ${task.name}`}
                              onCheckedChange={(checked) =>
                                toggleMutation.mutate({ id: task.id, enabled: checked })
                              }
                            />
                          </div>
                          <div className="mt-3 flex flex-wrap justify-end gap-1.5 border-t border-[var(--hairline)] pt-2.5">
                            {task.trigger?.type === "webhook" ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                icon={<RefreshCw size={12} />}
                                disabled={busy}
                                onClick={() => rotateMutation.mutate(task.id)}
                              >
                                轮换 Token
                              </Button>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="xs"
                              icon={<Play size={12} />}
                              disabled={busy}
                              onClick={() => runMutation.mutate(task.id)}
                              data-testid="scheduled-task-run-now"
                            >
                              立即运行
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              icon={<Pencil size={12} />}
                              disabled={busy}
                              onClick={() => setEditing(task)}
                            >
                              编辑
                            </Button>
                            <Button
                              variant="danger-ghost"
                              size="xs"
                              icon={<Trash2 size={12} />}
                              disabled={busy}
                              onClick={() => setDeleting(task)}
                            >
                              删除
                            </Button>
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </TabsContent>
          <TabsContent value="runs" className="mt-4">
            <ScheduledRunsTab runs={runs} botNames={botNames} />
          </TabsContent>
        </Tabs>
      </div>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Clock size={16} className="text-[var(--text-2)]" />}
          title="定时任务"
          subtitle="到点自动交给 Bot 执行，支持每天、每周、一次、Cron、文件变化与 Webhook"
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
                data-testid="scheduled-task-create"
                aria-label="新建任务"
                title="新建任务"
              >
                <span className="hidden sm:inline">新建任务</span>
              </Button>
            </>
          }
        />
      }
    >
      {webhookHint ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
          <span className="font-medium">Webhook 地址（令牌仅显示一次，请立即复制）：</span>
          <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
            {typeof window !== "undefined" ? window.location.origin : ""}/api/triggers/webhook/
            {webhookHint.id}?token={webhookHint.token}
          </code>
          <Button
            size="xs"
            variant="secondary"
            icon={<Copy size={11} />}
            onClick={() => void copyWebhookUrl(webhookHint.id, webhookHint.token)}
          >
            复制并关闭
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setWebhookHint(null)}>
            关闭
          </Button>
        </div>
      ) : null}
      <div data-testid="scheduled-tasks-page">{body}</div>

      {editing !== null ? (
        <ScheduledTaskFormModal
          key={editing === "new" ? "new" : editing.id}
          task={editing === "new" ? null : editing}
          bots={botChoices}
          workflows={workflows}
          activeBotId={activeBotId}
          saving={saveMutation.isPending}
          onClose={() => setEditing(null)}
          onSave={async (input) => {
            await saveMutation.mutateAsync({
              id: editing === "new" ? null : editing.id,
              input,
            });
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="删除定时任务"
        description={deleting ? `确定删除任务「${deleting.name}」？此操作无法撤销。` : undefined}
        confirmLabel="删除"
        destructive
        busy={deleteMutation.isPending}
        onConfirm={confirmDelete}
      />
    </PageLayout>
  );
}
