import { useCallback, useEffect, useState } from "react";
import type { TaskView } from "@hl/contracts";
import { api } from "../core/index.ts";
import { errorLabel } from "./bot-settings/tool-labels.ts";

const STATUS_META: Record<TaskView["status"], { label: string; chip: string }> = {
  waiting: { label: "等待中", chip: "bg-zinc-500/10 text-zinc-600" },
  queued: { label: "排队中", chip: "bg-amber-500/10 text-amber-700" },
  running: { label: "运行中", chip: "bg-sky-500/10 text-sky-700" },
  waiting_approval: { label: "等待审批", chip: "bg-violet-500/10 text-violet-700" },
  done: { label: "已完成", chip: "bg-emerald-500/10 text-emerald-700" },
  failed: { label: "失败", chip: "bg-rose-500/10 text-rose-700" },
  interrupted: { label: "已中断", chip: "bg-orange-500/10 text-orange-700" },
  cancelled: { label: "已取消", chip: "bg-black/[0.05] text-zinc-500" },
};

const KIND_LABEL: Record<TaskView["kind"], string> = {
  chat: "对话",
  delegation: "委派",
  schedule: "定时",
  workflow: "工作流",
  // wechat 仅用于历史任务只读兼容展示
  wechat: "微信",
  remote: "远端",
};

function duration(task: TaskView): string {
  const end = task.endedAt ?? Date.now();
  const ms = Math.max(0, end - task.startedAt);
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`;
  return `${Math.floor(ms / 60_000)}分${Math.round((ms % 60_000) / 1000)}秒`;
}

/** 全局任务中心（阶段 4）：按 Bot 分组展示运行中/排队/等待审批/最近失败任务。 */
export function TaskCenterPanel({
  version,
  onOpenBot,
}: {
  version: number;
  onOpenBot?: (botId: string) => void;
}) {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const view = await api.tasksActive();
      setTasks(view.tasks);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "任务列表加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, version]);

  const onCancel = useCallback(async (task: TaskView) => {
    setBusyId(task.id);
    try {
      await api.cancelTask(task.id);
      await load();
    } catch {
      // 状态可能已变化，重新拉取以对齐
      await load();
    } finally {
      setBusyId(null);
    }
  }, [load]);

  const onRetry = useCallback(async (task: TaskView) => {
    setBusyId(task.id);
    try {
      const result = await api.retryTask(task.id, task.title, "retry-" + Date.now());
      await load();
      if (result && onOpenBot) onOpenBot(task.botId);
    } catch {
      await load();
    } finally {
      setBusyId(null);
    }
  }, [load, onOpenBot]);

  const groups = new Map<string, TaskView[]>();
  for (const task of tasks) {
    const list = groups.get(task.botId) ?? [];
    list.push(task);
    groups.set(task.botId, list);
  }

  const activeCount = tasks.filter((t) =>
    ["running", "queued", "waiting", "waiting_approval"].includes(t.status),
  ).length;

  return (
    <div className="flex h-full flex-col" data-testid="task-center-panel">
      <div className="flex items-center justify-between border-b border-black/[0.06] px-4 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-zinc-800">任务中心</h2>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            {activeCount > 0 ? `${activeCount} 个任务进行中` : "暂无进行中的任务"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="rounded-lg border border-black/10 p-1.5 text-zinc-500 transition hover:bg-black/[0.04] disabled:opacity-40"
          aria-label="刷新任务"
        >
          <span className="text-[13px]">↻</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {error ? (
          <div className="rounded-lg bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700" role="alert">
            {error}
          </div>
        ) : null}
        {!loading && tasks.length === 0 && !error ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-[12px] text-zinc-400">
            <p>还没有任务</p>
            <p className="mt-1">发送消息或运行自动化后，任务会显示在这里</p>
          </div>
        ) : null}
        {[...groups.entries()].map(([botId, list]) => (
          <section key={botId} className="mb-4">
            <button
              type="button"
              className="mb-2 flex items-center gap-2 text-[12px] font-medium text-zinc-600 hover:text-zinc-800"
              onClick={() => onOpenBot?.(botId)}
            >
              <span className="truncate">Bot {botId.slice(0, 12)}</span>
              <span className="rounded-full bg-black/[0.05] px-1.5 text-[10px]">{list.length}</span>
            </button>
            <ul className="space-y-1.5">
              {list.map((task) => {
                const meta = STATUS_META[task.status];
                return (
                  <li
                    key={task.id}
                    className="rounded-xl border border-black/[0.06] bg-white px-3 py-2 shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px] text-zinc-800" title={task.title}>
                          {task.title}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-zinc-500">
                          <span>{KIND_LABEL[task.kind]}</span>
                          <span className={`rounded-full px-1.5 py-0.5 ${meta.chip}`}>{meta.label}</span>
                          {task.queuePosition > 0 ? <span>第 {task.queuePosition} 位</span> : null}
                          {task.nodeId ? <span>节点 {task.nodeId}</span> : null}
                          <span>{duration(task)}</span>
                          {task.errorCode ? <span>{errorLabel(task.errorCode)}</span> : null}
                          {task.planTotal ? <span>计划 {task.planDone}/{task.planTotal}</span> : null}
                          {task.toolCount ? <span>工具 {task.toolCount}</span> : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {task.cancelable ? (
                          <button
                            type="button"
                            disabled={busyId === task.id}
                            onClick={() => void onCancel(task)}
                            className="rounded-md border border-black/10 px-2 py-1 text-[10px] text-zinc-600 hover:bg-black/[0.04] disabled:opacity-40"
                          >
                            取消
                          </button>
                        ) : null}
                        {task.retryable ? (
                          <button
                            type="button"
                            disabled={busyId === task.id}
                            onClick={() => void onRetry(task)}
                            className="rounded-md border border-black/10 px-2 py-1 text-[10px] text-zinc-600 hover:bg-black/[0.04] disabled:opacity-40"
                          >
                            重试
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

export default TaskCenterPanel;
