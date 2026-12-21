import { useCallback, useEffect, useMemo, useState } from "react";
import type { UsageBreakdownView, UsageDayView, UsageView } from "@hl/contracts";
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
  if (value === null) return "—";
  if (value >= 100) return value.toFixed(0);
  if (value >= 1) return value.toFixed(2);
  // 单次调用常低于 1 元币种单位，保留 4 位避免显示为 0.00
  return value > 0 ? value.toFixed(4) : "0";
}

/** 时间序列折线：平滑曲线 + 渐变面积 + 悬停读数，对齐主流模型平台的时间趋势呈现 */
function UsageChart({ chart, peak }: { chart: UsageDayView[]; peak: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 1000;
  const height = 144;
  const padY = 10;

  const points = useMemo(
    () =>
      chart.map((day, index) => ({
        x: (index / Math.max(1, chart.length - 1)) * width,
        y: height - padY - (peak > 0 ? day.totalTokens / peak : 0) * (height - padY * 2),
      })),
    [chart, peak],
  );

  const line = useMemo(() => {
    if (points.length === 0) return "";
    if (points.length === 1) return `M0,${points[0]!.y} L${width},${points[0]!.y}`;
    let path = `M${points[0]!.x},${points[0]!.y}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[Math.max(0, i - 1)]!;
      const p1 = points[i]!;
      const p2 = points[i + 1]!;
      const p3 = points[Math.min(points.length - 1, i + 2)]!;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      path += ` C${c1x},${c1y} ${c2x},${c2y} ${p2.x},${p2.y}`;
    }
    return path;
  }, [points]);

  const hoverDay = hover === null ? null : (chart[hover] ?? null);
  const hoverPct = hover === null ? 0 : (hover / Math.max(1, chart.length - 1)) * 100;
  const tooltipShift = hoverPct > 75 ? "-100%" : hoverPct < 25 ? "0" : "-50%";

  return (
    <div className="relative mt-4 pl-9">
      <div className="absolute left-0 top-0 text-[10px] leading-4 tabular-nums text-zinc-400">
        {formatTokens(peak)}
      </div>
      <div className="absolute bottom-0 left-0 text-[10px] leading-4 text-zinc-400">0</div>
      <div
        className="relative h-36"
        onMouseMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const ratio = (event.clientX - rect.left) / rect.width;
          const index = Math.round(ratio * (chart.length - 1));
          setHover(Math.max(0, Math.min(chart.length - 1, index)));
        }}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="h-full w-full"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="hl-usage-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.2" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 0.5, 1].map((ratio) => (
            <line
              key={ratio}
              x1={0}
              x2={width}
              y1={height - padY - ratio * (height - padY * 2)}
              y2={height - padY - ratio * (height - padY * 2)}
              stroke="currentColor"
              strokeOpacity={ratio === 0 ? 0.16 : 0.08}
              strokeDasharray={ratio === 0 ? undefined : "3 5"}
              vectorEffect="non-scaling-stroke"
              className="text-zinc-500"
            />
          ))}
          {points.length > 0 ? (
            <>
              <path
                d={`${line} L${points[points.length - 1]!.x},${height} L${points[0]!.x},${height} Z`}
                fill="url(#hl-usage-area)"
              />
              <path
                d={line}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
              {hover !== null && points[hover] ? (
                <line
                  x1={points[hover]!.x}
                  x2={points[hover]!.x}
                  y1={0}
                  y2={height}
                  stroke="var(--accent)"
                  strokeOpacity={0.45}
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </>
          ) : null}
        </svg>
        {hoverDay ? (
          <div
            className="pointer-events-none absolute -top-1 z-10 whitespace-nowrap rounded-lg bg-zinc-900 px-2 py-1 text-[11px] leading-4 text-white shadow-lg"
            style={{ left: `${hoverPct}%`, transform: `translate(${tooltipShift}, -100%)` }}
          >
            {hoverDay.date} · {formatTokens(hoverDay.totalTokens)} tokens · {hoverDay.calls} 次
            {hoverDay.cost !== null ? ` · ${formatCost(hoverDay.cost)}` : ""}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 单个统计卡：主 KPI 与次级指标用不同的表面层和字号拉开层级 */
function StatCard({
  label,
  value,
  hint,
  primary = false,
}: {
  label: string;
  value: string;
  hint?: string;
  primary?: boolean;
}) {
  return (
    <div
      className={
        "rounded-xl border px-4 py-3.5 " +
        (primary
          ? "border-black/[0.08] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
          : "border-black/[0.05] bg-black/[0.02]")
      }
    >
      <div className="text-[11.5px] font-medium text-zinc-500">{label}</div>
      <div
        className={
          "mt-1.5 truncate tabular-nums " +
          (primary
            ? "text-[26px] font-semibold leading-8 text-zinc-900"
            : "text-[20px] font-medium leading-7 text-zinc-800")
        }
      >
        {value}
      </div>
      {hint ? <div className="mt-1 text-[11.5px] text-zinc-400">{hint}</div> : null}
    </div>
  );
}

/** 按模型 / Bot 归因表格：内嵌占比条 + 数值列，参考控制台用量表 */
function BreakdownTable({
  title,
  rows,
  empty,
}: {
  title: string;
  rows: UsageBreakdownView[];
  empty: string;
}) {
  const max = rows.reduce((peak, row) => Math.max(peak, row.totalTokens), 0);
  const total = rows.reduce((sum, row) => sum + row.totalTokens, 0);
  return (
    <section className="overflow-hidden rounded-xl border border-black/[0.06] bg-white/60">
      <div className="flex items-baseline justify-between gap-2 border-b border-black/[0.05] px-4 py-3">
        <h3 className="text-[12.5px] font-semibold text-zinc-800">{title}</h3>
        <span className="text-[11px] text-zinc-400">tokens · 占比 · 预估费用</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-5 text-[12px] text-zinc-500">{empty}</p>
      ) : (
        <div className="divide-y divide-black/[0.04]">
          {rows.slice(0, 8).map((row, index) => (
            <div
              key={row.key}
              className="grid grid-cols-3 items-center gap-x-2 gap-y-1 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_72px_44px_64px] sm:gap-2"
            >
              <div className="col-span-3 min-w-0 sm:col-span-1">
                <div className="truncate text-[12.5px] text-zinc-800" title={row.label}>
                  {row.label}
                </div>
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-black/[0.05]">
                  <div
                    className={"h-full rounded-full " + (index === 0 ? "bg-zinc-900" : "bg-zinc-400/70")}
                    style={{ width: max > 0 ? Math.max(2, (row.totalTokens / max) * 100) + "%" : "0%" }}
                  />
                </div>
              </div>
              <div className="text-right text-[12px] tabular-nums text-zinc-700">
                {formatTokens(row.totalTokens)}
              </div>
              <div className="text-right text-[11.5px] tabular-nums text-zinc-400">
                {total > 0 ? Math.round((row.totalTokens / total) * 100) : 0}%
              </div>
              <div className="text-right text-[11.5px] tabular-nums text-zinc-600">
                {formatCost(row.cost)}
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
  const chart = (view?.daily ?? []).slice(-days);
  const peak = chart.reduce((value, day) => Math.max(value, day.totalTokens), 0);
  const avg =
    chart.length > 0
      ? Math.round(chart.reduce((sum, day) => sum + day.totalTokens, 0) / chart.length)
      : 0;
  const cacheRate =
    totals && totals.inputTokens + totals.cacheReadTokens > 0
      ? Math.round((totals.cacheReadTokens / (totals.inputTokens + totals.cacheReadTokens)) * 100)
      : 0;
  const tokenParts = totals
    ? {
        input: totals.inputTokens,
        cache: totals.cacheReadTokens,
        output: totals.outputTokens,
        all: totals.inputTokens + totals.cacheReadTokens + totals.outputTokens,
      }
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-zinc-900">用量与费用</h2>
          <p className="mt-1 max-w-[520px] text-[12px] leading-5 text-zinc-500">
            对话、复盘与主动思考的模型用量都会记入这里；费用按「模型」里填写的每百万 token 单价估算，缓存命中按命中价、高峰时段按高峰价分别计算。
          </p>
        </div>
        <div className="flex shrink-0 rounded-lg bg-black/[0.04] p-0.5">
          {RANGES.map((range) => (
            <button
              key={range}
              type="button"
              onClick={() => setDays(range)}
              className={
                "rounded-md px-2.5 py-1 text-[12px] transition " +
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

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard
          primary
          label="总 tokens"
          value={totals ? formatTokens(totals.totalTokens) : "…"}
          hint={totals ? `${totals.calls} 次请求` : undefined}
        />
        <StatCard
          primary
          label="预估费用"
          value={totals ? formatCost(totals.cost) : "…"}
          hint={totals?.cost === null ? "在「模型」里填写单价" : "含缓存命中价与高峰分档"}
        />
        <StatCard label="日均 tokens" value={formatTokens(avg)} hint={`峰值 ${formatTokens(peak)}`} />
        <StatCard
          label="缓存命中率"
          value={totals ? `${cacheRate}%` : "…"}
          hint="缓存读取 / 总输入"
        />
      </div>

      <section className="rounded-xl border border-black/[0.06] bg-white/60 p-4">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h3 className="text-[12.5px] font-semibold text-zinc-800">每日用量趋势</h3>
            <p className="mt-0.5 text-[11.5px] tabular-nums text-zinc-500">
              日均 {formatTokens(avg)} · 峰值 {formatTokens(peak)} tokens
            </p>
          </div>
          {loading ? <span className="shrink-0 text-[11.5px] text-zinc-400">加载中…</span> : null}
        </div>
        {chart.length === 0 || peak === 0 ? (
          <p className="mt-6 text-[12px] text-zinc-500">
            这段时间还没有用量记录。完成一次对话后就会出现在这里。
          </p>
        ) : (
          <UsageChart chart={chart} peak={peak} />
        )}
        <div className="mt-2 flex justify-between pl-9 text-[11.5px] tabular-nums text-zinc-400">
          <span>{chart[0]?.date ?? ""}</span>
          <span>{chart[Math.floor(chart.length / 2)]?.date ?? ""}</span>
          <span>{chart[chart.length - 1]?.date ?? ""}</span>
        </div>
        {tokenParts && tokenParts.all > 0 ? (
          <div className="mt-4 border-t border-black/[0.05] pt-3">
            <div className="flex h-2 overflow-hidden rounded-full bg-black/[0.05]">
              <div
                className="bg-zinc-400/70"
                style={{ width: (tokenParts.input / tokenParts.all) * 100 + "%" }}
                title="输入"
              />
              <div
                className="bg-zinc-300"
                style={{ width: (tokenParts.cache / tokenParts.all) * 100 + "%" }}
                title="缓存读取"
              />
              <div
                className="bg-zinc-700"
                style={{ width: (tokenParts.output / tokenParts.all) * 100 + "%" }}
                title="输出"
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] tabular-nums text-zinc-500">
              <span>输入 {formatTokens(tokenParts.input)}</span>
              <span>缓存读取 {formatTokens(tokenParts.cache)}</span>
              <span>输出 {formatTokens(tokenParts.output)}</span>
            </div>
          </div>
        ) : null}
      </section>

      <BreakdownTable
        title="按模型"
        rows={view?.byModel ?? []}
        empty="这个窗口还没有模型调用。"
      />
      <BreakdownTable
        title="按 Bot"
        rows={view?.byBot ?? []}
        empty="这个窗口还没有 Bot 调用。"
      />

      {view && view.unpricedModels.length > 0 ? (
        <div className="flex gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-[12px] leading-5 text-zinc-600">
          <span className="shrink-0 font-medium text-zinc-800">提示</span>
          <span>
            这些模型还没有填写单价，未计入费用：{view.unpricedModels.join("、")}。可在「模型」编辑里填写每百万 token 的输入/缓存命中/输出单价，按需设置高峰分档。
          </span>
        </div>
      ) : null}
    </div>
  );
}
