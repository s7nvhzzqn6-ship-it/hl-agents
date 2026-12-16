import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ErrorSummaryView, ErrorStatView, TurnMetricView } from "@hl/protocol";
import { api } from "../../core/index.ts";

type Source = "host" | "turn" | "error" | "code" | "tool";

const SOURCES: Array<{ key: Source; label: string; hint: string }> = [
  { key: "host", label: "宿主日志", hint: "运行时事件与失败详情" },
  { key: "turn", label: "每轮指标", hint: "增量 token、缓存命中与上下文构成" },
  { key: "error", label: "错误统计", hint: "按错误码归类计数" },
  { key: "tool", label: "工具输出", hint: "bash / CI / 测试命令的原始输出" },
  { key: "code", label: "执行手日志", hint: "最近一次编码执行日志" },
];

const LIMITS = [50, 100, 200, 500];
const RANGES: Array<{ label: string; minutes: number }> = [
  { label: "15 分钟", minutes: 15 },
  { label: "1 小时", minutes: 60 },
  { label: "24 小时", minutes: 1440 },
  { label: "7 天", minutes: 10080 },
];

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatTime(value: number | string | undefined): string {
  if (value === undefined) return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : timeFormat.format(date);
}

function formatNumber(value: number | undefined): string {
  return typeof value === "number" ? value.toLocaleString("en-US") : "—";
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-black/[0.06] bg-white/70">
      {children}
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="px-4 py-6 text-[12px] text-zinc-500">{text}</p>;
}

