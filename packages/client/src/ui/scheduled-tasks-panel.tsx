import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BotOptionView,
  NotificationChannel,
  ScheduleRepeat,
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTasksView,
  ScheduledTaskView,
  WorkflowDefinition,
} from "@hl/contracts";
import { api } from "../core/index.ts";
import { ResizablePanel } from "./dialog-resize.tsx";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";
import { ClockIcon, PencilIcon, PlayIcon, PlusIcon, SearchIcon, TrashIcon, XIcon } from "./icons.tsx";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const RUN_META: Record<
  ScheduledTaskRunView["status"],
  { label: string; chip: string }
> = {
  running: { label: "运行中", chip: "bg-sky-500/10 text-sky-700" },
  succeeded: { label: "成功", chip: "bg-emerald-500/10 text-emerald-700" },
  failed: { label: "失败", chip: "bg-rose-500/10 text-rose-700" },
  interrupted: { label: "已中断", chip: "bg-black/[0.05] text-zinc-500" },
  missed: { label: "已错过", chip: "bg-amber-500/10 text-amber-700" },
};

/** 补跑延迟的简短说明 */
function delayLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `延迟 ${minutes} 分钟补跑`;
  const hours = Math.floor(minutes / 60);
  return `延迟 ${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}补跑`;
}

function repeatLabel(task: ScheduledTaskView): string {
  if (task.repeat === "cron") return `Cron ${task.cron ?? ""}`;
  if (task.repeat === "weekly") return `每周${WEEKDAYS[task.weekday ?? 1]} ${task.time ?? ""}`;
  if (task.repeat === "once") return `一次 ${task.time ?? ""}`;
  return `每天 ${task.time ?? ""}`;
}

function nextLabel(task: ScheduledTaskView, now: number): string {
  if (!task.enabled) return "已暂停";
  if (task.trigger) return task.lastTriggeredAt ? `最近触发 ${new Date(task.lastTriggeredAt).toLocaleString("zh-CN")}` : "等待事件触发";
  if (task.nextRunAt <= 0) return "已结束";
  const diff = task.nextRunAt - now;
  if (diff <= 0) return "即将执行";
  if (diff < 60_000) return `${Math.ceil(diff / 1000)} 秒后执行`;
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)} 分钟后执行`;
  if (diff < 86_400_000) return `${Math.ceil(diff / 3_600_000)} 小时后执行`;
  const date = new Date(task.nextRunAt);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())} 执行`;
}

function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-7 w-12 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className="absolute top-1 h-5 w-5 rounded-full bg-white shadow"
      />
    </button>
  );
}

