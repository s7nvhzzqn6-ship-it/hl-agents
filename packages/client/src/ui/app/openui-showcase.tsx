import "@openuidev/react-ui/index.css";
import { useContext, useState } from "react";
import { createLibrary, defineComponent, Renderer, type Library } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import type { ToolDataView } from "@hl/contracts";
import { z } from "zod/v4";
import { OpenUIStreamingContext, officialTableLang } from "./openui-markdown.ts";

export { OpenUIStreamingContext };

const MetricTile = defineComponent({
  name: "MetricTile",
  description: "一个指标卡：名称、数值和可选变化幅度。",
  props: z.object({
    label: z.string().describe("指标名称"),
    value: z.string().describe("指标数值，带单位"),
    delta: z.string().optional().describe("变化幅度，例如 +18.6%"),
  }),
  component: ({ props }) => (
    <div className="rounded-xl border border-black/[0.07] bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
      <div className="text-[12px] text-zinc-500">{props.label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-[22px] font-semibold tracking-tight text-zinc-900">{props.value}</span>
        {props.delta ? (
          <span className="text-[12px] font-medium text-emerald-600">{props.delta}</span>
        ) : null}
      </div>
    </div>
  ),
});

const ProgressBar = defineComponent({
  name: "ProgressBar",
  description: "一条带标签和说明的进度条。value 为 0 到 100 的数字。",
  props: z.object({
    label: z.string().describe("进度条名称"),
    value: z.number().describe("0 到 100 的数值"),
    hint: z.string().optional().describe("补充文字"),
  }),
  component: ({ props }) => {
    const value = Math.max(0, Math.min(100, props.value));
    return (
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3 text-[12px]">
          <span className="font-medium text-zinc-800">{props.label}</span>
          <span className="tabular-nums text-zinc-500">{value}%</span>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-black/[0.06]">
          <div
            className="h-full rounded-full bg-gradient-to-r from-[var(--brand-400)] to-[var(--brand-600)]"
            style={{ width: `${value}%` }}
          />
        </div>
        {props.hint ? <div className="text-[11.5px] text-zinc-500">{props.hint}</div> : null}
      </div>
    );
  },
});

const Insight = defineComponent({
  name: "Insight",
  description: "一条简短的结论或建议。",
  props: z.object({
    label: z.string().describe("结论标题，例如 亮点 或 建议"),
    text: z.string().describe("结论正文"),
  }),
  component: ({ props }) => (
    <div className="flex gap-2.5 rounded-lg bg-black/[0.025] px-3 py-2">
      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--brand-500)]" />
      <p className="min-w-0 text-[12.5px] leading-5 text-zinc-700">
        <span className="font-medium text-zinc-900">{props.label}：</span>
        {props.text}
      </p>
    </div>
  ),
});

const Showcase = defineComponent({
  name: "Showcase",
  description: "聊天里的完整可视化面板：标题、摘要、指标卡、进度条和结论。",
  props: z.object({
    eyebrow: z.string().describe("小标题，例如 实时看板"),
    title: z.string().describe("主标题"),
    summary: z.string().describe("一句话摘要"),
    metrics: z.array(MetricTile.ref).describe("指标卡列表，建议 2 到 4 个"),
    bars: z.array(ProgressBar.ref).describe("进度条列表，建议 1 到 3 个"),
    insights: z.array(Insight.ref).describe("结论列表，建议 1 到 3 个"),
  }),
  component: ({ props, renderNode }) => (
    <section className="my-3 overflow-hidden rounded-2xl border border-black/[0.08] bg-[#fafafa] shadow-[0_2px_10px_rgba(0,0,0,0.04)]">
      <header className="border-b border-black/[0.06] bg-white px-4 py-3.5">
        <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--accent)]">
          {props.eyebrow}
        </div>
        <h3 className="mt-1 text-[17px] font-semibold tracking-tight text-zinc-900">
          {props.title}
        </h3>
        <p className="mt-1 text-[13px] leading-5 text-zinc-500">{props.summary}</p>
      </header>
      <div className="space-y-4 px-4 py-4">
        <div className="grid grid-cols-2 gap-2.5">{renderNode(props.metrics)}</div>
        <div className="space-y-3 rounded-xl border border-black/[0.06] bg-white px-3.5 py-3">
          {renderNode(props.bars)}
        </div>
        <div className="space-y-2">{renderNode(props.insights)}</div>
      </div>
    </section>
  ),
});

