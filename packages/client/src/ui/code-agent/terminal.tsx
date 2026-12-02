import { useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import {
  LONG_REPLY_CHARS,
  truncateAtParagraph,
  type TerminalLine,
} from "./run-log.ts";

export function AgentReplyView({ text, streaming }: { text: string; streaming?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > LONG_REPLY_CHARS;
  const collapsed = long && !expanded;
  const shown = collapsed ? truncateAtParagraph(text, LONG_REPLY_CHARS) : text;
  return (
    <div className="my-3 flex gap-2.5">
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-[11px] text-zinc-600">
        ◆
      </span>
      <div className="min-w-0 flex-1">
        <div
          className={`markdown text-[12.5px] leading-relaxed text-zinc-800 ${streaming ? "streaming-cursor" : ""}`}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
            components={{
              a: ({ node: _node, ...props }) => (
                <a {...props} target="_blank" rel="noreferrer noopener" />
              ),
            }}
          >
            {shown || (streaming ? "…" : "")}
          </ReactMarkdown>
        </div>
        {long ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 text-[11px] text-zinc-500 hover:text-zinc-800"
          >
            {expanded ? "收起" : `展开全文（${text.length} 字）`}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 把历史执行记录转成对话行；kind / detail 保留供折叠渲染 */

export function TerminalLineView({ line }: { line: TerminalLine }) {
  const [expanded, setExpanded] = useState(false);
  const kind = line.kind;

  // 任务 brief：完整 Markdown，默认收起只显示目标段，点开看验收标准等全部
  if (kind === "goal") {
    const full = line.text;
    const long = full.length > 360;
    const shown = long && !expanded ? full.slice(0, 360).replace(/\n## .*$/s, "") + "\n…" : full;
    return (
      <div className="my-3 overflow-hidden rounded-xl border border-violet-500/20 bg-violet-500/[0.05]">
        <div className="border-b border-violet-500/10 px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-violet-500">
          任务
        </div>
        <div className="markdown px-3.5 py-2 text-[12px] leading-relaxed text-zinc-700">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
          >
            {shown}
          </ReactMarkdown>
        </div>
        {long ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="w-full border-t border-violet-500/10 px-3.5 py-1.5 text-left text-[11px] text-violet-600 hover:bg-violet-500/[0.06]"
          >
            {expanded ? "收起任务详情" : `展开完整任务（${full.length} 字）`}
          </button>
        ) : null}
      </div>
    );
  }
  if (kind === "usage") {
    return <div className="py-0.5 text-right text-[10px] text-zinc-400">{line.text}</div>;
  }

  // 思考：默认折叠成一行，点开才看全文
  if (kind === "thought") {
    const preview = line.text.replace(/\s+/g, " ").slice(0, 64);
    return (
      <div className="my-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center gap-2 rounded-lg bg-zinc-100 px-3 py-1.5 text-left text-[11px] text-zinc-500 transition hover:bg-zinc-200"
          aria-expanded={expanded}
        >
          <span className="select-none text-zinc-400">{expanded ? "▾" : "▸"}</span>
          <span className="shrink-0">思考</span>
          <span className="truncate italic text-zinc-400">{expanded ? "" : preview}</span>
          {line.streaming ? (
            <span className="ml-auto shrink-0 text-[10px] text-sky-500">思考中…</span>
          ) : (
            <span className="ml-auto shrink-0 text-[10px] text-zinc-400">{line.text.length} 字</span>
          )}
        </button>
        {expanded ? (
          <div className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-zinc-50 px-3 py-2 text-[11.5px] italic leading-relaxed text-zinc-500">
            {line.text}
            {line.streaming ? <span className="streaming-cursor" /> : null}
          </div>
        ) : null}
      </div>
    );
  }

  // 工具调用：一行标题，结果默认折叠
  if (kind === "tool") {
    return (
      <div className="my-1.5 overflow-hidden rounded-lg border border-zinc-200 bg-white">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          disabled={!line.detail}
          className="flex w-full items-start gap-2 px-3 py-2 text-left text-[11.5px] text-zinc-700 disabled:cursor-default"
          aria-expanded={expanded}
        >
          <span className={`mt-px shrink-0 ${line.status === "failed" ? "text-rose-500" : line.status === "done" ? "text-emerald-500" : "text-sky-500"}`}>
            {line.status === "failed" ? "✗" : line.status === "done" ? "✓" : "●"}
          </span>
          <span className="min-w-0 flex-1 break-all font-mono">{line.text}</span>
          {line.detail ? (
            <span className="shrink-0 select-none text-[10px] text-zinc-400">
              {expanded ? "收起" : "结果"}
            </span>
          ) : null}
        </button>
        {expanded && line.detail ? (
          <pre className="thin-scroll max-h-64 overflow-auto border-t border-zinc-100 bg-zinc-50 px-3 py-2 font-mono text-[10.5px] leading-relaxed text-zinc-600">
            {line.detail}
          </pre>
        ) : null}
      </div>
    );
  }

  if (kind === "result") {
    return (
      <div className="my-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center gap-2 rounded-lg bg-zinc-100 px-3 py-1.5 text-left text-[11px] text-zinc-500 hover:bg-zinc-200"
          aria-expanded={expanded}
        >
          <span className="select-none text-zinc-400">{expanded ? "▾" : "▸"}</span>
          <span>工具输出</span>
          <span className="ml-auto text-[10px] text-zinc-400">{line.text.length} 字</span>
        </button>
        {expanded ? (
          <pre className="thin-scroll max-h-64 overflow-auto rounded-lg bg-zinc-50 px-3 py-2 font-mono text-[10.5px] leading-relaxed text-zinc-600">
            {line.text}
          </pre>
        ) : null}
      </div>
    );
  }

  // 你接管后输入的内容
  if (line.who === "you") {
    return (
      <div className="my-3 flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-zinc-900 px-3.5 py-2 text-[12px] leading-relaxed text-white">
          <span className="whitespace-pre-wrap break-words">{line.text}</span>
        </div>
      </div>
    );
  }

  // 系统提示（已接管 / 切换历史）
  if (line.who === "system" && !kind) {
    return (
      <div className="my-3 text-center text-[10.5px] text-zinc-400">
        <span className="rounded-full bg-zinc-100 px-3 py-1">{line.text}</span>
      </div>
    );
  }

  // 原始日志/提示：灰色小字，不当成助手回复
  if (kind === "raw") {
    return (
      <div className="my-1.5 rounded-lg bg-zinc-100/70 px-3 py-1.5 text-[10.5px] text-zinc-400">
        {line.text}
      </div>
    );
  }

  // 助手最终回复：Markdown 富文本，超长折叠
  return <AgentReplyView text={line.text} streaming={line.streaming} />;
}
