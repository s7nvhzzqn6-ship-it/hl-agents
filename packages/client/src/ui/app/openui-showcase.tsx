import { createContext, useContext, useState } from "react";
import { createLibrary, defineComponent, Renderer, type Library } from "@openuidev/react-lang";
import type { ToolDataView } from "@hl/protocol";
import { z } from "zod/v4";

export const OpenUIStreamingContext = createContext(false);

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
            className="h-full rounded-full bg-gradient-to-r from-[#ff8a4c] to-[#ff5a1f]"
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
      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#ff6b35]" />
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
        <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#c2410c]">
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
  component: ({ props }) => (
    <section className="my-2 overflow-hidden rounded-xl border border-black/[0.08] bg-white shadow-[0_1px_4px_rgba(0,0,0,0.04)]">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-black/[0.06] bg-[#fafafa] px-3.5 py-2.5">
        <h3 className="text-[14px] font-semibold text-zinc-900">{props.title}</h3>
        {props.description ? (
          <span className="text-[11.5px] text-zinc-500">{props.description}</span>
        ) : null}
      </header>
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full min-w-[520px] border-collapse text-left text-[12.5px] leading-5">
          <thead className="sticky top-0 z-10 bg-white text-[11.5px] uppercase tracking-wide text-zinc-500">
            <tr>
              {props.columns.map((column, index) => (
                <th
                  key={`${column}-${index}`}
                  className="whitespace-nowrap border-b border-black/[0.08] px-3 py-2 font-medium"
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="odd:bg-white even:bg-black/[0.015]">
                {row.map((cell, cellIndex) => (
                  <td
                    key={`${rowIndex}-${cellIndex}`}
                    className="max-w-[280px] truncate border-b border-black/[0.05] px-3 py-2 text-zinc-700"
                    title={cell}
                  >
                    {cellIndex === 0 ? <span className="font-medium text-zinc-900">{cell}</span> : cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  ),
});

export const openuiDataLibrary = createLibrary({
  root: "DataTable",
  components: [DataTable],
});

function openuiString(value: string): string {
  return JSON.stringify(value);
}

/** 把工具结果解析出的表格数据序列化成 OpenUI Lang，交给 Renderer 渲染。 */
export function openuiLangForData(title: string, data: ToolDataView): string {
  const description = data.truncated
    ? `共 ${data.total} 条，显示前 ${data.rows.length} 条`
    : `共 ${data.total} 条`;
  const columns = data.columns.map(openuiString).join(", ");
  const rows = data.rows
    .map((row) => `[${row.map(openuiString).join(", ")}]`)
    .join(", ");
  return `root = DataTable(${openuiString(title)}, ${openuiString(description)}, [${columns}], [${rows}])`;
}

/** 工具返回的 JSON 数组：在聊天消息里直接渲染成 OpenUI 数据列表。 */
export function ToolDataBlock({ title, data }: { title: string; data: ToolDataView }) {
  const code = openuiLangForData(title, data);
  if (!code) return null;
  return <OpenUIBlock code={code} library={openuiDataLibrary} label="工具数据列表" />;
}

/**
 * 可粘贴到 Bot 的 SOUL.md，让模型在用户要求“可视化展示 / 仪表盘 / 卡片”时输出 OpenUI Lang。
 * 前端会把 ```openui 代码块渲染成真正的 React 界面。
 */
export const openuiShowcasePrompt = openuiShowcaseLibrary.prompt({
  preamble: "你是数据可视化助手。普通回答使用 Markdown；需要可视化时输出 OpenUI Lang。",
  additionalRules: [
    "只有用户明确要求图表、看板、卡片或可视化展示时才输出 OpenUI Lang。",
    "OpenUI Lang 必须放在 ```openui 代码块里，代码块前后可以有简短 Markdown 说明。",
    "只使用 Showcase、MetricTile、ProgressBar、Insight 四个组件。",
    "不要在代码块外重复输出 OpenUI Lang 源码。",
  ],
  examples: [
    [
      "root = Showcase(\"实时看板\", \"渠道增长周报\", \"本周新增与转化同步提升。\", [m1], [b1], [i1])",
      "m1 = MetricTile(\"新增用户\", \"1,284\", \"+18.6%\")",
      "b1 = ProgressBar(\"移动端\", 78, \"主要增长来源\")",
      "i1 = Insight(\"建议\", \"把预算向高转化时段倾斜\")",
    ].join("\n"),
  ],
});

/** 聊天正文里的 OpenUI 代码块：实时渲染，保留“查看源码”以便核对模型输出。 */
export function OpenUIBlock({
  code,
  library = openuiShowcaseLibrary,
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

  return (
    <div className="my-3 overflow-hidden rounded-2xl border border-[#ff6b35]/25 bg-[#fffaf7]">
      <div className="flex items-center justify-between gap-3 border-b border-[#ff6b35]/15 px-3.5 py-2">
        <div className="flex items-center gap-2 text-[12px] font-medium text-[#9a3412]">
          <span className="h-2 w-2 rounded-full bg-[#ff6b35]" />
          {label}
          {isStreaming ? (
            <span className="rounded-full bg-[#ff6b35]/10 px-2 py-0.5 text-[11px] font-normal text-[#c2410c]">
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
          library={library}
          isStreaming={isStreaming}
          onError={() => undefined}
        />
      </div>
      {showSource ? (
        <pre className="max-h-72 overflow-auto border-t border-[#ff6b35]/15 bg-white px-3.5 py-3 text-[12px] leading-5 text-zinc-600">
          <code>{source}</code>
        </pre>
      ) : null}
    </div>
  );
}