export const openuiShowcaseLibrary = createLibrary({
  root: "Showcase",
  components: [Showcase, MetricTile, ProgressBar, Insight],
  componentGroups: [
    {
      name: "展示面板",
      components: ["Showcase"],
      notes: ["每个 OpenUI Lang 程序必须以 root = Showcase(...) 开始。"],
    },
    {
      name: "内容组件",
      components: ["MetricTile", "ProgressBar", "Insight"],
      notes: [
        "先把每个 MetricTile / ProgressBar / Insight 写成独立变量，再放进 root 的数组里。",
        "ProgressBar 的 value 只能是 0 到 100 的数字。",
      ],
    },
  ],
});

const DataTable = defineComponent({
  name: "DataTable",
  description: "结构化数据列表：标题、说明、列名和行数据，适合展示工具返回的记录数组。",
  props: z.object({
    title: z.string().describe("列表标题"),
    description: z.string().optional().describe("列表说明，例如总条数"),
    columns: z.array(z.string()).describe("列名"),
    rows: z.array(z.array(z.string())).describe("行数据，按列顺序排列"),
  }),
  component: ({ props }) => {
    const toneOf = (cell: string): "ok" | "warn" | "bad" | undefined => {
      if (cell.startsWith("✅")) return "ok";
      if (cell.startsWith("⚠")) return "warn";
      if (cell.startsWith("❌")) return "bad";
      return undefined;
    };
    const toneClass: Record<"ok" | "warn" | "bad", string> = {
      ok: "bg-emerald-50 text-emerald-700 ring-emerald-600/15 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-400/20",
      warn: "bg-amber-50 text-amber-700 ring-amber-600/15 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-400/20",
      bad: "bg-rose-50 text-rose-700 ring-rose-600/15 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-400/20",
    };
    return (
      <section className="my-3 overflow-hidden rounded-2xl border border-black/[0.07] bg-gradient-to-b from-white to-[#fbfbfc] shadow-[0_14px_36px_-24px_rgba(0,0,0,0.45)] dark:border-white/[0.08] dark:from-zinc-900 dark:to-zinc-950">
        <header className="flex items-center justify-between gap-3 border-b border-black/[0.06] bg-white/80 px-4 py-2.5 backdrop-blur dark:border-white/[0.08] dark:bg-zinc-900/80">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--brand-50)] text-[var(--brand-700)] dark:bg-[var(--brand-500)]/15 dark:text-[var(--brand-300)]">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 10h18M9 10v10" />
              </svg>
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-[14px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">{props.title}</h3>
              {props.description ? (
                <p className="mt-0.5 truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">{props.description}</p>
              ) : null}
            </div>
          </div>
          <span className="shrink-0 rounded-full bg-black/[0.04] px-2.5 py-1 text-[11px] font-medium tabular-nums text-zinc-500 dark:bg-white/[0.06] dark:text-zinc-400">
            {props.rows.length} 行
          </span>
        </header>
        <div className="thin-scroll max-h-[460px] overflow-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-[12.5px] leading-5">
            <thead className="sticky top-0 z-10 bg-[#fafafa]/95 text-[11px] font-semibold uppercase tracking-[0.08em] text-zinc-500 backdrop-blur dark:bg-zinc-900/95 dark:text-zinc-400">
              <tr>
                {props.columns.map((column, index) => (
                  <th
                    key={`${column}-${index}`}
                    className={`whitespace-nowrap border-b border-black/[0.07] px-4 py-2 dark:border-white/[0.08] ${
                      index === 0 ? "w-[24%]" : ""
                    }`}
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
              {props.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="transition-colors hover:bg-[#fff8f3] dark:hover:bg-white/[0.03]">
                  {row.map((cell, cellIndex) => {
                    const tone = toneOf(cell);
                    return (
                      <td
                        key={`${rowIndex}-${cellIndex}`}
                        className={`max-w-[320px] px-4 py-2 align-top ${
                          cellIndex === 0
                            ? "font-medium text-zinc-900 dark:text-zinc-100"
                            : "text-zinc-700 dark:text-zinc-300"
                        }`}
                        title={cell}
                      >
                        {tone ? (
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${toneClass[tone]}`}>
                            {cell}
                          </span>
                        ) : (
                          <span className="line-clamp-2 block min-w-0">{cell}</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    );
  },
});

export const openuiDataLibrary = createLibrary({
  root: "DataTable",
  components: [DataTable],
});

/** 把工具结果解析出的表格数据序列化成 OpenUI Lang，交给 Renderer 渲染。 */
export function openuiLangForData(title: string, data: ToolDataView): string {
  const description = data.truncated
    ? `共 ${data.total} 条，显示前 ${data.rows.length} 条`
    : `共 ${data.total} 条`;
  return officialTableLang(
    title,
    description,
    data.columns,
    data.rows.map((row) => row.map((cell) => String(cell ?? ""))),
  );
}

/** 工具返回的 JSON 数组：在聊天消息里直接渲染成 OpenUI 数据列表。 */
export function ToolDataBlock({ title, data }: { title: string; data: ToolDataView }) {
  const code = openuiLangForData(title, data);
  if (!code) return null;
  return <OpenUIBlock code={code} label="工具数据列表" />;
}

/** 聊天正文里的 OpenUI 代码块：实时渲染，保留“查看源码”以便核对模型输出。 */
export function OpenUIBlock({
  code,
  library,
  label = "OpenUI 实时界面",
}: {
  code: string;
  library?: Library;
  label?: string;
}) {
  const isStreaming = useContext(OpenUIStreamingContext);
  const [showSource, setShowSource] = useState(false);
  const source = code.trim();
  if (!source) return null;
  const legacyRoot = source.match(/^\s*root\s*=\s*([A-Za-z0-9_]+)\s*\(/m)?.[1];
  const resolvedLibrary =
    library ??
    (legacyRoot === "DataTable"
      ? openuiDataLibrary
      : legacyRoot === "Showcase"
        ? openuiShowcaseLibrary
        : openuiChatLibrary);
  const compact =
    label === "OpenUI 数据列表" || label === "工具数据列表" || /\bTable\s*\(/.test(source);
  const sourceButton = (
    <button
      type="button"
      onClick={() => setShowSource((value) => !value)}
      className="rounded px-2 py-0.5 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.06]"
    >
      {showSource ? "隐藏源码" : "查看源码"}
    </button>
  );

  if (compact) {
    return (
      <div className="hl-openui my-3">
        <Renderer
          response={source}
          library={resolvedLibrary}
          isStreaming={isStreaming}
          onError={() => undefined}
        />
        <div className="mt-1.5 flex h-6 items-center justify-between px-1">
          <span className="text-[11px] text-zinc-400">
            {isStreaming ? "生成中…" : ""}
          </span>
          {sourceButton}
        </div>
        {showSource ? (
          <pre className="mt-2 max-h-72 overflow-auto rounded-xl border border-black/[0.07] bg-white px-3.5 py-3 text-[12px] leading-5 text-zinc-600 dark:border-white/[0.08] dark:bg-zinc-900 dark:text-zinc-300">
            <code>{source}</code>
          </pre>
        ) : null}
      </div>
    );
  }

  return (
    <div className="hl-openui hl-openui-frame my-3 overflow-hidden rounded-xl">
      <div className="flex items-center justify-between gap-3 border-b border-black/[0.06] px-3.5 py-2 dark:border-white/[0.08]">
        <div className="flex items-center gap-2 text-[12px] font-semibold tracking-tight text-zinc-800 dark:text-zinc-100">
          <span className="h-1.5 w-1.5 rounded-full bg-[#1d4ed8]" />
          {label}
          {isStreaming ? (
            <span className="rounded bg-[#1d4ed8]/10 px-2 py-0.5 text-[11px] font-normal text-[#1d4ed8]">
              生成中
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setShowSource((value) => !value)}
          className="rounded px-2 py-0.5 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
        >
          {showSource ? "隐藏源码" : "查看源码"}
        </button>
      </div>
      <div className="px-3.5 py-3">
        <Renderer
          response={source}
          library={resolvedLibrary}
          isStreaming={isStreaming}
          onError={() => undefined}
        />
      </div>
      {showSource ? (
        <pre className="max-h-72 overflow-auto border-t border-black/[0.06] bg-white px-3.5 py-3 text-[12px] leading-5 text-zinc-600 dark:border-white/[0.08] dark:bg-zinc-900 dark:text-zinc-300">
          <code>{source}</code>
        </pre>
      ) : null}
    </div>
  );
}
