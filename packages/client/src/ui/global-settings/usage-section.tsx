import { useCallback, useEffect, useState } from "react";
import type { UsageBreakdownView, UsageView } from "@hl/protocol";
import { api } from "../../core/index.ts";

const RANGES = [7, 30, 90];

const tokenFormat = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function formatTokens(value: number): string {
  return value > 0 ? tokenFormat.format(value) : "0";
}

function formatCost(value: number | null): string {
  if (value === null) return "未配置单价";
  if (value >= 100) return value.toFixed(0);
  return value.toFixed(2);
}

/** 单个统计卡 */
function StatCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="rounded-xl bg-black/[0.03] px-3.5 py-3">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        {label}
      </div>
      <div className="mt-1 truncate text-[20px] font-semibold text-zinc-900">{value}</div>
      {hint ? <div className="mt-0.5 text-[10px] text-zinc-400">{hint}</div> : null}
    </div>
  );
}

/** 按模型 / Bot 的横向条形排行 */
function Breakdown({
  title,
  rows,
  empty,
}: {
  title: string;
  rows: UsageBreakdownView[];
  empty: string;
}) {
  const max = rows.reduce((peak, row) => Math.max(peak, row.totalTokens), 0);
  return (
    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        {title}
      </div>
      {rows.length === 0 ? (
        <p className="mt-2 text-[12px] text-zinc-500">{empty}</p>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          {rows.slice(0, 8).map((row) => (
            <div key={row.key}>
              <div className="flex items-baseline gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-zinc-800" title={row.label}>
                  {row.label}
                </span>
                <span className="shrink-0 tabular-nums text-zinc-600">
                  {formatTokens(row.totalTokens)} tokens
                </span>
                <span className="w-16 shrink-0 text-right tabular-nums text-[11px] text-zinc-400">
                  {formatCost(row.cost)}
                </span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/[0.06]">
                <div
                  className="h-full rounded-full bg-zinc-800/70"
                  style={{ width: max > 0 ? Math.max(2, (row.totalTokens / max) * 100) + "%" : "0%" }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** 用量与费用：后台回合、复盘、主动思考都会记入同一本账。 */
export function UsageSection() {
  const [days, setDays] = useState(30);
  const [view, setView] = useState<UsageView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (range: number) => {
    setLoading(true);
    setError(null);
    try {
      setView(await api.usage(range));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  const totals = view?.totals;
  const peak = view?.daily.reduce((value, day) => Math.max(value, day.totalTokens), 0) ?? 0;
  const chart = (view?.daily ?? []).slice(-days);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 text-[12px] leading-5 text-zinc-600">
          对话、复盘与主动思考的模型用量都会记入这里；费用按「模型」里填写的每百万 token 单价估算，缓存命中计入输入。
        </div>
        <div className="flex shrink-0 rounded-lg bg-black/[0.04] p-0.5">
          {RANGES.map((range) => (
            <button
              key={range}
              type="button"
              onClick={() => setDays(range)}
              className={
                "rounded-md px-2.5 py-1 text-[11px] transition " +
                (range === days
                  ? "bg-white text-zinc-900 shadow-sm"
                  : "text-zinc-500 hover:text-zinc-800")
              }
            >
              {range} 天
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2">
        <StatCard
          label="总 tokens"
          value={totals ? formatTokens(totals.totalTokens) : "…"}
          hint={totals ? `${totals.calls} 次调用` : undefined}
        />
        <StatCard
          label="预估费用"
          value={totals ? formatCost(totals.cost) : "…"}
          hint={totals?.cost === null ? "在「模型」里填写单价" : "按配置单价累加"}
        />
        <StatCard
          label="输入 tokens"
          value={totals ? formatTokens(totals.inputTokens) : "…"}
          hint={totals && totals.cacheReadTokens > 0 ? `缓存命中 ${formatTokens(totals.cacheReadTokens)}` : undefined}
        />
        <StatCard
          label="输出 tokens"
          value={totals ? formatTokens(totals.outputTokens) : "…"}
          hint={totals ? `${view?.days ?? days} 天窗口` : undefined}
        />
      </div>

      <section className="rounded-xl bg-black/[0.03] p-4">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
            每日用量
          </div>
          {loading ? <span className="text-[10px] text-zinc-400">加载中…</span> : null}
        </div>
        {chart.length === 0 || peak === 0 ? (
          <p className="mt-3 text-[12px] text-zinc-500">
            这段时间还没有用量记录。完成一次对话后就会出现在这里。
          </p>
        ) : (
          <div className="mt-3 flex h-28 items-end gap-[3px]" role="img" aria-label="每日 token 用量">
            {chart.map((day) => (
              <div
                key={day.date}
                className="group relative min-w-0 flex-1 rounded-t bg-zinc-800/70 transition hover:bg-zinc-900"
                style={{
                  height: Math.max(2, (day.totalTokens / peak) * 100) + "%",
                  opacity: day.totalTokens > 0 ? 1 : 0.12,
                }}
                title={`${day.date}：${day.totalTokens.toLocaleString("zh-CN")} tokens · ${day.calls} 次 · ${formatCost(day.cost)}`}
              />
            ))}
          </div>
        )}
        <div className="mt-1.5 flex justify-between text-[10px] text-zinc-400">
          <span>{chart[0]?.date ?? ""}</span>
          <span>{chart[chart.length - 1]?.date ?? ""}</span>
        </div>
      </section>

      <Breakdown
        title="按模型"
        rows={view?.byModel ?? []}
        empty="这个窗口还没有模型调用。"
      />
      <Breakdown
        title="按 Bot"
        rows={view?.byBot ?? []}
        empty="这个窗口还没有 Bot 调用。"
      />

      {view && view.unpricedModels.length > 0 ? (
        <p className="px-1 text-[11px] leading-5 text-zinc-500">
          这些模型还没有填写单价，未计入费用：{view.unpricedModels.join("、")}。可在「模型」编辑里填写每百万 token 的输入/输出单价。
        </p>
      ) : null}
    </div>
  );
}