function TaskEditor({
  initial,
  bots,
  workflows,
  currentBotId,
  onSave,
  onClose,
  onError,
}: {
  initial: ScheduledTaskView | null;
  bots: BotOptionView[];
  workflows: WorkflowDefinition[];
  currentBotId: string;
  onSave: (input: ScheduledTaskInput) => Promise<void>;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const activeBots = bots.filter((bot) => bot.status === "active");
  const fallbackBotId = activeBots[0]?.id ?? "";
  const initialBotId =
    initial?.botId && activeBots.some((bot) => bot.id === initial.botId)
      ? initial.botId
      : activeBots.some((bot) => bot.id === currentBotId)
        ? currentBotId
        : fallbackBotId;
  const [name, setName] = useState(initial?.name ?? "");
  const [targetMode, setTargetMode] = useState<"prompt" | "workflow">(initial?.workflowId ? "workflow" : "prompt");
  const [workflowId, setWorkflowId] = useState(initial?.workflowId ?? workflows[0]?.id ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [botId, setBotId] = useState(initialBotId);
  const [repeat, setRepeat] = useState<ScheduleRepeat>(initial?.repeat ?? "daily");
  const [weekday, setWeekday] = useState(initial?.weekday ?? 1);
  const [time, setTime] = useState(initial?.time ?? "09:00");
  const [cron, setCron] = useState(initial?.cron ?? "0 9 * * 1-5");
  const [endDate, setEndDate] = useState(initial?.endDate ?? "");
  const [triggerMode, setTriggerMode] = useState<"schedule" | "file" | "webhook">(
    initial?.trigger?.type ?? "schedule",
  );
  const [watchPaths, setWatchPaths] = useState(
    initial?.trigger?.type === "file" ? initial.trigger.paths.join("\n") : "",
  );
  const [watchEvents, setWatchEvents] = useState<Array<"add" | "change" | "unlink">>(
    initial?.trigger?.type === "file" ? (initial.trigger.events ?? ["add", "change"]) : ["add", "change"],
  );
  const [debounceMs, setDebounceMs] = useState(
    initial?.trigger?.type === "file" ? String(initial.trigger.debounceMs ?? 1000) : "1000",
  );
  const [webhookDescription, setWebhookDescription] = useState(
    initial?.trigger?.type === "webhook" ? (initial.trigger.description ?? "") : "",
  );
  const [channels, setChannels] = useState<NotificationChannel[]>(initial?.notifications ?? []);
  const [silent, setSilent] = useState(initial?.silent ?? false);
  const [connectorId, setConnectorId] = useState("");
  const [connectorTool, setConnectorTool] = useState("");
  const [connectorMessage, setConnectorMessage] = useState("{{task.name}} {{run.status}}：{{run.summary}}");
  const [preview, setPreview] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const model = bots.find((bot) => bot.id === botId)?.model ?? "";

  const valid =
    name.trim().length > 0 &&
    (targetMode === "workflow" ? !!workflowId : prompt.trim().length > 0 && !!botId) &&
    (triggerMode === "schedule"
      ? repeat === "cron"
        ? cron.trim().length > 0
        : !!time
      : triggerMode === "file"
        ? watchPaths.trim().length > 0
        : true);

  useEffect(() => {
    if (triggerMode !== "schedule") return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .scheduledTaskPreview({
          repeat,
          ...(repeat === "cron" ? { cron } : { time, ...(repeat === "weekly" ? { weekday } : {}) }),
          ...(endDate ? { endDate } : {}),
        })
        .then((result) => {
          if (!cancelled) setPreview(result.nextRunAt);
        })
        .catch(() => {
          if (!cancelled) setPreview([]);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [triggerMode, repeat, time, cron, weekday, endDate]);

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        ...(targetMode === "workflow"
          ? { workflowId }
          : { prompt: prompt.trim(), botId }),
        repeat,
        notifications: channels,
        silent,
        ...(triggerMode === "schedule"
          ? {
              ...(repeat === "cron"
                ? { cron: cron.trim() }
                : { time, ...(repeat === "weekly" ? { weekday } : {}) }),
              ...(endDate ? { endDate } : {}),
              trigger: null,
            }
          : triggerMode === "file"
            ? {
                trigger: {
                  type: "file" as const,
                  paths: watchPaths
                    .split(/[\n,]/)
                    .map((value) => value.trim())
                    .filter(Boolean),
                  events: watchEvents,
                  debounceMs: Math.max(0, Number(debounceMs) || 0),
                },
              }
            : {
                trigger: {
                  type: "webhook" as const,
                  ...(webhookDescription.trim() ? { description: webhookDescription.trim() } : {}),
                },
              }),
      });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <ResizablePanel
        storageKey="hl.dialog.size.task-editor"
        defaultWidth={672}
        role="dialog"
        aria-label={initial ? "编辑定时任务" : "新建定时任务"}
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-5 py-4">
          <ClockIcon size={16} className="text-zinc-500" />
          <h2 className="flex-1 text-[15px] font-semibold">
            {initial ? "编辑定时任务" : "新建定时任务"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭编辑"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
          >
            <XIcon size={15} />
          </button>
        </div>

        <div className="thin-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-5">
          <label className="block">
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">任务名称</span>
            <input
              data-testid="scheduled-task-name"
              value={name}
              maxLength={40}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：看看今日股票"
              className="h-10 w-full rounded-xl border border-black/[0.09] px-3 text-[13px] focus:border-black/20 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">执行内容</span>
            <select
              value={targetMode}
              onChange={(event) => setTargetMode(event.target.value as typeof targetMode)}
              className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-3 text-[13px]"
            >
              <option value="prompt">Bot 指令</option>
              <option value="workflow">工作流</option>
            </select>
          </label>

          {targetMode === "workflow" ? (
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">选择工作流</span>
              <select
                value={workflowId}
                onChange={(event) => setWorkflowId(event.target.value)}
                className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-3 text-[13px]"
              >
                {workflows.length === 0 ? <option value="">暂无工作流</option> : null}
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>{workflow.name}</option>
                ))}
              </select>
            </label>
          ) : (
          <label className="block">
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">定时指令</span>
            <textarea
              value={prompt}
              maxLength={2000}
              rows={6}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="到点后发给 Bot 的指令…"
              className="w-full resize-y rounded-xl border border-black/[0.09] p-3 text-[13px] leading-6 focus:border-black/20 focus:outline-none"
            />
            <span className="mt-1 block text-right text-[11.5px] text-zinc-400">{prompt.length}/2000</span>
          </label>
          )}

          {targetMode === "prompt" ? (
          <div className="rounded-xl border border-black/[0.06] bg-zinc-50 p-3">
            <div className="text-[12px] font-medium text-zinc-600">执行 Bot</div>
            <p className="mt-1 text-[12px] text-zinc-700" data-testid="scheduled-task-bot-auto">
              自动使用 {bots.find((bot) => bot.id === botId)?.name ?? "当前 Bot"}
              <span className="ml-1 text-zinc-400">
                {initial?.botId && initial.botId !== botId ? "（沿用原 Bot）" : "（当前 Bot）"}
              </span>
            </p>
            <span className="mt-1.5 block text-[12px] text-zinc-400">
              模型：{model || "未配置"} · 跟随 Bot 配置，任务不单独覆盖模型
            </span>
          </div>
          ) : null}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-black/[0.06] bg-white px-3 py-2.5">
            <input
              type="checkbox"
              checked={silent}
              onChange={(event) => setSilent(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-sky-600"
            />
            <span className="flex flex-col">
              <span className="text-[12px] font-medium text-zinc-700">静默运行</span>
              <span className="text-[12px] leading-5 text-zinc-400">
                开启后运行结果只保留在「运行记录」，不会出现在任何对话窗口。适合定期巡检类任务：让 Bot 判断后按需调用「通知主 Bot」工具来提醒你。
              </span>
            </span>
          </label>

          <div className="rounded-xl border border-black/[0.06] bg-zinc-50 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-medium text-zinc-600">通知通道</span>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setChannels((current) =>
                      current.some((channel) => channel.type === "desktop")
                        ? current
                        : [...current, { type: "desktop" }],
                    )
                  }
                  className="rounded-lg bg-white px-2 py-1 text-[12px] text-zinc-700 ring-1 ring-black/10"
                >
                  + 桌面通知
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setChannels((current) => [
                      ...current,
                      {
                        type: "connector",
                        connectorId: connectorId.trim(),
                        tool: connectorTool.trim(),
                        messageTemplate: connectorMessage,
                      },
                    ])
                  }
                  disabled={!connectorId.trim() || !connectorTool.trim()}
                  className="rounded-lg bg-white px-2 py-1 text-[12px] text-zinc-700 ring-1 ring-black/10 disabled:opacity-40"
                >
                  + 连接器推送
                </button>
              </div>
            </div>
            {channels.length === 0 ? (
              <p className="text-[12px] text-zinc-400">未配置时只保留应用内运行记录</p>
            ) : (
              <ul className="space-y-1.5">
                {channels.map((channel, index) => (
                  <li
                    key={index}
                    className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[12px] text-zinc-600"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {channel.type === "desktop"
                        ? "桌面系统通知"
                        : channel.type === "connector"
                          ? `连接器 ${channel.connectorId} · ${channel.tool}`
                          : `技能 ${channel.botId} · ${channel.skillName}`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setChannels((current) => current.filter((_, i) => i !== index))}
                      className="text-zinc-400 hover:text-rose-600"
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                value={connectorId}
                aria-label="连接器 id"
                onChange={(event) => setConnectorId(event.target.value)}
                placeholder="连接器 id"
                className="h-8 rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
              />
              <input
                value={connectorTool}
                aria-label="工具名"
                onChange={(event) => setConnectorTool(event.target.value)}
                placeholder="工具名"
                className="h-8 rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
              />
              <input
                value={connectorMessage}
                aria-label="消息模板"
                onChange={(event) => setConnectorMessage(event.target.value)}
                placeholder="消息模板"
                className="h-8 rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
              />
            </div>
            <p className="mt-1.5 text-[11.5px] text-zinc-400">
              支持变量：{'{{task.name}}'}、{'{{run.status}}'}、{'{{run.summary}}'}、{'{{run.error}}'}；密钥请存在保险库，并在连接器通道的 secrets 中声明字段。
            </p>
          </div>

          <label className="block">
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">触发方式</span>
            <select
              data-testid="scheduled-task-trigger-mode"
              value={triggerMode}
              onChange={(event) => setTriggerMode(event.target.value as typeof triggerMode)}
              className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-3 text-[13px] focus:outline-none"
            >
              <option value="schedule">定时触发</option>
              <option value="file">文件变化</option>
              <option value="webhook">Webhook</option>
            </select>
          </label>

          {triggerMode === "file" ? (
            <div className="space-y-3 rounded-xl border border-black/[0.06] bg-zinc-50 p-3">
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">
                  监视路径（绝对路径，每行一个）
                </span>
                <textarea
                  data-testid="scheduled-task-watch-paths"
                  rows={3}
                  value={watchPaths}
                  onChange={(event) => setWatchPaths(event.target.value)}
                  placeholder={"D:\\work\\reports"}
                  className="w-full resize-y rounded-xl border border-black/[0.09] bg-white p-2 font-mono text-[12px] focus:outline-none"
                />
              </label>
              <div className="flex flex-wrap items-center gap-3 text-[12px] text-zinc-600">
                {(["add", "change", "unlink"] as const).map((event) => (
                  <label key={event} className="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={watchEvents.includes(event)}
                      onChange={() =>
                        setWatchEvents((current) =>
                          current.includes(event)
                            ? current.filter((value) => value !== event)
                            : [...current, event],
                        )
                      }
                    />
                    {event}
                  </label>
                ))}
                <label className="inline-flex items-center gap-1">
                  防抖（毫秒）
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    value={debounceMs}
                    onChange={(event) => setDebounceMs(event.target.value)}
                    className="h-8 w-24 rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
                  />
                </label>
              </div>
              <p className="text-[12px] text-zinc-400">
                路径需在 Bot 工作区内；Windows/macOS 支持目录递归，Linux 仅监视指定目录本身。
              </p>
            </div>
          ) : null}

          {triggerMode === "webhook" ? (
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">备注</span>
              <input
                value={webhookDescription}
                onChange={(event) => setWebhookDescription(event.target.value)}
                maxLength={120}
                placeholder="例如：邮件自动化转发"
                className="h-10 w-full rounded-xl border border-black/[0.09] px-3 text-[13px] focus:outline-none"
              />
            </label>
          ) : null}

          {triggerMode === "schedule" ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">重复</span>
              <select
                value={repeat}
                onChange={(event) => setRepeat(event.target.value as ScheduleRepeat)}
                className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-2 text-[13px] focus:outline-none"
              >
                <option value="once">一次</option>
                <option value="daily">每天</option>
                <option value="weekly">每周</option>
                <option value="cron">Cron 表达式</option>
              </select>
            </label>
            {repeat === "cron" ? (
              <label className="block sm:col-span-3">
                <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">
                  Cron 表达式（分 时 日 月 周）
                </span>
                <input
                  data-testid="scheduled-task-cron"
                  value={cron}
                  onChange={(event) => setCron(event.target.value)}
                  placeholder="0 9 * * 1-5"
                  className="h-10 w-full rounded-xl border border-black/[0.09] px-3 font-mono text-[13px] focus:border-black/20 focus:outline-none"
                />
                <span className="mt-1 block text-[12px] text-zinc-400">
                  {preview.length > 0
                    ? "接下来：" + preview.map((value) => new Date(value).toLocaleString("zh-CN")).join("、")
                    : "例如 0 9 * * 1-5 表示工作日每天 09:00"}
                </span>
              </label>
            ) : null}
            {repeat === "weekly" ? (
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">星期</span>
                <select
                  value={weekday}
                  onChange={(event) => setWeekday(Number(event.target.value))}
                  className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-2 text-[13px] focus:outline-none"
                >
                  {WEEKDAYS.map((label, index) => (
                    <option key={label} value={index}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {repeat !== "cron" ? (
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">时间</span>
                <input
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                  className="h-10 w-full rounded-xl border border-black/[0.09] px-2 text-[13px] focus:outline-none"
                />
              </label>
            ) : null}
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">有效期至</span>
              <input
                type="date"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
                className="h-10 w-full rounded-xl border border-black/[0.09] px-2 text-[13px] focus:outline-none"
              />
              <span className="mt-1 block text-[11.5px] text-zinc-400">留空表示长期有效</span>
            </label>
          </div>
          ) : null}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-black/[0.06] px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-black/[0.05] px-4 py-2 text-[12px] text-zinc-700 hover:bg-black/[0.09]"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="scheduled-task-save"
            disabled={!valid || saving}
            onClick={() => void submit()}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-[12px] text-white hover:bg-zinc-700 disabled:opacity-40"
          >
            {saving ? "保存中…" : "确定"}
          </button>
        </div>
      </ResizablePanel>
    </div>
  );
}

export function ScheduledTasksPage({
  onClose,
  onError,
  refreshToken,
  onOpenWorkflows,
  currentBotId,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken: number;
  onOpenWorkflows?: () => void;
  currentBotId: string;
}) {
  const [view, setView] = useState<ScheduledTasksView | null>(() =>
    readViewCache<ScheduledTasksView>("scheduled:" + currentBotId),
  );
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [tab, setTab] = useState<"tasks" | "runs">("tasks");
  const [filter, setFilter] = useState<"all" | "running" | "paused">("all");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<ScheduledTaskView | "new" | null>(null);
  const [webhookHint, setWebhookHint] = useState<{ id: string; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async (): Promise<void> => {
    try {
      const [next, workflowView] = await Promise.all([
        api.scheduledTasks(currentBotId),
        api.workflows(currentBotId),
      ]);
      setView(writeViewCache("scheduled:" + currentBotId, next));
      setWorkflows(workflowView.workflows);
      if (next.bots.length > 0 && !next.bots.some((bot) => bot.status === "active")) {
        onError("没有可用的 Bot，请先在侧栏创建或启用 Bot");
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  }, [onError, currentBotId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const runningIds = useMemo(
    () => new Set(view?.runs.filter((run) => run.status === "running").map((run) => run.taskId) ?? []),
    [view],
  );
  const botNames = useMemo(
    () => new Map((view?.bots ?? []).map((bot) => [bot.id, bot.name])),
    [view],
  );
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (view?.tasks ?? []).filter((task) => {
      if (filter === "running" && !runningIds.has(task.id)) return false;
      if (filter === "paused" && task.enabled) return false;
      return (
        !query ||
        task.name.toLowerCase().includes(query) ||
        (task.prompt ?? "").toLowerCase().includes(query) ||
        (botNames.get(task.botId ?? "") ?? "").toLowerCase().includes(query)
      );
    });
  }, [view, filter, search, runningIds, botNames]);

  async function act(run: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    try {
      await run();
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function save(input: ScheduledTaskInput): Promise<void> {
    const target = editing;
    const saved =
      target === null || target === "new"
        ? await api.scheduledTaskCreate(input)
        : await api.scheduledTaskUpdate(target.id, input);
    if (saved.webhookToken) setWebhookHint({ id: saved.id, token: saved.webhookToken });
    setEditing(null);
    await load();
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#fbfbfa]" data-testid="scheduled-tasks-page">
      <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] px-5 py-3.5">
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭 定时任务"
          className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05]"
        >
          <XIcon size={15} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold text-zinc-900">定时任务</h1>
          <p className="truncate text-[12px] text-zinc-500">到点自动交给主助手执行，支持 cron、文件变化与 webhook 触发</p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-black/[0.09]"
        >
          刷新
        </button>
        <button
          type="button"
          data-testid="scheduled-task-create"
          disabled={
            busy ||
            ((view?.bots.filter((bot) => bot.status === "active").length ?? 0) === 0 &&
              workflows.length === 0)
          }
          onClick={() => setEditing("new")}
          className="flex h-9 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] text-white hover:bg-zinc-700 disabled:opacity-40"
        >
          <PlusIcon size={13} />
          新建任务
        </button>
        {onOpenWorkflows ? (
          <button
            type="button"
            onClick={onOpenWorkflows}
            className="h-9 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 hover:bg-black/[0.09]"
          >
            工作流
          </button>
        ) : null}
      </header>

      <div className="flex shrink-0 items-center gap-4 border-b border-black/[0.06] px-5">
        {([
          ["tasks", "定时任务"],
          ["runs", "运行记录"],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            data-testid={key === "runs" ? "scheduled-task-runs-tab" : undefined}
            onClick={() => setTab(key)}
            className={
              "border-b-2 py-2.5 text-[13px] transition " +
              (tab === key
                ? "border-zinc-900 font-medium text-zinc-900"
                : "border-transparent text-zinc-500 hover:text-zinc-800")
            }
          >
            {label}
          </button>
        ))}
      </div>

      {webhookHint ? (
        <div className="mx-5 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
          <span className="font-medium">Webhook 地址（token 仅显示一次，请立即复制）：</span>
          <code className="min-w-0 flex-1 truncate font-mono text-[12px]">
            {window.location.origin}/api/triggers/webhook/{webhookHint.id}?token={webhookHint.token}
          </code>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard
                .writeText(
                  window.location.origin + "/api/triggers/webhook/" + webhookHint.id + "?token=" + webhookHint.token,
                )
                .catch(() => undefined);
              setWebhookHint(null);
            }}
            className="rounded-lg bg-amber-900 px-2.5 py-1 text-[12px] text-white"
          >
            复制并关闭
          </button>
        </div>
      ) : null}

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {tab === "tasks" ? (
          <section className="mx-auto max-w-4xl space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {([
                ["all", "全部"],
                ["running", "运行中"],
                ["paused", "已暂停"],
              ] as const).map(([key, label]) => {
                const count =
                  key === "all"
                    ? view?.tasks.length ?? 0
                    : key === "running"
                      ? view?.tasks.filter((task) => runningIds.has(task.id)).length ?? 0
                      : view?.tasks.filter((task) => !task.enabled).length ?? 0;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilter(key)}
                    className={
                      "rounded-full px-3 py-1 text-[12px] transition " +
                      (filter === key
                        ? "bg-zinc-900 text-white"
                        : "bg-black/[0.04] text-zinc-600 hover:bg-black/[0.08]")
                    }
                  >
                    {label} ({count})
                  </button>
                );
              })}
              <div className="relative ml-auto min-w-[180px] flex-1 sm:max-w-xs">
                <SearchIcon
                  size={12}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                />
                <input
                  value={search}
                  aria-label="搜索任务"
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索任务…"
                  className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2 text-[12px] focus:border-black/20 focus:outline-none"
                />
              </div>
            </div>

            {filtered.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-black/10 bg-white px-4 py-14 text-center">
                <ClockIcon size={24} className="mx-auto text-zinc-300" />
                <p className="mt-3 text-[13px] text-zinc-600">还没有定时任务</p>
                <p className="mt-1 text-[12px] text-zinc-400">新建一个任务，让它到点自动执行</p>
              </div>
            ) : (
              filtered.map((task) => (
                <article
                  key={task.id}
                  data-testid="scheduled-task-card"
                  className="rounded-2xl border border-black/[0.06] bg-white px-4 py-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.02)]"
                >
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h2 className="truncate text-[14px] font-semibold text-zinc-900">{task.name}</h2>
                        <span className="shrink-0 rounded-full bg-black/[0.05] px-2 py-px text-[11.5px] text-zinc-600">
                          {task.workflowId
                            ? "工作流"
                            : botNames.get(task.botId ?? "") ?? task.botId ?? "未知 Bot"}
                        </span>
                        {runningIds.has(task.id) ? (
                          <span className="shrink-0 rounded-full bg-sky-500/10 px-2 py-px text-[11.5px] text-sky-700">
                            运行中
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12px] leading-5 text-zinc-500">
                        {task.prompt ?? (task.workflowId ? "触发工作流：" + task.workflowId : "")}
                      </p>
                      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-zinc-500">
                        {task.trigger ? (
                          <span className="inline-flex items-center gap-1">
                            <ClockIcon size={12} />
                            {task.trigger.type === "file"
                              ? `文件变化 · ${task.trigger.paths.length} 个路径`
                              : `Webhook${task.trigger.description ? " · " + task.trigger.description : ""}`}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <ClockIcon size={12} />
                            {repeatLabel(task)}
                          </span>
                        )}
                        {!task.trigger && task.endDate ? (
                          <span>有效期至 {task.endDate}</span>
                        ) : null}
                        <span className={task.enabled ? "text-zinc-600" : "text-zinc-400"}>
                          {nextLabel(task, now)}
                        </span>
                      </div>
                    </div>
                    <Switch
                      checked={task.enabled}
                      disabled={busy}
                      label={task.enabled ? `暂停 ${task.name}` : `启用 ${task.name}`}
                      onChange={(next) => void act(() => api.scheduledTaskSetEnabled(task.id, next))}
                    />
                  </div>
                  <div className="mt-3 flex justify-end gap-1 border-t border-black/[0.05] pt-2.5">
                    {task.trigger?.type === "webhook" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const rotated = await api.scheduledTaskRotateWebhookToken(task.id);
                            if (rotated.webhookToken) {
                              setWebhookHint({ id: rotated.id, token: rotated.webhookToken });
                            }
                          })
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-40"
                      >
                        轮换 Token
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => api.scheduledTaskRunNow(task.id))}
                      data-testid="scheduled-task-run-now"
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-40"
                    >
                      <PlayIcon size={11} />
                      立即运行
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(task)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-40"
                    >
                      <PencilIcon size={11} />
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`删除定时任务「${task.name}」？`)) {
                          void act(() => api.scheduledTaskDelete(task.id));
                        }
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-500 hover:bg-rose-500/10 hover:text-rose-700 disabled:opacity-40"
                    >
                      <TrashIcon size={11} />
                      删除
                    </button>
                  </div>
                </article>
              ))
            )}
          </section>
        ) : (
          <section className="mx-auto max-w-4xl space-y-2">
            {(view?.runs ?? []).length === 0 ? (
              <div className="rounded-2xl border border-dashed border-black/10 bg-white px-4 py-14 text-center">
                <p className="text-[13px] text-zinc-600">还没有运行记录</p>
                <p className="mt-1 text-[12px] text-zinc-400">任务到点执行或点击「立即运行」后会出现在这里</p>
              </div>
            ) : (
              (view?.runs ?? []).map((run) => {
                const meta = RUN_META[run.status];
                return (
                  <article key={run.id} className="rounded-xl border border-black/[0.06] bg-white px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{run.taskName}</span>
                      <span className="shrink-0 text-[12px] text-zinc-400">
                        {botNames.get(run.botId) ?? run.botId}
                      </span>
                      <span className={`shrink-0 rounded-full px-2 py-px text-[11.5px] ${meta.chip}`}>
                        {meta.label}
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-zinc-400">
                      {new Date(run.startedAt).toLocaleString("zh-CN")}
                      {run.endedAt ? ` · 耗时 ${Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000))} 秒` : ""}
                      {run.delayedByMs ? ` · ${delayLabel(run.delayedByMs)}` : ""}
                    </p>
                    {run.summary ? (
                      <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-[12px] leading-5 text-zinc-600">
                        {run.summary}
                      </p>
                    ) : null}
                    {run.error ? (
                      <p className="mt-1.5 text-[12px] text-rose-600">
                        {run.error === "MISSED_WINDOW"
                          ? "超过 24 小时补跑窗口，本次触发未执行"
                          : run.error}
                      </p>
                    ) : null}
                  </article>
                );
              })
            )}
          </section>
        )}
      </div>

      {editing !== null ? (
        <TaskEditor
          initial={editing === "new" ? null : editing}
          bots={view?.bots ?? []}
          workflows={workflows}
          currentBotId={currentBotId}
          onSave={save}
          onClose={() => setEditing(null)}
          onError={onError}
        />
      ) : null}
    </div>
  );
}
