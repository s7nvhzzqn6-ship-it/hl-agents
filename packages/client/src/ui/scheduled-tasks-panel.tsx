import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BotOptionView,
  ScheduleRepeat,
  ScheduledTaskInput,
  ScheduledTaskRunView,
  ScheduledTasksView,
  ScheduledTaskView,
} from "@hl/protocol";
import { api } from "../core/index.ts";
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
};

function repeatLabel(task: ScheduledTaskView): string {
  if (task.repeat === "weekly") return `每周${WEEKDAYS[task.weekday ?? 1]} ${task.time}`;
  if (task.repeat === "once") return `一次 ${task.time}`;
  return `每天 ${task.time}`;
}

function nextLabel(task: ScheduledTaskView, now: number): string {
  if (!task.enabled) return "已暂停";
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
        "relative h-5 w-9 shrink-0 rounded-full transition " +
        (checked ? "bg-emerald-500" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className={
          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all " +
          (checked ? "left-[18px]" : "left-0.5")
        }
      />
    </button>
  );
}

function TaskEditor({
  initial,
  bots,
  onSave,
  onClose,
  onError,
}: {
  initial: ScheduledTaskView | null;
  bots: BotOptionView[];
  onSave: (input: ScheduledTaskInput) => Promise<void>;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const activeBots = bots.filter((bot) => bot.status === "active");
  const fallbackBotId = activeBots[0]?.id ?? "";
  const initialBotId =
    initial?.botId && activeBots.some((bot) => bot.id === initial.botId)
      ? initial.botId
      : fallbackBotId;
  const [name, setName] = useState(initial?.name ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [botId, setBotId] = useState(initialBotId);
  const [repeat, setRepeat] = useState<ScheduleRepeat>(initial?.repeat ?? "daily");
  const [weekday, setWeekday] = useState(initial?.weekday ?? 1);
  const [time, setTime] = useState(initial?.time ?? "09:00");
  const [endDate, setEndDate] = useState(initial?.endDate ?? "");
  const [saving, setSaving] = useState(false);
  const model = bots.find((bot) => bot.id === botId)?.model ?? "";

  const valid = name.trim().length > 0 && prompt.trim().length > 0 && !!botId && !!time;

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        prompt: prompt.trim(),
        botId,
        repeat,
        time,
        ...(repeat === "weekly" ? { weekday } : {}),
        ...(endDate ? { endDate } : {}),
      });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-label={initial ? "编辑定时任务" : "新建定时任务"}
        className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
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
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">定时指令</span>
            <textarea
              value={prompt}
              maxLength={2000}
              rows={6}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="到点后发给 Bot 的指令…"
              className="w-full resize-y rounded-xl border border-black/[0.09] p-3 text-[13px] leading-6 focus:border-black/20 focus:outline-none"
            />
            <span className="mt-1 block text-right text-[10px] text-zinc-400">{prompt.length}/2000</span>
          </label>

          <label className="block">
            <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">执行 Bot</span>
            <select
              data-testid="scheduled-task-bot"
              value={botId}
              onChange={(event) => setBotId(event.target.value)}
              className="h-10 w-full rounded-xl border border-black/[0.09] bg-white px-3 text-[13px] focus:border-black/20 focus:outline-none"
            >
              {activeBots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name} · {bot.kind === "main" ? "主助手" : `专助手${bot.domain ? " · " + bot.domain : ""}`}
                </option>
              ))}
            </select>
            <span className="mt-1.5 block text-[11px] text-zinc-400">
              模型：{model || "未配置"} · 跟随 Bot 配置，任务不单独覆盖模型
            </span>
          </label>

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
              </select>
            </label>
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
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">时间</span>
              <input
                type="time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
                className="h-10 w-full rounded-xl border border-black/[0.09] px-2 text-[13px] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-medium text-zinc-600">有效期至</span>
              <input
                type="date"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
                className="h-10 w-full rounded-xl border border-black/[0.09] px-2 text-[13px] focus:outline-none"
              />
              <span className="mt-1 block text-[10px] text-zinc-400">留空表示长期有效</span>
            </label>
          </div>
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
      </div>
    </div>
  );
}

