import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ScheduleRepeat,
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTaskView,
} from "@hl/contracts";
import { Clock, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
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
  Select,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

type RunTone = "info" | "success" | "danger" | "warning" | "neutral";

const RUN_META: Record<ScheduledTaskRunView["status"], { label: string; tone: RunTone }> = {
  running: { label: "运行中", tone: "info" },
  succeeded: { label: "成功", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  interrupted: { label: "已中断", tone: "neutral" },
  missed: { label: "已错过", tone: "warning" },
};

interface BotChoice {
  id: string;
  name: string;
  status: string;
}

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

function nextLabel(task: ScheduledTaskView): string {
  if (!task.enabled) return "已暂停";
  if (task.trigger) {
    return task.lastTriggeredAt ? `最近触发 ${formatDateTime(task.lastTriggeredAt)}` : "等待事件触发";
  }
  if (task.nextRunAt <= 0) return "已结束";
  const diff = task.nextRunAt - Date.now();
  if (diff <= 0) return "即将执行";
  if (diff < 60_000) return `${Math.ceil(diff / 1000)} 秒后执行`;
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)} 分钟后执行`;
  if (diff < 86_400_000) return `${Math.ceil(diff / 3_600_000)} 小时后执行`;
  return `${formatDateTime(task.nextRunAt)} 执行`;
}

function TaskFormModal({
  task,
  bots,
  activeBotId,
  saving,
  onClose,
  onSave,
}: {
  task: ScheduledTaskView | null;
  bots: BotChoice[];
  activeBotId: string | null;
  saving: boolean;
  onClose: () => void;
  onSave: (input: ScheduledTaskInput) => Promise<void>;
}) {
  const activeBots = bots.filter((bot) => bot.status === "active");
  const botChoices = activeBots.length > 0 ? activeBots : bots;
  const initialBotId =
    (task?.botId && bots.some((bot) => bot.id === task.botId) ? task.botId : null) ??
    (activeBotId && bots.some((bot) => bot.id === activeBotId) ? activeBotId : null) ??
    botChoices[0]?.id ??
    activeBotId ??
    "";

  const [name, setName] = useState(task?.name ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [botId, setBotId] = useState(initialBotId);
  const [repeat, setRepeat] = useState<ScheduleRepeat>(task?.repeat ?? "daily");
  const [time, setTime] = useState(task?.time ?? "09:00");
  const [cron, setCron] = useState(task?.cron ?? "0 9 * * 1-5");
  const [weekday, setWeekday] = useState(task?.weekday ?? 1);
  const [endDate, setEndDate] = useState(task?.endDate ?? "");
  const [formError, setFormError] = useState<string | null>(null);
  const workflowMode = Boolean(task?.workflowId);
  const targetBotId = botId || activeBotId || "";
  const valid =
    name.trim().length > 0 &&
    (workflowMode ? Boolean(task?.workflowId) : prompt.trim().length > 0 && Boolean(targetBotId)) &&
    (repeat === "cron" ? cron.trim().length > 0 : time.trim().length > 0);

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setFormError(null);
    const schedule =
      repeat === "cron"
        ? { cron: cron.trim() }
        : { time, ...(repeat === "weekly" ? { weekday } : {}) };
    const input: ScheduledTaskInput = {
      name: name.trim(),
      ...(workflowMode && task?.workflowId
        ? { workflowId: task.workflowId }
        : { prompt: prompt.trim(), botId: targetBotId }),
      repeat,
      ...schedule,
      ...(endDate.trim() ? { endDate: endDate.trim() } : {}),
      trigger: task?.trigger ?? null,
    };
    try {
      await onSave(input);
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
      title={task ? "编辑定时任务" : "新建定时任务"}
      description="到点后由 Bot 自动执行指令；时间使用本地时区。"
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
            data-testid="scheduled-task-save"
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {formError ? <ErrorState title="保存失败" message={formError} /> : null}
        <div>
          <FieldLabel htmlFor="scheduled-task-name">任务名称</FieldLabel>
          <Input
            id="scheduled-task-name"
            data-testid="scheduled-task-name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：看看今日股票"
          />
        </div>

        {workflowMode ? (
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
            该任务绑定工作流 <span className="font-mono text-[var(--text-1)]">{task?.workflowId}</span>，保存后仍按工作流执行。
          </div>
        ) : (
          <>
            <div>
              <FieldLabel htmlFor="scheduled-task-prompt">定时指令</FieldLabel>
              <Textarea
                id="scheduled-task-prompt"
                data-testid="scheduled-task-prompt"
                value={prompt}
                maxLength={2000}
                rows={5}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="到点后发给 Bot 的指令…"
              />
              <div className="mt-1 text-right text-[11px] text-[var(--text-3)]">{prompt.length}/2000</div>
            </div>
            {botChoices.length > 0 ? (
              <div>
                <FieldLabel htmlFor="scheduled-task-bot">执行 Bot</FieldLabel>
                <Select
                  id="scheduled-task-bot"
                  value={botId}
                  onChange={(event) => setBotId(event.target.value)}
                >
                  {botChoices.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}（{bot.id}）
                    </option>
                  ))}
                </Select>
              </div>
            ) : (
              <p className="text-[12px] text-[var(--text-3)]">没有可用的 Bot，请先创建或启用 Bot。</p>
            )}
          </>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="scheduled-task-repeat">重复</FieldLabel>
            <Select
              id="scheduled-task-repeat"
              value={repeat}
              onChange={(event) => setRepeat(event.target.value as ScheduleRepeat)}
            >
              <option value="once">一次</option>
              <option value="daily">每天</option>
              <option value="weekly">每周</option>
              <option value="cron">Cron 表达式</option>
            </Select>
          </div>
          {repeat === "cron" ? (
            <div>
              <FieldLabel htmlFor="scheduled-task-cron">Cron 表达式</FieldLabel>
              <Input
                id="scheduled-task-cron"
                data-testid="scheduled-task-cron"
                value={cron}
                onChange={(event) => setCron(event.target.value)}
                placeholder="0 9 * * 1-5"
                className="font-mono"
              />
            </div>
          ) : (
            <div>
              <FieldLabel htmlFor="scheduled-task-time">时间</FieldLabel>
              <Input
                id="scheduled-task-time"
                type="time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
              />
            </div>
          )}
          {repeat === "weekly" ? (
            <div>
              <FieldLabel htmlFor="scheduled-task-weekday">星期</FieldLabel>
              <Select
                id="scheduled-task-weekday"
                value={weekday}
                onChange={(event) => setWeekday(Number(event.target.value))}
              >
                {WEEKDAYS.map((label, index) => (
                  <option key={label} value={index}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}
          <div>
            <FieldLabel htmlFor="scheduled-task-end-date">有效期至（可选）</FieldLabel>
            <Input
              id="scheduled-task-end-date"
              type="date"
              value={endDate}
              onChange={(event) => setEndDate(event.target.value)}
            />
          </div>
        </div>
      </div>
    </Modal>
  );
}

export function ScheduledPage() {
  const {
    bots,
    activeBotId,
    isLoading: botsLoading,
    error: botsError,
    refetch: refetchBots,
  } = useActiveBot();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<ScheduledTaskView | "new" | null>(null);
  const [deleting, setDeleting] = useState<ScheduledTaskView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const viewQuery = useQuery({
    queryKey: ["scheduled-tasks", activeBotId],
    queryFn: () => api.scheduledTasks(activeBotId ?? undefined),
    enabled: Boolean(activeBotId),
  });
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["scheduled-tasks", activeBotId] });

  const saveMutation = useMutation({
    mutationFn: ({ id, input }: { id: string | null; input: ScheduledTaskInput }) =>
      id ? api.scheduledTaskUpdate(id, input) : api.scheduledTaskCreate(input),
    onSuccess: async (saved) => {
      setActionError(null);
      setEditing(null);
      toast.success(saved.webhookToken ? "任务已保存，请妥善保存 Webhook 令牌" : "任务已保存");
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error)),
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
    deleteMutation.isPending;

  const view = viewQuery.data;
  const tasks = view?.tasks ?? [];
  const runs = view?.runs ?? [];
  const botChoices: BotChoice[] =
    view && view.bots.length > 0
      ? view.bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }))
      : bots.map((bot) => ({ id: bot.id, name: bot.name, status: bot.status }));
  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  for (const bot of view?.bots ?? []) botNames.set(bot.id, bot.name);

  const lastRunByTask = new Map<string, ScheduledTaskRunView>();
  for (const run of runs) {
    const previous = lastRunByTask.get(run.taskId);
    if (!previous || run.startedAt > previous.startedAt) lastRunByTask.set(run.taskId, run);
  }

  async function confirmDelete(): Promise<void> {
    if (!deleting) return;
    try {
      await deleteMutation.mutateAsync(deleting.id);
      setDeleting(null);
    } catch {
      // 错误已由 onError 记录并在页面展示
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
  } else if (!activeBotId) {
    body = (
      <EmptyState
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
        {tasks.length === 0 ? (
          <EmptyState
            icon={<Clock size={20} />}
            title="还没有定时任务"
            description="新建一个任务，让它到点自动执行；支持一次、每天、每周与 Cron。"
            action={
              <Button variant="primary" icon={<Plus size={13} />} onClick={() => setEditing("new")}>
                新建任务
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {tasks.map((task) => {
              const lastRun = lastRunByTask.get(task.id);
              const runMeta = lastRun ? RUN_META[lastRun.status] : null;
              return (
                <Card key={task.id} className="p-4" data-testid="scheduled-task-card">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">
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
                        {runMeta ? <Badge tone={runMeta.tone}>{runMeta.label}</Badge> : null}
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
                        <span>{nextLabel(task)}</span>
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
      </div>
    );
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Clock size={16} className="text-[var(--text-2)]" />}
          title="定时任务"
          subtitle="到点自动交给 Bot 执行，支持每天、每周、一次与 Cron 计划"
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
                onClick={() => setEditing("new")}
                data-testid="scheduled-task-create"
              >
                新建任务
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="scheduled-tasks-page">{body}</div>

      {editing !== null ? (
        <TaskFormModal
          key={editing === "new" ? "new" : editing.id}
          task={editing === "new" ? null : editing}
          bots={botChoices}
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