/** 本地诊断入口：出问题时不用再派人去宿主机翻文件。 */
export function LogsSection() {
  const [source, setSource] = useState<Source>("host");
  const [limit, setLimit] = useState(50);
  const [minutes, setMinutes] = useState(60);
  const [event, setEvent] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [entries, setEntries] = useState<Array<Record<string, unknown>>>([]);
  const [turns, setTurns] = useState<TurnMetricView[]>([]);
  const [errors, setErrors] = useState<{ summary: ErrorSummaryView; recent: ErrorStatView[] } | null>(
    null,
  );
  const [code, setCode] = useState<{ runs: Array<{ taskId: string; updatedAt: number }>; taskId?: string; log: string | null } | null>(null);
  const [toolOutputs, setToolOutputs] = useState<
    Array<{
      turnId: string;
      callId: string;
      name: string;
      state: string;
      summary: string;
      at: number;
      output: string;
    }>
  >([]);
  const [activeTask, setActiveTask] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (source === "host") {
        const result = await api.diagnostics.logs({
          limit,
          sinceMinutes: minutes,
          ...(event.trim() ? { event: event.trim() } : {}),
        });
        setEntries(result.entries);
      } else if (source === "turn") {
        const result = await api.diagnostics.turns({ limit, sinceMinutes: minutes });
        setTurns(result.turns);
      } else if (source === "error") {
        setErrors(await api.diagnostics.errors({ limit, sinceMinutes: minutes }));
      } else if (source === "tool") {
        const result = await api.diagnostics.toolOutputs({ limit });
        setToolOutputs(result.outputs);
      } else {
        const result = await api.diagnostics.code({ ...(activeTask ? { taskId: activeTask } : {}) });
        setCode(result);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [source, limit, minutes, event, activeTask]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = SOURCES.find((item) => item.key === source)!;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-zinc-900">运行日志</h2>
          <p className="mt-1 max-w-[560px] text-[12px] leading-5 text-zinc-500">
            宿主日志、每轮 token/缓存指标、错误码计数和执行手日志都在本地；出问题时先在这里查，不必再派人去宿主机翻文件。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="shrink-0 rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white hover:bg-zinc-700"
        >
          {loading ? "读取中…" : "刷新"}
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        {SOURCES.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setSource(item.key)}
            title={item.hint}
            className={
              "rounded-lg px-3 py-1.5 text-[12px] transition " +
              (source === item.key
                ? "bg-zinc-900 text-white"
                : "bg-black/[0.04] text-zinc-600 hover:text-zinc-900")
            }
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[12px] text-zinc-500">
        <span className="text-[11.5px] text-zinc-400">{active.hint}</span>
        <span className="ml-auto flex items-center gap-1">
          范围
          {RANGES.map((range) => (
            <button
              key={range.minutes}
              type="button"
              onClick={() => setMinutes(range.minutes)}
              className={
                "rounded-md px-2 py-0.5 " +
                (minutes === range.minutes ? "bg-white text-zinc-900 shadow-sm" : "hover:text-zinc-800")
              }
            >
              {range.label}
            </button>
          ))}
        </span>
        <span className="flex items-center gap-1">
          条数
          {LIMITS.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setLimit(value)}
              className={
                "rounded-md px-2 py-0.5 " +
                (limit === value ? "bg-white text-zinc-900 shadow-sm" : "hover:text-zinc-800")
              }
            >
              {value}
            </button>
          ))}
        </span>
      </div>

      {source === "host" ? (
        <div className="flex gap-2">
          <input
            value={event}
            onChange={(input) => setEvent(input.target.value)}
            placeholder="按事件名过滤，例如 web.turn.error / provider.fallback"
            className="w-full rounded-lg border border-black/[0.08] bg-white px-3 py-1.5 text-[12px] outline-none focus:border-zinc-400"
          />
        </div>
      ) : null}

      {error ? (
        <div className="rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}

      {source === "host" ? (
        <Shell>
          <div className="border-b border-black/[0.05] px-4 py-2.5 text-[11.5px] text-zinc-500">
            {entries.length} 条宿主事件（新的在前）
          </div>
          {entries.length === 0 ? (
            <Empty text="这段时间没有宿主日志。非 verbose 模式下日志写在 ~/.hl/logs。" />
          ) : (
            <div className="max-h-[520px] divide-y divide-black/[0.04] overflow-auto">
              {entries.map((entry, index) => (
                <details key={index} className="hl-virtual-item group px-4 py-2">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-[12px]">
                    <span className="shrink-0 tabular-nums text-zinc-400">
                      {formatTime(typeof entry.ts === "string" ? entry.ts : undefined)}
                    </span>
                    <span className="font-medium text-zinc-800">{String(entry.event ?? "—")}</span>
                    {entry.botId ? (
                      <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10.5px] text-zinc-500">
                        {String(entry.botId)}
                      </span>
                    ) : null}
                    {entry.code ? (
                      <span className="text-[11px] text-rose-600">{String(entry.code)}</span>
                    ) : null}
                  </summary>
                  <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] p-2 text-[11px] leading-5 text-zinc-600">
                    {JSON.stringify(entry, null, 2)}
                  </pre>
                </details>
              ))}
            </div>
          )}
        </Shell>
      ) : null}

      {source === "turn" ? (
        <Shell>
          <div className="border-b border-black/[0.05] px-4 py-2.5 text-[11.5px] text-zinc-500">
            {turns.length} 轮（新的在前）· 命中率 = 缓存读取 / 输入 token
          </div>
          {turns.length === 0 ? (
            <Empty text="还没有按轮指标。完成一次对话后写入 <dataDir>/metrics/turns-*.jsonl。" />
          ) : (
            <div className="max-h-[520px] overflow-auto">
              <table className="w-full text-left text-[11.5px]">
                <thead className="sticky top-0 bg-white text-zinc-400">
                  <tr>
                    <th className="px-3 py-2 font-medium">时间</th>
                    <th className="px-3 py-2 font-medium">Bot / 状态</th>
                    <th className="px-3 py-2 font-medium">耗时</th>
                    <th className="px-3 py-2 font-medium">输入</th>
                    <th className="px-3 py-2 font-medium">命中</th>
                    <th className="px-3 py-2 font-medium">未命中</th>
                    <th className="px-3 py-2 font-medium">命中率</th>
                    <th className="px-3 py-2 font-medium">上下文</th>
                    <th className="px-3 py-2 font-medium">工具</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.04]">
                  {turns.map((turn) => (
                    <tr key={turn.turnId} className="text-zinc-700">
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums text-zinc-400">
                        {formatTime(turn.at)}
                      </td>
                      <td className="px-3 py-2">
                        <div className="text-zinc-800">{turn.botId}</div>
                        <div className="text-[10.5px] text-zinc-400">
                          {turn.status}
                          {turn.errorCode ? " · " + turn.errorCode : ""}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {formatDuration(turn.durationMs)}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{formatNumber(turn.inputTokens)}</td>
                      <td className="px-3 py-2 tabular-nums">{formatNumber(turn.cacheReadTokens)}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {formatNumber(turn.promptCacheMissTokens)}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {Math.round(turn.cacheHitRatio * 100)}%
                      </td>
                      <td className="px-3 py-2 tabular-nums text-[10.5px] text-zinc-500">
                        {turn.context.used}/{turn.context.limit}
                        <br />
                        sys {formatNumber(turn.context.system)} · tools{" "}
                        {formatNumber(turn.context.tools)}
                      </td>
                      <td className="max-w-[160px] truncate px-3 py-2 text-[10.5px] text-zinc-500">
                        {turn.toolCalls} 次
                        {turn.toolSequence?.length
                          ? " · " + turn.toolSequence.slice(0, 4).join(" → ")
                          : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Shell>
      ) : null}

      {source === "error" ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(errors?.summary.byCode ?? []).slice(0, 8).map((item) => (
              <div
                key={item.code}
                className="rounded-xl border border-black/[0.06] bg-white px-4 py-3"
              >
                <div className="truncate text-[11.5px] font-medium text-zinc-500">{item.code}</div>
                <div className="mt-1 text-[22px] font-semibold tabular-nums text-zinc-900">
                  {item.count}
                </div>
                <div className="mt-0.5 text-[11px] text-zinc-400">
                  可重试 {item.retryable} · {formatTime(item.lastAt)}
                </div>
              </div>
            ))}
          </div>
          <Shell>
            <div className="border-b border-black/[0.05] px-4 py-2.5 text-[11.5px] text-zinc-500">
              最近 {errors?.recent.length ?? 0} 条错误 · 合计 {errors?.summary.total ?? 0}
            </div>
            {!errors || errors.recent.length === 0 ? (
              <Empty text="这段时间没有失败记录。" />
            ) : (
              <div className="max-h-[420px] divide-y divide-black/[0.04] overflow-auto">
                {errors.recent.map((item, index) => (
                  <div key={index} className="hl-virtual-item px-4 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      <span className="tabular-nums text-zinc-400">{formatTime(item.at)}</span>
                      <span className="font-medium text-zinc-800">{item.code}</span>
                      <span className="text-[11px] text-zinc-400">{item.botId}</span>
                      {item.httpStatus ? (
                        <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10.5px] text-zinc-500">
                          HTTP {item.httpStatus}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 break-words text-[11.5px] leading-5 text-zinc-600">
                      {item.message}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Shell>
        </div>
      ) : null}

      {source === "tool" ? (
        <Shell>
          <div className="border-b border-black/[0.05] px-4 py-2.5 text-[11.5px] text-zinc-500">
            {toolOutputs.length} 条工具输出（新的在前）
          </div>
          {toolOutputs.length === 0 ? (
            <Empty text="还没有可读取的工具输出。bash / 测试命令的完整输出会在执行后落盘。" />
          ) : (
            <div className="max-h-[520px] divide-y divide-black/[0.04] overflow-auto">
              {toolOutputs.map((item) => (
                <details key={item.callId} className="px-4 py-2">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-[12px]">
                    <span className="tabular-nums text-zinc-400">{formatTime(item.at)}</span>
                    <span className="font-medium text-zinc-800">{item.name}</span>
                    <span
                      className={
                        "rounded px-1.5 py-0.5 text-[10.5px] " +
                        (item.state === "error"
                          ? "bg-rose-500/10 text-rose-700"
                          : "bg-black/[0.05] text-zinc-500")
                      }
                    >
                      {item.state}
                    </span>
                    {item.summary ? (
                      <span className="truncate text-[11px] text-zinc-500">{item.summary}</span>
                    ) : null}
                  </summary>
                  <pre className="mt-2 max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] p-2 text-[11px] leading-5 text-zinc-600">
                    {item.output}
                  </pre>
                </details>
              ))}
            </div>
          )}
        </Shell>
      ) : null}

      {source === "code" ? (
        <Shell>
          <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.05] px-4 py-2.5 text-[11.5px] text-zinc-500">
            <span>执行手日志</span>
            <select
              value={activeTask}
              onChange={(select) => setActiveTask(select.target.value)}
              className="rounded-md border border-black/[0.08] bg-white px-2 py-1 text-[11.5px] text-zinc-700"
            >
              <option value="">最近一次</option>
              {(code?.runs ?? []).map((run) => (
                <option key={run.taskId} value={run.taskId}>
                  {run.taskId}
                </option>
              ))}
            </select>
            {code?.taskId ? <span className="text-zinc-400">taskId={code.taskId}</span> : null}
          </div>
          {!code?.log ? (
            <Empty text="还没有执行手运行日志。" />
          ) : (
            <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap break-words p-4 text-[11px] leading-5 text-zinc-600">
              {code.log}
            </pre>
          )}
        </Shell>
      ) : null}
    </div>
  );
}