export function ScheduledTasksPage({
  onClose,
  onError,
  refreshToken,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken: number;
}) {
  const [view, setView] = useState<ScheduledTasksView | null>(() =>
    readViewCache<ScheduledTasksView>("scheduled"),
  );
  const [tab, setTab] = useState<"tasks" | "runs">("tasks");
  const [filter, setFilter] = useState<"all" | "running" | "paused">("all");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<ScheduledTaskView | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await api.scheduledTasks();
      setView(writeViewCache("scheduled", next));
      if (next.bots.length > 0 && !next.bots.some((bot) => bot.status === "active")) {
        onError("没有可用的 Bot，请先在侧栏创建或启用 Bot");
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  }, [onError]);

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
        task.prompt.toLowerCase().includes(query) ||
        (botNames.get(task.botId) ?? "").toLowerCase().includes(query)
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
    if (target === null || target === "new") {
      await api.scheduledTaskCreate(input);
    } else {
      await api.scheduledTaskUpdate(target.id, input);
    }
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
          <p className="truncate text-[11px] text-zinc-500">到点把指令交给指定 Bot，支持主助手与专助手</p>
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
          disabled={busy || (view?.bots.filter((bot) => bot.status === "active").length ?? 0) === 0}
          onClick={() => setEditing("new")}
          className="flex h-9 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] text-white hover:bg-zinc-700 disabled:opacity-40"
        >
          <PlusIcon size={13} />
          新建任务
        </button>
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
                <p className="mt-1 text-[11px] text-zinc-400">新建一个任务，让它到点自动执行</p>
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
                        <span className="shrink-0 rounded-full bg-black/[0.05] px-2 py-px text-[10px] text-zinc-600">
                          {botNames.get(task.botId) ?? task.botId}
                        </span>
                        {runningIds.has(task.id) ? (
                          <span className="shrink-0 rounded-full bg-sky-500/10 px-2 py-px text-[10px] text-sky-700">
                            运行中
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12px] leading-5 text-zinc-500">{task.prompt}</p>
                      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500">
                        <span className="inline-flex items-center gap-1">
                          <ClockIcon size={12} />
                          {repeatLabel(task)}
                        </span>
                        <span>{task.endDate ? `有效期至 ${task.endDate}` : "长期有效"}</span>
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
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => api.scheduledTaskRunNow(task.id))}
                      data-testid="scheduled-task-run-now"
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-40"
                    >
                      <PlayIcon size={11} />
                      立即运行
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(task)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-40"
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
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-zinc-500 hover:bg-rose-500/10 hover:text-rose-700 disabled:opacity-40"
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
                <p className="mt-1 text-[11px] text-zinc-400">任务到点执行或点击「立即运行」后会出现在这里</p>
              </div>
            ) : (
              (view?.runs ?? []).map((run) => {
                const meta = RUN_META[run.status];
                return (
                  <article key={run.id} className="rounded-xl border border-black/[0.06] bg-white px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{run.taskName}</span>
                      <span className="shrink-0 text-[11px] text-zinc-400">
                        {botNames.get(run.botId) ?? run.botId}
                      </span>
                      <span className={`shrink-0 rounded-full px-2 py-px text-[10px] ${meta.chip}`}>
                        {meta.label}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-400">
                      {new Date(run.startedAt).toLocaleString("zh-CN")}
                      {run.endedAt ? ` · 耗时 ${Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000))} 秒` : ""}
                    </p>
                    {run.summary ? (
                      <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-[12px] leading-5 text-zinc-600">
                        {run.summary}
                      </p>
                    ) : null}
                    {run.error ? (
                      <p className="mt-1.5 text-[11px] text-rose-600">{run.error}</p>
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
          onSave={save}
          onClose={() => setEditing(null)}
          onError={onError}
        />
      ) : null}
    </div>
  );
}
