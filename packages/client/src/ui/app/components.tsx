import {
  Suspense,
  lazy,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { delegationBriefOf, type BotAvatarStyle, type BotSummary, type ContextUsageView, type PlanView, type ToolView, type TurnView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { BotAvatar, type BotAvatarPhase } from "../bot-avatar.tsx";
import { BrandMark } from "../brand.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileIcon,
  MessageSquareIcon,
  PlayIcon,
  SettingsIcon,
  XIcon,
} from "../icons.tsx";
import { errorLabel, toolLabel } from "../bot-settings/tool-labels.ts";
import { ArtifactCard } from "./artifact-card.tsx";
import {
  botIdFromArtifactUrl,
  cleanAssistantMarkdown,
  resolveWorkspaceMedia,
  type ArtifactRef,
} from "./artifacts.ts";
import {
  cancelFollowBottom,
  formatBytes,
  formatClock,
  followBottom,
  presenceDotClass,
  presenceLabel,
  shouldAnimateSidebarAvatar,
  statusLabel,
  turnUserText,
  type BotPresence,
  type PendingAttachment,
} from "./helpers.ts";
import { OpenUIStreamingContext } from "./openui-markdown.ts";
import {
  parseDelegationTask,
  splitDelegationDetail,
  type DelegationDetailView,
} from "./delegation-detail.ts";
import {
  executionRoundLabel,
  executionSummaryText,
  groupExecutionTools,
  LEGACY_STEPS_INITIAL,
  LEGACY_STEPS_PAGE,
  legacyVisibleSteps,
  type ExecutionRoundGroup,
} from "./execution-groups.ts";
import { OpenUIBlock } from "./openui-lazy.tsx";
import { useShowTurnUsage } from "./appearance.ts";
const TurnDetailsDialog = lazy(() => import("./dialogs.tsx").then((module) => ({ default: module.TurnDetailsDialog })));

/** 回复正文中的工作区图片/视频：像文章插图一样嵌在文字中间 */
function InlineMedia({
  botId,
  path,
  name,
  kind,
}: {
  botId: string;
  path: string;
  name: string;
  kind: "image" | "video";
}) {
  const [broken, setBroken] = useState(false);
  const url = api.workspaceContentUrl(botId, path);
  if (broken) {
    return (
      <a
        href={api.workspaceDownloadUrl(botId, path)}
        className="my-1 inline-block text-[13px] text-zinc-600 underline decoration-zinc-300 underline-offset-2"
      >
        {name}（媒体加载失败，点击查看）
      </a>
    );
  }
  if (kind === "video") {
    return (
      <span className="my-2 block w-fit max-w-full">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          onError={() => setBroken(true)}
          className="block max-h-[420px] max-w-full rounded-xl bg-black shadow-sm"
        />
        <span className="mt-1 block truncate text-[12px] text-zinc-500" title={path}>
          {name}
        </span>
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={name}
      onError={() => setBroken(true)}
      className="my-2 block max-h-[420px] max-w-full rounded-xl border border-black/[0.07] object-contain shadow-sm"
    />
  );
}

/** 从高亮后的 code 节点里取回原始代码文本 */
function codeBlockText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(codeBlockText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return codeBlockText(node.props.children);
  return "";
}

/** 代码块右上角复制按钮；pre 本身保留，语法高亮和换行都不受影响 */
function CodeBlock({
  children,
  preProps,
}: {
  children: ReactNode;
  preProps: ComponentPropsWithoutRef<"pre">;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div className="code-block">
      <button
        type="button"
        onClick={() => {
          const clipboard = navigator.clipboard;
          if (!clipboard) return;
          const code = codeBlockText(children).replace(/\n$/, "");
          void clipboard
            .writeText(code)
            .then(() => {
              setCopied(true);
              if (timerRef.current !== null) window.clearTimeout(timerRef.current);
              timerRef.current = window.setTimeout(() => {
                timerRef.current = null;
                setCopied(false);
              }, 1500);
            })
            .catch(() => undefined);
        }}
        className="code-block-copy"
        aria-label="复制代码"
        title="复制代码"
      >
        {copied ? <CheckIcon size={12} className="text-emerald-600" /> : <CopyIcon size={12} />}
        {copied ? "已复制" : "复制"}
      </button>
      <pre {...preProps}>{children}</pre>
    </div>
  );
}

/** 稳定的组件类型，避免父组件重渲染时把代码块连同复制状态一起重置 */
const MarkdownPre: NonNullable<Components["pre"]> = ({ node: _node, children, ...preProps }) => {
  const openui = (Array.isArray(children) ? children : [children]).find(
    (child): child is ReactElement<{ className?: string; children?: ReactNode }> =>
      isValidElement<{ className?: string; children?: ReactNode }>(child) &&
      /language-openui\b/.test(child.props.className ?? ""),
  );
  if (openui) return <OpenUIBlock code={codeBlockText(openui.props.children)} />;
  return <CodeBlock preProps={preProps}>{children}</CodeBlock>;
};

/** 代码高亮依赖（highlight.js 常用语言包）较大：仅正文里出现围栏代码块时按需加载 */
type RehypeHighlightPlugin = (typeof import("rehype-highlight"))["default"];
let highlightPlugin: RehypeHighlightPlugin | null = null;
let highlightLoading = false;
const highlightListeners = new Set<() => void>();

function subscribeHighlight(listener: () => void): () => void {
  highlightListeners.add(listener);
  return () => {
    highlightListeners.delete(listener);
  };
}

function getHighlightSnapshot(): RehypeHighlightPlugin | null {
  return highlightPlugin;
}

function loadHighlightPlugin(): void {
  if (highlightPlugin || highlightLoading) return;
  highlightLoading = true;
  void import("rehype-highlight")
    .then((module) => {
      highlightPlugin = module.default;
      for (const listener of highlightListeners) listener();
    })
    .catch(() => undefined)
    .finally(() => {
      highlightLoading = false;
    });
}

function useHighlightPlugin(enabled: boolean): RehypeHighlightPlugin | null {
  const plugin = useSyncExternalStore(subscribeHighlight, getHighlightSnapshot, getHighlightSnapshot);
  useEffect(() => {
    if (enabled && !plugin) loadHighlightPlugin();
  }, [enabled, plugin]);
  return enabled ? plugin : null;
}

/**
 * 只依赖正文内容的 Markdown 块。
 * 流式输出时只有正在追加的那一轮正文变化，历史轮次命中缓存，不再重复解析与代码高亮。
 */
export const MarkdownBody = memo(function MarkdownBody({
  text,
  botId,
  className,
  highlight = false,
  streaming = false,
}: {
  text: string;
  botId: string;
  className: string;
  highlight?: boolean;
  streaming?: boolean;
}) {
  // 不再把 Markdown 表格自动转成 OpenUI 大表格（避免刷屏式宽表）；普通表格按 Markdown 渲染。
  const hasCodeFence =
    Boolean(text) && highlight && !streaming && (text.includes("```") || text.includes("~~~"));
  const highlighter = useHighlightPlugin(hasCodeFence);
  if (!text) return null;
  const source = text;
  return (
    <OpenUIStreamingContext.Provider value={streaming}>
      <div className={className}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          {...(highlighter
            ? { rehypePlugins: [[highlighter, { detect: false, ignoreMissing: true }]] }
            : {})}
          components={markdownComponentsFor(botId)}
        >
          {source}
        </ReactMarkdown>
      </div>
    </OpenUIStreamingContext.Provider>
  );
});

/**
 * Markdown 里的图片与工作区媒体链接都内联渲染，其他链接保持外链。
 * 按 Bot 缓存整套 components，避免每次渲染都新建对象。
 */
const markdownComponentsCache = new Map<string, Components>();

function markdownComponentsFor(botId: string): Components {
  let cached = markdownComponentsCache.get(botId);
  if (!cached) {
    cached = messageMarkdownComponents(botId);
    markdownComponentsCache.set(botId, cached);
  }
  return cached;
}

function messageMarkdownComponents(botId: string): Components {
  return {
    pre: MarkdownPre,
    img: ({ node: _node, src, alt, ...props }) => {
      const media = resolveWorkspaceMedia(src ?? "", botId);
      if (!media) return <img {...props} src={src} alt={alt} />;
      return (
        <InlineMedia
          botId={media.botId}
          path={media.path}
          name={alt || media.path.split("/").pop() || "图片"}
          kind={media.kind}
        />
      );
    },
    a: ({ node: _node, href, children, ...props }) => {
      const media = resolveWorkspaceMedia(href ?? "", botId);
      if (media) {
        return (
          <InlineMedia
            botId={media.botId}
            path={media.path}
            name={media.path.split("/").pop() || "媒体"}
            kind={media.kind}
          />
        );
      }
      return (
        <a {...props} href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    },
  };
}

/** 委托消息开头的 @ 对阅读没有帮助，往来记录里只保留正文 */
export function stripDelegationMention(
  content: string,
  names: Array<string | null | undefined>,
): string {
  const text = content.trim();
  for (const name of names) {
    if (!name) continue;
    const token = "@" + name;
    if (!text.startsWith(token)) continue;
    const rest = text.slice(token.length);
    if (rest === "" || /^\s/.test(rest)) return rest.trim();
  }
  return text;
}

/** 委派任务卡片：长指令默认折叠成两行，点“展开全部”再看完整要求 */
export function DelegatedTaskCard({ target, task }: { target: string; task: string }) {
  const [open, setOpen] = useState(false);
  const longTask = task.length > 160 || task.split("\n").length > 2;
  return (
    <div className="flex max-w-[85%] items-start gap-1">
      <CopyButton
        text={task}
        label="复制委派内容"
        className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
      />
      <div className="min-w-0 rounded-2xl rounded-tr-md border border-black/[0.07] bg-black/[0.025] px-4 py-2.5 text-[13px] leading-6 text-zinc-700">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-[var(--accent)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            委派给
          </span>
          <span className="font-medium text-zinc-800">{target}</span>
          {longTask ? (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              className="ml-auto shrink-0 rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-800"
            >
              {open ? "收起" : "展开全部"}
            </button>
          ) : null}
        </div>
        <p
          className={
            "mt-1.5 whitespace-pre-wrap break-words " +
            (longTask && !open ? "line-clamp-2 text-zinc-500" : "")
          }
        >
          {task}
        </p>
      </div>
    </div>
  );
}

/** 目标 Bot 收到的委派内容：任务优先，补充说明与旧版附带背景默认折叠，避免大段包装文本占满聊天区。 */
export function DelegatedBriefCard({
  task,
  context,
  background,
}: {
  task: string;
  context?: string;
  background?: string;
}) {
  const [openTask, setOpenTask] = useState(false);
  const [openContext, setOpenContext] = useState(false);
  const [openBackground, setOpenBackground] = useState(false);
  const longTask = task.length > 160 || task.split("\n").length > 2;
  return (
    <div className="flex min-w-0 max-w-[85%] items-start gap-1">
      <CopyButton
        text={task}
        label="复制委托内容"
        className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
      />
      <div className="min-w-0 rounded-2xl rounded-tl-md border border-black/[0.07] bg-black/[0.025] px-4 py-2.5 text-[13px] leading-6 text-zinc-700">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-[var(--accent)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            委托任务
          </span>
          {longTask ? (
            <button
              type="button"
              onClick={() => setOpenTask((value) => !value)}
              aria-expanded={openTask}
              className="ml-auto shrink-0 rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-800"
            >
              {openTask ? "收起" : "展开全部"}
            </button>
          ) : null}
        </div>
        <p
          className={
            "mt-1.5 whitespace-pre-wrap break-words " +
            (longTask && !openTask ? "line-clamp-2 text-zinc-500" : "")
          }
        >
          {task}
        </p>
        {context ? (
          <div className="mt-2 border-t border-black/[0.06] pt-2">
            <button
              type="button"
              onClick={() => setOpenContext((value) => !value)}
              aria-expanded={openContext}
              className="rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-800"
            >
              {openContext ? "收起补充说明" : `补充说明（${context.length} 字）`}
            </button>
            {openContext ? (
              <p className="mt-1.5 whitespace-pre-wrap break-words text-zinc-600">{context}</p>
            ) : null}
          </div>
        ) : null}
        {background ? (
          <div className="mt-2 border-t border-black/[0.06] pt-2">
            <button
              type="button"
              onClick={() => setOpenBackground((value) => !value)}
              aria-expanded={openBackground}
              className="rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-800"
            >
              {openBackground ? "收起附带背景" : `查看附带背景（${background.length} 字）`}
            </button>
            {openBackground ? (
              <p className="mt-1.5 whitespace-pre-wrap break-words text-zinc-500">
                {background}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 委派结果尾注：把目标 Bot、耗时、工具统计做成紧凑元信息条，而不是一长串箭头文本 */
export function DelegationDetailBar({ detail }: { detail: DelegationDetailView }) {
  const shownTools = detail.tools.slice(0, 8);
  const hiddenTools = detail.tools.length - shownTools.length;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 rounded-xl border border-black/[0.055] bg-black/[0.018] px-2.5 py-2 text-[11.5px] leading-5 text-zinc-500">
      <span className="mr-0.5 text-[11px] font-medium tracking-wide text-zinc-400">委派详情</span>
      {detail.target ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-zinc-600">
          目标 {detail.target}
          {detail.targetId ? `（${detail.targetId}）` : ""}
        </span>
      ) : null}
      {detail.duration ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 tabular-nums text-zinc-600">
          耗时 {detail.duration}
        </span>
      ) : null}
      {detail.toolCount !== undefined ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 tabular-nums text-zinc-600">
          工具 {detail.toolCount} 次
        </span>
      ) : null}
      {shownTools.map((tool) => (
        <span
          key={tool.name}
          className="rounded-full bg-black/[0.035] px-2 py-0.5 font-mono text-[11px] text-zinc-500"
        >
          {tool.name} × {tool.count}
        </span>
      ))}
      {hiddenTools > 0 ? (
        <span className="rounded-full bg-black/[0.035] px-2 py-0.5 text-zinc-500">
          +{hiddenTools} 种工具
        </span>
      ) : null}
      {detail.files ? (
        <span className="rounded-full bg-[var(--success)]/10 px-2 py-0.5 text-[var(--success)]">
          {detail.files}
        </span>
      ) : null}
      {detail.extra.map((item, index) => (
        <span key={index} className="text-zinc-400">
          {item}
        </span>
      ))}
    </div>
  );
}

/** 与某个 Bot 的委托往来：Bot 面板弹窗内复用同一套渲染 */
export function PlanBlock({ plan }: { plan: PlanView }) {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "done").length;
  return (
    <div className="mb-2 rounded-xl border border-black/[0.07] bg-black/[0.015] px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-[11.5px] text-zinc-500">
        <span>执行计划</span>
        <span className="tabular-nums">
          {done}/{total} 完成
        </span>
      </div>
      <ol className="flex flex-col gap-1">
        {plan.steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2 text-[13px] leading-5">
            <span
              className={
                "mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border text-[10px] " +
                (step.status === "done"
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700"
                  : step.status === "in_progress"
                    ? "border-amber-500/60 bg-amber-500/15 text-amber-700"
                    : "border-black/[0.14] text-transparent")
              }
              aria-hidden="true"
            >
              {step.status === "done" ? "✓" : step.status === "in_progress" ? "…" : ""}
            </span>
            <span
              className={
                step.status === "done"
                  ? "text-zinc-400 line-through"
                  : step.status === "in_progress"
                    ? "font-medium text-zinc-900"
                    : "text-zinc-700"
              }
            >
              {step.text}
              <span className="sr-only">
                {step.status === "done" ? "（已完成）" : step.status === "in_progress" ? "（进行中）" : "（待办）"}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 执行轨迹的实时计时：运行中每秒刷新，结束后固定为本轮实际用时 */
function useExecElapsed(startedAt: number, running: boolean, endedAt?: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) {
      setNow(Date.now());
      return;
    }
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  const ms = Math.max(0, (endedAt ?? (running ? now : Date.now())) - startedAt);
  if (ms < 1000) return "不足 1 秒";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** 把流式思考尾部整理成 1–2 句完整的话，避免从半个词/半个符号中间开始截断。 */
function thinkingSnippet(raw: string, maxChars = 180): string {
  // 只看尾部一小段即可，避免每帧对整段超长思考做正则与空白折叠。
  const tail = raw.length > 1_200 ? raw.slice(-1_200) : raw;
  const tidy = tail.replace(/\s+/g, " ").trim();
  if (!tidy) return "";
  const sentences = tidy.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [tidy];
  let out = "";
  for (let index = sentences.length - 1; index >= 0; index -= 1) {
    const part = sentences[index]?.trim() ?? "";
    if (!part) continue;
    const joined = out ? part + out : part;
    if (out && joined.length > maxChars) break;
    out = joined;
    if (out.length >= Math.min(maxChars, 120)) break;
  }
  if (!out) out = tidy.slice(-maxChars);
  return out.length > maxChars ? "… " + out.slice(-maxChars) : out;
}

/** 运行中步骤的实时耗时：工具开始时计时，每秒刷新，结束后隐藏。 */
function useRunningSeconds(running: boolean): number | null {
  const startedRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    startedRef.current = Date.now();
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  return running ? Math.max(0, Math.floor((now - startedRef.current) / 1000)) : null;
}

/** 单步工具调用：轮次内单行摘要，点击展开参数与输出 */
function ExecutionStep({
  tool,
  index,
}: {
  tool: ToolView;
  index: number;
}) {
  const running = tool.state === "running";
  const runningSeconds = useRunningSeconds(running);
  const runningLabel =
    runningSeconds === null
      ? ""
      : runningSeconds < 60
        ? `${runningSeconds} 秒`
        : `${Math.floor(runningSeconds / 60)} 分 ${runningSeconds % 60} 秒`;
  const failed = tool.state === "error";
  const summary = tool.summary?.trim() ?? "";
  const preview = tool.preview?.trim() ?? "";
  const label = toolLabel(tool.name);
  const knownTool = label !== tool.name;
  const hasDetail = Boolean(summary || preview);
  const [open, setOpen] = useState(false);
  const expanded = hasDetail && open;
  return (
    <div
      className={
        "exec-step-row " +
        (running ? "is-running" : failed ? "is-error" : "is-done") +
        (expanded ? " is-open" : "")
      }
    >
      <span
        className={
          "exec-step-dot " + (running ? "is-running" : failed ? "is-error" : "is-done")
        }
        aria-hidden="true"
      >
        {running ? <i className="exec-live-dot" /> : failed ? <XIcon size={10} /> : <CheckIcon size={10} />}
      </span>
      <span className="exec-step-index">{String(index + 1).padStart(2, "0")}</span>
      <span
        className={
          "exec-step-name " +
          (knownTool ? "text-[12px]" : "font-mono text-[11px] text-zinc-700")
        }
        title={tool.name}
      >
        {label}
      </span>
      <span className="exec-step-brief" title={summary || undefined}>
        {summary || (running ? "正在准备参数…" : "")}
      </span>
      <span className="exec-step-meta">
        {running ? (
          <span className="inline-flex items-center gap-1 text-amber-700">
            <i className="exec-live-dot" aria-hidden="true" />
            {runningLabel ? <span className="font-normal tabular-nums">{runningLabel}</span> : null}
          </span>
        ) : failed ? (
          <span className="font-medium text-rose-600">
            {tool.errorCode ? errorLabel(tool.errorCode) : "失败"}
          </span>
        ) : tool.steps && tool.steps.length > 0 ? (
          <span className="text-zinc-500">子代理 {tool.steps.length} 步</span>
        ) : null}
      </span>
      {hasDetail ? (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={expanded}
          aria-label={expanded ? "收起步骤详情" : "展开步骤详情"}
          className="exec-step-toggle"
        >
          <ChevronDownIcon
            size={12}
            className={"transition-transform duration-200 " + (expanded ? "rotate-180" : "")}
          />
        </button>
      ) : (
        <span className="exec-step-toggle" aria-hidden="true" />
      )}
      {expanded ? (
        <div className="exec-step-detail">
          {summary ? (
            <div className="exec-detail-block">
              <div className="exec-detail-label">
                {tool.name === "bash" || tool.name === "http_request" || tool.name.startsWith("browser_")
                  ? "命令 / 参数"
                  : "参数"}
              </div>
              <pre className="exec-detail-pre thin-scroll">{summary}</pre>
            </div>
          ) : null}
          {preview ? (
            <div className={"exec-detail-block " + (failed ? "is-error" : "")}>
              <div className={"exec-detail-label " + (failed ? "exec-detail-label-error" : "")}>
                {failed ? "错误输出" : "输出"}
              </div>
              <pre className="exec-detail-pre thin-scroll">{preview}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ExecutionRoundSection({
  group,
  expanded,
  onToggle,
  indexOf,
  running,
  currentRound,
}: {
  group: ExecutionRoundGroup;
  expanded: boolean;
  onToggle: () => void;
  indexOf: Map<string, number>;
  running: boolean;
  currentRound: number | null;
}) {
  const isCurrent = running && group.round !== null && group.round === currentRound;
  const status = group.errorCount > 0 ? "is-error" : isCurrent ? "is-running" : "is-done";
  return (
    <div className={"exec-round " + (expanded ? "is-open" : "")}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="exec-round-head"
      >
        <span className={"exec-round-dot " + status} aria-hidden="true" />
        <span className="exec-round-title">{executionRoundLabel(group.round)}</span>
        <span className="exec-round-count">{group.tools.length} 步操作</span>
        {group.errorCount > 0 ? (
          <span className="exec-round-errors">{group.errorCount} 异常</span>
        ) : null}
        {isCurrent ? (
          <span className="exec-round-live">
            <i className="exec-live-dot" aria-hidden="true" />
            进行中
          </span>
        ) : null}
        <span className="exec-round-brief">
          {group.tools
            .slice(0, 3)
            .map((tool) => toolLabel(tool.name))
            .join(" · ") + (group.tools.length > 3 ? ` +${group.tools.length - 3}` : "")}
        </span>
        <ChevronDownIcon
          size={12}
          className={"exec-round-chevron " + (expanded ? "is-open" : "")}
        />
      </button>
      {expanded ? (
        <div className="exec-round-steps">
          {group.tools.map((tool) => (
            <ExecutionStep
              key={tool.callId}
              tool={tool}
              index={indexOf.get(tool.callId) ?? 0}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 旧记录没有保存工具所属轮次：不伪造一个“历史步骤”轮次分组，
 * 改为按执行顺序平铺；长列表首屏只显示少量步骤，按需继续展开。
 */
function LegacyExecutionSteps({
  tools,
  indexOf,
}: {
  tools: ToolView[];
  indexOf: Map<string, number>;
}) {
  const [visible, setVisible] = useState(LEGACY_STEPS_INITIAL);
  const total = tools.length;
  const shown = Math.min(total, visible);
  const remaining = total - shown;
  const expandedAll = remaining === 0;
  return (
    <div className="exec-legacy">
      <div className="exec-legacy-head">
        <span className="exec-legacy-note">旧版本未保存每步所属轮次，以下按执行顺序展示</span>
        {expandedAll && total > LEGACY_STEPS_INITIAL ? (
          <button
            type="button"
            className="exec-legacy-action"
            onClick={() => setVisible(LEGACY_STEPS_INITIAL)}
          >
            收起
          </button>
        ) : !expandedAll ? (
          <button
            type="button"
            className="exec-legacy-action"
            onClick={() => setVisible(total)}
          >
            显示全部 {total} 步
          </button>
        ) : null}
      </div>
      <div className="exec-legacy-steps">
        {tools.slice(0, shown).map((tool) => (
          <ExecutionStep
            key={tool.callId}
            tool={tool}
            index={indexOf.get(tool.callId) ?? 0}
          />
        ))}
      </div>
      {remaining > 0 ? (
        <button
          type="button"
          className="exec-legacy-more"
          onClick={() => setVisible((current) => legacyVisibleSteps(current, total, LEGACY_STEPS_PAGE))}
        >
          <ChevronDownIcon size={12} />
          再显示 {Math.min(LEGACY_STEPS_PAGE, remaining)} 步（还剩 {remaining} 步）
        </button>
      ) : null}
    </div>
  );
}

/**
 * 执行轨迹：按 AI 请求轮次分组，轮内步骤单行展示；运行中跟随当前轮，完成后折叠历史轮。
 */
function ExecutionTrace({
  turn,
  active,
  onStop,
}: {
  turn: TurnView;
  active: boolean;
  onStop?: () => void;
}) {
  const running = turn.status === "running";
  const [open, setOpen] = useState(running);
  const [following, setFollowing] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(false);
  const elapsed = useExecElapsed(turn.startedAt, running, turn.endedAt);
  const groups = useMemo(() => groupExecutionTools(turn), [turn]);
  const toolIndex = useMemo(
    () => new Map(turn.tools.map((tool, index) => [tool.callId, index])),
    [turn.tools],
  );
  const [expandedRounds, setExpandedRounds] = useState<Set<string>>(new Set());
  const currentGroup = groups.groups[groups.groups.length - 1];
  const currentRound = currentGroup?.round ?? null;
  const currentKey = currentGroup ? (currentRound === null ? "legacy" : String(currentRound)) : "";
  const lastAutoKeyRef = useRef<string | null>(null);
  const wasRunningRef = useRef(running);
  const errorCount = groups.errorCount;
  const turnFailed =
    !running &&
    (turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted");
  const recoveredErrorCount = !running && !turnFailed ? errorCount : 0;
  const traceSignature = `${groups.rounds ?? ""}:${turn.tools
    .map(
      (tool) =>
        `${tool.callId}:${tool.round ?? ""}:${tool.state}:${tool.summary?.length ?? 0}:${tool.preview?.length ?? 0}`,
    )
    .join("|")}`;
  const roundKeys = groups.groups.map((group) =>
    group.round === null ? "legacy" : String(group.round),
  );
  const allExpanded = roundKeys.length > 0 && roundKeys.every((key) => expandedRounds.has(key));

  useEffect(() => {
    if (running) {
      setOpen(true);
      setFollowing(true);
    }
  }, [running]);

  useEffect(() => {
    if (running) {
      if (!currentKey || lastAutoKeyRef.current === currentKey) return;
      lastAutoKeyRef.current = currentKey;
      wasRunningRef.current = true;
      setExpandedRounds(new Set([currentKey]));
      return;
    }
    if (wasRunningRef.current) {
      wasRunningRef.current = false;
      setExpandedRounds(new Set());
    }
  }, [running, currentKey]);

  useEffect(() => {
    // 只有运行中的当前轮需要自动跟随到底部；打开已完成的历史记录时停留在顶部。
    if (!running || !open || !following) return;
    const node = bodyRef.current;
    if (!node) return;
    autoFollowRef.current = true;
    followBottom(node, 220);
    const timer = window.setTimeout(() => {
      autoFollowRef.current = false;
    }, 280);
    return () => {
      window.clearTimeout(timer);
      autoFollowRef.current = false;
      cancelFollowBottom(node);
    };
  }, [running, open, following, traceSignature, expandedRounds]);

  return (
    <section
      className="exec-trace-shell fade-in relative mb-3 mt-2.5 overflow-hidden rounded-2xl border border-black/[0.07] bg-white/70"
      aria-label="执行过程"
    >
      <div className="flex items-center gap-1.5 pr-2">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-500 transition-colors hover:bg-black/[0.018] hover:text-zinc-700"
        >
          <span
            className={
              "exec-trace-badge " +
              (running ? "is-running" : turnFailed ? "is-error" : "is-done")
            }
            aria-hidden="true"
          >
            {running ? null : turnFailed ? <XIcon size={10} /> : <CheckIcon size={10} />}
          </span>
          <span className="shrink-0 font-semibold text-zinc-800">执行过程</span>
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[11.5px] text-zinc-400">
            {groups.rounds !== undefined ? (
              <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px tabular-nums text-zinc-500">
                {groups.rounds} 轮
              </span>
            ) : null}
            <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px tabular-nums text-zinc-500">
              {groups.steps} 步操作
            </span>
            <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px tabular-nums text-zinc-500">
              用时 {elapsed}
            </span>
            {errorCount > 0 ? (
              turnFailed ? (
                <span className="shrink-0 rounded-full bg-rose-500/10 px-1.5 py-px tabular-nums text-rose-600">
                  {errorCount} 失败
                </span>
              ) : running ? (
                <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-px tabular-nums text-amber-700">
                  {errorCount} 次异常
                </span>
              ) : recoveredErrorCount > 0 ? (
                <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-px tabular-nums text-amber-700">
                  {recoveredErrorCount} 次异常已恢复
                </span>
              ) : null
            ) : null}
          </span>
          {running ? (
            <span className="ml-1 inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-500/10 px-2 py-px text-[11px] font-medium text-amber-700">
              <i className="exec-live-dot" aria-hidden="true" />
              进行中
            </span>
          ) : null}
          <ChevronDownIcon
            size={13}
            className={
              "ml-auto shrink-0 text-zinc-400 transition-transform duration-200 " +
              (open ? "rotate-180" : "")
            }
          />
        </button>
        {active && running && onStop ? (
          <button
            type="button"
            onClick={onStop}
            className="shrink-0 rounded-full border border-black/[0.08] bg-white/70 px-2.5 py-1 text-[11.5px] text-zinc-500 transition-colors hover:border-rose-300/70 hover:bg-rose-50 hover:text-rose-600"
          >
            停止
          </button>
        ) : null}
      </div>
      <div className={"exec-trace-body " + (open ? "is-open" : "")}>
        <div className="min-h-0 overflow-hidden">
          <div
            ref={bodyRef}
            onWheel={() => {
              autoFollowRef.current = false;
            }}
            onPointerDown={() => {
              autoFollowRef.current = false;
            }}
            onTouchStart={() => {
              autoFollowRef.current = false;
            }}
            onScroll={(event) => {
              if (autoFollowRef.current) return;
              const node = event.currentTarget;
              const next = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
              setFollowing((value) => (value === next ? value : next));
            }}
            className="thin-scroll exec-trace space-y-1.5 overflow-y-auto border-t border-black/[0.055] px-3 py-2.5"
          >
            {groups.legacy ? (
              <LegacyExecutionSteps
                tools={groups.groups[0]?.tools ?? []}
                indexOf={toolIndex}
              />
            ) : (
              <>
                {roundKeys.length > 1 ? (
                  <div className="exec-rounds-toolbar">
                    <span>{groups.groups.length} 个轮次分组</span>
                    <button
                      type="button"
                      onClick={() => {
                        setFollowing(false);
                        setExpandedRounds(allExpanded ? new Set() : new Set(roundKeys));
                      }}
                    >
                      {allExpanded ? "全部折叠" : "展开全部"}
                    </button>
                  </div>
                ) : null}
                {groups.groups.map((group, index) => {
                  const key = group.round === null ? "legacy" : String(group.round);
                  return (
                    <ExecutionRoundSection
                      key={key + ":" + index}
                      group={group}
                      expanded={expandedRounds.has(key)}
                      onToggle={() => {
                        setFollowing(false);
                        setExpandedRounds((current) => {
                          const next = new Set(current);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        });
                      }}
                      indexOf={toolIndex}
                      running={running}
                      currentRound={currentRound}
                    />
                  );
                })}
                {!running &&
                groups.rounds !== undefined &&
                groups.lastToolRound > 0 &&
                groups.rounds > groups.lastToolRound ? (
                  <div className="exec-round exec-round-final">
                    <CheckIcon size={11} />
                    <span className="exec-round-title">第 {groups.rounds} 轮</span>
                    <span className="exec-round-count">最终回复</span>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
      {running && open && !following ? (
        <button
          type="button"
          onClick={() => {
            autoFollowRef.current = true;
            setFollowing(true);
          }}
          className="exec-jump-latest absolute bottom-2.5 right-4 inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-white/95 px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 shadow-[0_4px_14px_-6px_rgba(0,0,0,0.25)] backdrop-blur transition-colors hover:border-black/[0.16] hover:text-zinc-900"
        >
          <ChevronDownIcon size={12} />
          跟随最新
        </button>
      ) : null}
    </section>
  );
}

/** 会话流里的上下文压缩提示：可折叠，展示最近一次压缩或失败原因 */
export function CompactionNotice({ usage }: { usage: ContextUsageView | undefined }) {
  const [open, setOpen] = useState(false);
  const last = usage?.lastCompaction;
  const error = usage?.lastCompactionError;
  if (!last && !error) return null;
  const reasonLabel: Record<string, string> = {
    hard_ceiling: "达到压缩硬线",
    soft_ceiling: "达到软压缩线",
    many_turns: "多轮对话整理",
    tool_burst: "工具调用爆发",
    many_messages: "消息条数较多",
    manual: "手动 /compact",
    context_overflow: "模型上下文溢出",
  };
  return (
    <div className="mx-auto flex w-full max-w-[1040px] justify-center px-2 xl:max-w-[1200px] 2xl:max-w-[1400px]">
      <div
        className={
          "flex max-w-full flex-col rounded-xl border px-3 py-1.5 text-[11.5px] " +
          (error
            ? "border-amber-500/25 bg-amber-500/[0.06] text-amber-800"
            : "border-emerald-500/20 bg-emerald-500/[0.04] text-emerald-800")
        }
      >
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex items-center gap-1.5 text-left"
        >
          <span className="font-medium">{error ? "自动压缩未完成" : "上下文已压缩"}</span>
          {last ? (
            <span className="tabular-nums opacity-80">
              {Math.round(last.before / 1000)}k → {Math.round(last.after / 1000)}k 字符
            </span>
          ) : null}
          <span className="opacity-60">{open ? "收起" : "详情"}</span>
        </button>
        {open ? (
          <div className="mt-1 space-y-0.5 opacity-85">
            {last ? (
              <>
                <div>时间：{new Date(last.at).toLocaleString()}</div>
                <div>
                  原因：{reasonLabel[last.reason] ?? last.reason} · 摘要 {formatCharsClient(last.summaryChars)}
                </div>
              </>
            ) : null}
            {error ? (
              <div>
                最近失败：{new Date(error.at).toLocaleString()} · {error.message}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function formatCharsClient(value: number): string {
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

function TurnBlockView({
  turn,
  botId,
  botName,
  botAvatar,
  forwardedName,
  forwardedAvatar,
  forwardedFromName,
  forwardedFromAvatar,
  active = false,
  onStop,
  onOpenDelegation,
  onOpenMatter,
  onEdit,
  onRegenerate,
  onSpeak,
  onOpenArtifact,
  onOpenAllArtifacts,
  allArtifactCount,
}: {
  turn: TurnView;
  botId: string;
  botName?: string;
  botAvatar?: BotAvatarStyle;
  forwardedName?: string;
  forwardedAvatar?: BotAvatarStyle;
  forwardedFromName?: string;
  forwardedFromAvatar?: BotAvatarStyle;
  active?: boolean;
  onStop?: () => void;
  onOpenDelegation?: (botId: string) => void;
  onOpenMatter?: (matterId: string) => void;
  /** 编辑用户消息后从这一轮重跑 */
  onEdit?: (turn: TurnView, input: string) => void;
  /** 用原来的输入重新生成 */
  onRegenerate?: (turn: TurnView) => void;
  /** 朗读助手回复 */
  onSpeak?: (text: string) => void;
  /** 在产物浮窗中预览某个文件 */
  onOpenArtifact?: (file: ArtifactRef) => void;
  /** 打开当前会话的全部产物 */
  onOpenAllArtifacts?: () => void;
  allArtifactCount?: number;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const userText = turnUserText(turn);
  const [editDraft, setEditDraft] = useState(userText);
  useEffect(() => {
    setEditDraft(userText);
    setEditing(false);
  }, [turn.id, userText]);
  const assistant = turn.assistant;
  const rawReply = assistant?.content ?? "";
  // 只有正文变化时才重新清洗；流式帧里历史轮次直接复用上次结果
  const replyText = useMemo(() => (rawReply ? cleanAssistantMarkdown(rawReply) : ""), [rawReply]);
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  const streaming = active || turn.status === "running";
  const duration = turnDurationText(turn);
  const showTurnUsage = useShowTurnUsage();
  const metaText = turnMetaText(turn, showTurnUsage);
  const runningTool = streaming
    ? [...turn.tools].reverse().find((tool) => tool.state === "running")
    : undefined;
  const liveThinking = useMemo(() => {
    if (!streaming) return "";
    return thinkingSnippet(assistant?.thinking ?? "");
  }, [assistant?.thinking, streaming]);
  const delegationSplit = useMemo(() => splitDelegationDetail(replyText), [replyText]);
  const delegatedTask = useMemo(() => parseDelegationTask(turn.user.content), [turn.user.content]);
  const forwardedBrief = useMemo(
    () => (turn.forwardedBy ? delegationBriefOf(turn) : null),
    [turn],
  );
  const name = botName ?? "hl";
  const replyName = turn.forwardedTo ? (forwardedName ?? turn.forwardedTo) : name;
  // 自动通知与定时任务用独立紧凑卡片：不展示整段任务提示词、空用户气泡与「执行详情」。
  // clientTurnId 前缀兼容旧数据（当时还没有 kind 字段）。
  const isAutomated =
    turn.kind === "notice" ||
    turn.kind === "scheduled" ||
    turn.clientTurnId?.startsWith("notice-") ||
    turn.clientTurnId?.startsWith("sched-") ||
    turn.clientTurnId?.startsWith("wf-");
  if (isAutomated) {
    const scheduled =
      turn.kind === "scheduled" ||
      turn.clientTurnId?.startsWith("sched-") ||
      turn.clientTurnId?.startsWith("wf-");
    return (
      <article id={"turn-" + turn.id} className="fade-in flex justify-start">
        <div className="max-w-[85%] rounded-2xl border border-sky-500/20 bg-sky-500/[0.04] px-4 py-3">
          <div className="mb-1.5 flex items-center gap-2 text-[12px] text-zinc-500">
            <span className="rounded-full bg-sky-500/10 px-1.5 py-0.5 font-medium text-sky-700">
              {scheduled ? "定时任务" : "自动通知"}
            </span>
            {scheduled && turn.taskName ? (
              <span className="font-medium text-zinc-700">{turn.taskName}</span>
            ) : null}
            <span>{formatClock(turn.startedAt)}</span>
            {duration ? <span>· 耗时 {duration}</span> : null}
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-600" : "text-zinc-500"}>
                {failed ? errorLabel(turn.errorCode ?? turn.status) : turn.status}
              </span>
            ) : null}
            {replyText ? <CopyButton text={replyText} /> : null}
          </div>
          {replyText ? (
            <MarkdownBody
              text={replyText}
              botId={turn.botId}
              className="markdown text-[15px] leading-7 text-zinc-900"
            />
          ) : (
            <div className="text-[13px] text-zinc-400">
              {streaming ? "执行中…" : "（无回复）"}
            </div>
          )}
        </div>
      </article>
    );
  }
  return (
    <article id={"turn-" + turn.id} className="fade-in group flex flex-col gap-5">
      {turn.matterId ? (
        <button
          type="button"
          onClick={() => onOpenMatter?.(turn.matterId!)}
          className="inline-flex w-fit max-w-full items-center gap-1.5 rounded-full border border-[var(--hairline)] bg-[var(--surface-2)]/70 px-2.5 py-1 text-[11.5px] text-[var(--text-2)] transition hover:border-[var(--accent)] hover:text-[var(--text-1)]"
          title="打开事项与待跟进"
        >
          <span className="rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-px text-[10.5px] font-medium text-[var(--accent)]">
            {turn.matterKind === "answer" ? "你的回答" : turn.matterKind === "wake" ? "继续跟进" : turn.matterKind === "synthesis" ? "进展汇总" : "事项"}
          </span>
          <span className="truncate">{turn.matterTitle ?? "待跟进事项"}</span>
        </button>
      ) : null}
      {turn.forwardedBy ? (
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <BotAvatar
              name={forwardedFromName ?? turn.forwardedBy}
              seed={turn.forwardedBy}
              avatar={forwardedFromAvatar}
              size={28}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex items-center gap-1.5 text-[12px] text-zinc-500">
              <span className="font-medium text-zinc-800">
                {forwardedFromName ?? turn.forwardedBy}
              </span>
              <span>· 发起委托</span>
              <span>·</span>
              <span>{formatClock(turn.startedAt)}</span>
            </div>
            {forwardedBrief ? (
              <DelegatedBriefCard
                task={forwardedBrief.task}
                context={forwardedBrief.context}
                background={forwardedBrief.background}
              />
            ) : (
              <div className="flex max-w-[85%] items-end gap-1">
                <div className="user-bubble min-w-0 whitespace-pre-wrap px-4 py-2.5 text-[15px] leading-7">
                  {stripDelegationMention(turn.user.content, [name, botId])}
                </div>
                <CopyButton
                  text={stripDelegationMention(turn.user.content, [name, botId])}
                  label="复制消息"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
                />
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col items-end gap-1.5">
            {userText ? (
              turn.forwardedTo && delegatedTask ? (
                <DelegatedTaskCard target={delegatedTask.target} task={delegatedTask.task} />
              ) : (
                <div className="flex max-w-[85%] items-end gap-1">
                  <CopyButton
                    text={userText}
                    label="复制消息"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
                  />
                  <div className="user-bubble min-w-0 px-4 py-2.5 text-[16px] leading-7">
                    {userText}
                  </div>
                </div>
              )
            ) : null}
            {editing && onEdit ? (
              <div className="w-full max-w-[85%] rounded-2xl border border-black/[0.12] bg-white p-2.5 shadow-sm">
                <textarea
                  value={editDraft}
                  onChange={(event) => setEditDraft(event.target.value)}
                  rows={3}
                  aria-label="编辑这条消息"
                  className="w-full resize-none bg-transparent text-[14px] leading-6 text-zinc-900 outline-none"
                />
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing(false)}
                    className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.09]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={!editDraft.trim()}
                    onClick={() => {
                      onEdit(turn, editDraft.trim());
                      setEditing(false);
                    }}
                    className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40"
                  >
                    重新发送
                  </button>
                </div>
              </div>
            ) : null}
            {turn.user.attachments && turn.user.attachments.length > 0 ? (
              <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
                {turn.user.attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.id}
                    botId={turn.botId}
                    attachment={attachment}
                    expanded
                  />
                ))}
              </div>
            ) : null}
            {turn.forwardedTo ? (
              <span className="rounded-full border border-black/[0.14] bg-black/[0.07] px-2 py-0.5 text-[12px] text-zinc-800">
                转发给 {forwardedName ?? turn.forwardedTo}
              </span>
            ) : null}
          </div>
          {(turn.userMessages ?? []).map((message) => (
            <div key={message.id} className="flex flex-col items-end gap-1">
              <span className="text-[11.5px] text-zinc-500">
                插话 · {formatClock(message.createdAt)}
              </span>
              <div className="flex max-w-[85%] items-end gap-1">
                <CopyButton
                  text={message.content}
                  label="复制消息"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
                />
                <div className="user-bubble min-w-0 whitespace-pre-wrap px-4 py-2.5 text-[16px] leading-7 ring-1 ring-black/[0.05]">
                  {message.content}
                </div>
              </div>
            </div>
          ))}
        </>
      )}

      {turn.forwardedTo ? (
        <div className="rounded-2xl border border-black/[0.08] bg-black/[0.025] px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <BotAvatar
              name={replyName}
              seed={turn.forwardedTo}
              avatar={forwardedAvatar}
              size={24}
              working={streaming}
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] text-zinc-500">
                委托给 <span className="font-medium text-zinc-900">{replyName}</span>
              </div>
            </div>
            <span
              className={
                "shrink-0 rounded-full px-2 py-0.5 text-[12px] " +
                (failed
                  ? "bg-rose-500/10 text-rose-600"
                  : streaming
                    ? "bg-[var(--accent)]/10 text-[var(--accent)]"
                    : "bg-black/[0.05] text-zinc-600")
              }
            >
              {failed ? errorLabel(turn.errorCode ?? "失败") : streaming ? "处理中" : "已完成"}
            </span>
          </div>
          {delegationSplit.body.trim() ? (
            <MarkdownBody
              text={delegationSplit.body}
              botId={turn.forwardedTo ?? turn.botId}
              className="markdown markdown-chat mt-2.5 text-zinc-800 [overflow-wrap:anywhere]"
              streaming={streaming}
            />
          ) : streaming ? (
            <p className="mt-2.5 text-[14px] leading-6 text-zinc-500">
              正在处理…
            </p>
          ) : !delegationSplit.detail ? (
            <p className="mt-2.5 text-[14px] leading-6 text-zinc-500">
              （暂无结论）
            </p>
          ) : null}
          {delegationSplit.detail ? <DelegationDetailBar detail={delegationSplit.detail} /> : null}
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="truncate text-[11.5px] text-zinc-400">
              {formatClock(turn.startedAt)}
              {duration ? ` · 用时 ${duration}` : ""}
            </span>
            <button
              type="button"
              onClick={() => onOpenDelegation?.(turn.forwardedTo as string)}
              title={"打开与 " + replyName + " 的完整对话"}
              aria-label="打开完整对话"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-black/[0.08] bg-white text-zinc-400 transition hover:border-black/20 hover:text-zinc-800"
            >
              <MessageSquareIcon size={11} />
            </button>
          </div>
        </div>
      ) : (
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar
                    name={replyName}
                    seed={turn.botId}
                    avatar={botAvatar}
                    size={28}
                    working={streaming}
                  />
                </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-4 items-center gap-1.5 text-[13px] text-zinc-500">
            <span className="font-medium text-zinc-800">{replyName}</span>
            <span className="text-zinc-700">·</span>
            <span>{formatClock(turn.startedAt)}</span>
            {turn.channel === "voice" ? (
              <span
                className="rounded-full bg-indigo-500/10 px-1.5 py-0.5 text-[11.5px] text-indigo-600"
                title="来自语音通话"
              >
                语音通话
              </span>
            ) : null}
            {turn.queued ? (
              <span className="rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[12px] text-zinc-600">
                排队中
              </span>
            ) : null}
            {replyText ? (
              <CopyButton text={replyText} />
            ) : null}
            {replyText && onSpeak ? (
              <button
                type="button"
                onClick={() => onSpeak(replyText)}
                className="flex h-6 items-center rounded px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                朗读
              </button>
            ) : null}
            {/* thinking 已从快照剥离，不能再用它判断入口是否显示 */}
            {!turn.queued ? (
              <button
                type="button"
                onClick={() => setDetailsOpen(true)}
                className="flex h-6 items-center rounded px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                执行详情
              </button>
            ) : null}
          </div>

          {turn.plan && turn.plan.steps.length > 0 ? <PlanBlock plan={turn.plan} /> : null}

          {/* 执行过程放在正文之前：步骤自上而下推进，正文只在下方追加，
              完成后不会再有内容突然插到轨迹上面把整块顶下去 */}
          {turn.tools.length > 0 && !turn.queued ? (
            <ExecutionTrace turn={turn} active={active} onStop={onStop} />
          ) : null}

          {replyText ? (
            <MarkdownBody
              text={replyText}
              botId={turn.botId}
              className="markdown markdown-chat answer-in text-zinc-900"
              highlight
              streaming={streaming}
            />
          ) : streaming ? (
            // 工具调用/结果切换时保持这一行常驻，避免「正在思考」反复出现/消失导致界面抖动；
            // 模型思考时露出 1–2 句完整思考摘要；执行长命令时保留最近思考并显示当前动作。
            <div className="flex flex-col gap-1.5 py-1">
              {turn.queued ? (
                <div className="flex min-h-[24px] items-center gap-2 text-[13px] text-zinc-500">
                  <span className="typing-dots">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="pulse-soft">排队中，等待前面的任务结束…</span>
                </div>
              ) : runningTool ? (
                <>
                  <div className="exec-running-row">
                    <i className="exec-live-dot" aria-hidden="true" />
                    <span className="exec-running-text">
                      正在{toolLabel(runningTool.name)}…
                    </span>
                  </div>
                  {liveThinking ? (
                    <div className="thinking-live-preview">
                      <span className="thinking-live-label">最近思考</span>
                      <span className="thinking-live-text">{liveThinking}</span>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <div className="flex min-h-[24px] items-center gap-2 text-[13px] text-zinc-500">
                    <span className="typing-dots">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="pulse-soft">正在思考…</span>
                  </div>
                  {liveThinking ? (
                    <div className="thinking-live-preview">
                      <span className="thinking-live-label">实时思考</span>
                      <span className="thinking-live-text">{liveThinking}</span>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {metaText ? (
            <div className="mt-2 text-[11.5px] leading-5 text-zinc-400" aria-label="本轮耗时、用量与步数">
              {metaText}
            </div>
          ) : null}

          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-zinc-500">
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-600" : "text-zinc-500"}>
                {failed ? errorLabel(turn.errorCode ?? turn.status) : turn.status}
              </span>
            ) : null}
            {onRegenerate ? (
              <button
                type="button"
                onClick={() => onRegenerate(turn)}
                className="rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                重新生成
              </button>
            ) : null}
            {onEdit ? (
              <button
                type="button"
                onClick={() => setEditing((current) => !current)}
                className="rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                编辑并重发
              </button>
            ) : null}
            {active && onStop && !(streaming && turn.tools.length > 0 && !turn.queued) ? (
              <button
                type="button"
                onClick={onStop}
                className="ml-auto rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:border-black/20 hover:text-zinc-800"
              >
                停止本轮
              </button>
            ) : null}
          </div>
        </div>
      </div>
      )}
      {turn.files && turn.files.length > 0 ? (
        <div className="space-y-2 pl-10">
          {turn.files.map((file) => (
            <ArtifactCard
              key={file.path}
              file={{
                ...file,
                botId: botIdFromArtifactUrl(file, turn.botId),
                turnId: turn.id,
                startedAt: turn.startedAt,
              }}
              onPreview={(target) => onOpenArtifact?.(target)}
            />
          ))}
          {onOpenAllArtifacts ? (
            <button
              type="button"
              onClick={onOpenAllArtifacts}
              className="text-[12px] text-zinc-500 transition hover:text-zinc-900 hover:underline"
            >
              查看所有产物（{allArtifactCount ?? turn.files.length}）
            </button>
          ) : null}
        </div>
      ) : null}
      {turn.changes && turn.changes.files.length > 0 ? (
        <details className="ml-10 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2">
          <summary className="cursor-pointer list-none text-[12px] text-zinc-600">
            本轮改动 {turn.changes.files.length} 个文件
            <span className="ml-2 tabular-nums text-[11.5px] text-zinc-400">
              +{turn.changes.added} / -{turn.changes.removed}
            </span>
          </summary>
          <ul className="mt-2 space-y-1">
            {turn.changes.files.map((file) => (
              <li key={file.path} className="flex items-baseline gap-2 text-[11.5px] text-zinc-600">
                <span
                  className={
                    "shrink-0 rounded px-1 text-[10.5px] " +
                    (file.status === "added"
                      ? "bg-emerald-500/10 text-emerald-700"
                      : file.status === "deleted"
                        ? "bg-rose-500/10 text-rose-700"
                        : "bg-amber-500/10 text-amber-700")
                  }
                >
                  {file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "修改"}
                </span>
                <span className="min-w-0 break-all font-mono">{file.path}</span>
                {file.added || file.removed ? (
                  <span className="ml-auto shrink-0 tabular-nums text-[10.5px] text-zinc-400">
                    +{file.added} / -{file.removed}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {turn.changes.truncated ? (
            <p className="mt-2 text-[11px] text-zinc-400">改动过多，仅显示前 60 个文件。</p>
          ) : null}
        </details>
      ) : null}
      {detailsOpen ? (
        <Suspense fallback={null}>
          <TurnDetailsDialog turn={turn} onClose={() => setDetailsOpen(false)} />
        </Suspense>
      ) : null}
    </article>
  );
}

export const TurnBlock = memo(TurnBlockView, turnBlockPropsEqual);

function sameAvatar(
  prev: BotAvatarStyle | undefined,
  next: BotAvatarStyle | undefined,
): boolean {
  return (
    prev === next ||
    (prev?.shape === next?.shape && prev?.color === next?.color)
  );
}

/**
 * 同一轮的数据没变就跳过重渲染。流式输出时每帧只有正在追加的 Turn 对象会变化，
 * 历史轮次不再跟着做一次整树 diff。
 * onEdit / onRegenerate 由 App 提供稳定引用；其余点击类回调只比较「是否存在」，
 * 调用时由最新一次真实渲染绑定的处理函数执行。
 */
function turnBlockPropsEqual(
  prev: ComponentPropsWithoutRef<typeof TurnBlockView>,
  next: ComponentPropsWithoutRef<typeof TurnBlockView>,
): boolean {
  return (
    prev.turn === next.turn &&
    prev.active === next.active &&
    prev.botId === next.botId &&
    prev.botName === next.botName &&
    sameAvatar(prev.botAvatar, next.botAvatar) &&
    prev.forwardedName === next.forwardedName &&
    sameAvatar(prev.forwardedAvatar, next.forwardedAvatar) &&
    prev.forwardedFromName === next.forwardedFromName &&
    sameAvatar(prev.forwardedFromAvatar, next.forwardedFromAvatar) &&
    prev.allArtifactCount === next.allArtifactCount &&
    prev.onEdit === next.onEdit &&
    prev.onRegenerate === next.onRegenerate &&
    Boolean(prev.onStop) === Boolean(next.onStop) &&
    Boolean(prev.onSpeak) === Boolean(next.onSpeak) &&
    Boolean(prev.onOpenArtifact) === Boolean(next.onOpenArtifact) &&
    Boolean(prev.onOpenAllArtifacts) === Boolean(next.onOpenAllArtifacts) &&
    Boolean(prev.onOpenDelegation) === Boolean(next.onOpenDelegation) &&
    Boolean(prev.onOpenMatter) === Boolean(next.onOpenMatter)
  );
}

export function turnDurationText(turn: TurnView): string | null {
  if (!turn.endedAt || turn.endedAt < turn.startedAt) return null;
  const ms = turn.endedAt - turn.startedAt;
  if (ms < 1000) return "约 1 秒";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

/** 单轮用量脚注：费用由服务端按当前模型单价算好，前端只负责展示。 */
function turnUsageText(turn: TurnView): string | null {
  const usage = turn.usage;
  if (!usage || turn.status === "running") return null;
  const digits = (value: number): string => Math.round(value).toLocaleString("zh-CN");
  const parts = [`输入 ${digits(usage.inputTokens)}`, `输出 ${digits(usage.outputTokens)}`];
  if (usage.cacheReadTokens !== undefined || usage.promptCacheMissTokens !== undefined) {
    const input = Math.max(0, usage.inputTokens);
    const hit = usage.cacheReadTokens !== undefined
      ? Math.min(Math.max(0, usage.cacheReadTokens), input)
      : Math.max(0, input - Math.max(0, usage.promptCacheMissTokens ?? 0));
    const miss = Math.max(0, input - hit);
    const rate = input > 0 ? Math.round((hit / input) * 100) : 0;
    parts.push(`缓存命中率 ${rate}%（命中 ${digits(hit)} / 未命中 ${digits(miss)}）`);
  }
  // undefined 表示旧记录没有单价信息；null 才是明确未配置单价。
  parts.push(
    turn.cost === undefined
      ? "费用 —"
      : turn.cost === null
        ? "费用 未配置单价"
        : `费用约 ${turn.cost.toFixed(4)}`,
  );
  return parts.join(" · ");
}

function turnExecutionText(turn: TurnView): string | null {
  return executionSummaryText(turn) ?? null;
}

/**
 * 回复底部脚注：本轮耗时放最前，用户一眼能看到这次任务花了多久；
 * 用量与费用可在外观设置里关闭，执行轮次/步数摘要始终保留在最后。
 */
function turnMetaText(turn: TurnView, showTurnUsage: boolean): string | null {
  const duration = turnDurationText(turn);
  const usage = showTurnUsage ? turnUsageText(turn) : null;
  const execution = turnExecutionText(turn);
  const details: string[] = [];
  if (usage) details.push(usage);
  if (execution) details.push(execution);
  if (duration && details.length > 0) {
    return `本轮耗时 ${duration} · ${details.join(" · ")}`;
  }
  if (duration) return `本轮耗时 ${duration}`;
  return details.length > 0 ? details.join(" · ") : null;
}

/** 弹窗通用行为：锁定页面滚动、Esc 关闭、打开时聚焦、关闭后恢复焦点 */
/** 侧栏未读数。委派结果落到收件箱时靠它被看见，不另开收件箱页面。 */
export function UnreadBadge({ count, className = "" }: { count: number; className?: string }) {
  if (count <= 0) return null;
  const label = count + " 条未读";
  return (
    <span
      className={
        "inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[11.5px] font-semibold leading-4 text-white " +
        className
      }
      title={label}
      aria-label={label}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export const OtherBotRow = memo(function OtherBotRow({
  item,
  active,
  phase,
  presence,
  rail = false,
  onSwitchBot,
  onOpenBotSettings,
  onPrefetchBot,
}: {
  item: BotSummary;
  active: boolean;
  phase: BotAvatarPhase;
  presence: BotPresence;
  rail?: boolean;
  onSwitchBot: (botId: string) => void;
  onOpenBotSettings: (botId: string) => void;
  onPrefetchBot: (botId: string) => void;
}) {
  const prefetchTimerRef = useRef<number | null>(null);
  const cancelPrefetch = (): void => {
    if (prefetchTimerRef.current === null) return;
    window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = null;
  };
  useEffect(() => cancelPrefetch, []);
  // 悬停稍等片刻再预取，鼠标扫过侧栏时不会连续打出一串请求
  const prefetchSoon = (): void => {
    if (prefetchTimerRef.current !== null) return;
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null;
      onPrefetchBot(item.id);
    }, 90);
  };
  const prefetchNow = (): void => {
    cancelPrefetch();
    onPrefetchBot(item.id);
  };
  const prefetchHandlers = {
    onPointerEnter: prefetchSoon,
    onPointerDown: prefetchNow,
    onFocus: prefetchSoon,
    onBlur: cancelPrefetch,
  };
  // 侧栏只在当前 Bot 或正在执行/等待确认时播放动画，其余保持静态帧
  const avatarAnimated = shouldAnimateSidebarAvatar(active, phase);
  if (rail) {
    return (
      <button
        type="button"
        title={item.name + " · " + presenceLabel(presence)}
        onClick={() => onSwitchBot(item.id)}
        {...prefetchHandlers}
        onContextMenu={(event) => {
          event.preventDefault();
          onOpenBotSettings(item.id);
        }}
        className="group relative mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full"
      >
        <span
          className={
            "flex h-9 w-9 items-center justify-center rounded-full " +
            (active ? "source-rail-active" : "")
          }
        >
          <BotAvatar
            name={item.name}
            seed={item.id}
            avatar={item.avatar}
            colorOverride={item.ui?.color}
            phase={phase}
            size={36}
            animated={avatarAnimated}
          />
        </span>
        <span
          title={presenceLabel(presence)}
          className={
            "presence-ring absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full " +
            presenceDotClass(presence)
          }
        />
        {item.needsYou ? (
          <span className="absolute -right-1 -top-1 min-w-[16px] rounded-full bg-amber-500 px-1 text-center text-[9.5px] font-semibold leading-4 text-white">
            {item.needsYou > 99 ? "99+" : item.needsYou}
          </span>
        ) : (
          <UnreadBadge count={item.unread} className="absolute -right-1 -top-1" />
        )}
      </button>
    );
  }

  return (
    <div
      {...prefetchHandlers}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenBotSettings(item.id);
      }}
      className={
        "source-row group relative mb-0.5 px-2.5 py-2 transition " +
        (active ? "source-row-active" : "")
      }
    >
      {/* 覆盖整行的选择按钮，避免 role=button 里再嵌真实按钮 */}
      <button
        type="button"
        onClick={() => onSwitchBot(item.id)}
        aria-current={active ? "true" : undefined}
        aria-label={"打开 " + item.name}
        className="absolute inset-0 rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />
      <div className="pointer-events-none relative flex items-center gap-2.5">
        <div className="relative shrink-0">
          <div className="flex h-8 w-8 items-center justify-center rounded-full">
            <BotAvatar
              name={item.name}
              seed={item.id}
              avatar={item.avatar}
              colorOverride={item.ui?.color}
              phase={phase}
              size={32}
              animated={avatarAnimated}
            />
          </div>
        </div>
        <div className="min-w-0 flex-1 pr-[40px] md:pr-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-medium">{item.name}</span>
            {item.deployment?.ownerNodeId || item.deployment?.connectionId ? (
              <span
                className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10px] text-[var(--text-3)]"
                title={item.deployment.ownerNodeId ? "部署在远端节点" : "部署在远端主机"}
              >
                远端
              </span>
            ) : null}
            {item.needsYou ? (
              <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700">
                {item.needsYou} 件等你决定
              </span>
            ) : (
              <UnreadBadge count={item.unread} />
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[13px] text-zinc-500">
            <span className="min-w-0 flex-1 truncate">
              {item.needsYou
                ? `有 ${item.needsYou} 件事需要你决定`
                : item.currentMatter?.title
                  ? `${item.currentMatter.status === "waiting" ? "在等结果" : "在跟进"}：${item.currentMatter.title}`
                  : item.currentActivity?.title
                    ? item.currentActivity.title
                    : statusLabel(phase)}
            </span>
            {item.queuedTasks ? (
              <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 text-[10px] text-amber-700">
                排队 {item.queuedTasks}
              </span>
            ) : null}
            <span
              title={presenceLabel(presence)}
              className="ml-auto flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500 transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0"
            >
              <span className={"h-1.5 w-1.5 rounded-full " + presenceDotClass(presence)} />
              {presenceLabel(presence)}
            </span>
          </div>
        </div>
        <div className="pointer-events-auto absolute right-0 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 transition-opacity md:pointer-events-none md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpenBotSettings(item.id);
            }}
            className="source-action flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-7 md:w-7"
            aria-label={"配置 " + item.name}
            title="Bot 配置（右键）"
          >
            <SettingsIcon size={12} />
          </button>
        </div>
      </div>
    </div>
  );
});

export function CopyButton({
  text,
  label = "复制回复",
  className = "ml-1 flex h-7 w-7 items-center justify-center rounded text-zinc-500 opacity-60 transition hover:bg-black/[0.045] hover:text-zinc-700 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      onClick={() => {
        const clipboard = navigator.clipboard;
        if (!clipboard) return;
        void clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => {
              timerRef.current = null;
              setCopied(false);
            }, 1500);
          })
          .catch(() => undefined);
      }}
      className={className}
      aria-label={label}
      title={label}
    >
      {copied ? <CheckIcon size={11} className="text-emerald-400" /> : <CopyIcon size={11} />}
    </button>
  );
}

export function EmptyState({
  bot,
  workspaceName,
  onPrompt,
  onOpenHistory,
  children,
}: {
  bot: BotSummary;
  workspaceName?: string;
  onPrompt: (text: string) => void;
  onOpenHistory?: () => void;
  children: React.ReactNode;
}) {
  const capabilityPrompts = (bot.capability?.examples ?? []).map((entry) => entry.trim()).filter(Boolean);
  const prompts = (capabilityPrompts.length > 0
    ? capabilityPrompts
    : ["帮我规划今天要做的事", "帮我记一件要跟进的事", "整理一下最近的进展"]
  ).slice(0, 3);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-8 pt-4 text-center sm:pb-12 sm:pt-6">
      <div className="flex flex-col items-center">
        <svg
          viewBox="0 0 120 92"
          aria-hidden="true"
          className="h-[92px] w-[120px] text-zinc-700"
          fill="none"
        >
          <path
            d="M31 70c-12 0-21-9-21-20 0-10 8-18 18-19 4-13 16-21 30-21 15 0 27 10 30 23 10 0 18 8 18 18 0 11-9 19-20 19H31z"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinejoin="round"
          />
          <circle cx="48" cy="47" r="2.8" fill="currentColor" />
          <circle cx="70" cy="47" r="2.8" fill="currentColor" />
          <path
            d="M46 70c-1 5-4 7-8 6M70 70c1 5 4 7 8 6"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M93 24l6-4M96 33l7-2M94 16l3-6"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </svg>
        <h2 className="mt-7 max-w-[min(100%,46rem)] text-balance px-1 text-[26px] font-medium leading-tight tracking-[-0.02em] text-zinc-900 sm:text-[34px]">
          今天想在{" "}
          <span className="border-b border-dotted border-zinc-500 pb-0.5 [overflow-wrap:anywhere]">
            {workspaceName ?? bot.name}
          </span>{" "}
          里做点什么？
        </h2>
        {onOpenHistory ? (
          <button
            type="button"
            onClick={onOpenHistory}
            className="mt-3 text-[12px] text-[var(--link)] underline-offset-2 hover:underline"
          >
            查看完整历史对话 →
          </button>
        ) : null}
      </div>

      <div className="mt-9 w-full max-w-3xl text-left">{children}</div>

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {prompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onPrompt(prompt)}
            className="rounded-full border border-black/[0.09] bg-black/[0.03] px-3.5 py-1.5 text-[13px] text-zinc-600 transition hover:border-black/[0.16] hover:bg-black/[0.05] hover:text-zinc-800"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}

export function BootScreen() {
  return (
    <div className="app-shell flex h-[100dvh] items-center justify-center text-zinc-600">
      <div className="flex flex-col items-center gap-4">
        <div className="animate-pulse">
          <BrandMark size={48} />
        </div>
        <p className="text-[12px] text-zinc-500">正在连接 hl host…</p>
      </div>
    </div>
  );
}


export function AttachmentChip({
  botId,
  attachment,
  pending = false,
  expanded = false,
  onRemove,
}: {
  botId: string;
  attachment: PendingAttachment;
  pending?: boolean;
  /** 消息里的图片直接大图展示；输入框草稿仍用紧凑样式 */
  expanded?: boolean;
  onRemove?: () => void;
}) {
  const isImage = attachment.mime.startsWith("image/");
  const isVideo = attachment.mime.startsWith("video/");
  const url =
    attachment.previewUrl ??
    (attachment.path ? api.attachmentUrl(botId, attachment.path) : undefined);
  if (expanded && isVideo && url) {
    return (
      <div className="w-fit max-w-full space-y-1 rounded-xl border border-black/[0.07] bg-white p-1.5 shadow-sm">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          className="block max-h-[360px] max-w-full rounded-lg bg-black"
        />
        <div className="truncate px-1 pb-0.5 text-[12px] text-zinc-600" title={attachment.name}>
          {attachment.name}
        </div>
      </div>
    );
  }
  if (expanded && isImage && url) {
    return (
      <div className="w-fit max-w-full space-y-1 rounded-xl border border-black/[0.07] bg-white p-1.5 shadow-sm">
        <img
          src={url}
          alt={attachment.name}
          className="max-h-[420px] max-w-full rounded-lg object-contain"
        />
        <div className="truncate px-1 pb-0.5 text-[12px] text-zinc-600" title={attachment.name}>
          {attachment.name}
        </div>
      </div>
    );
  }
  return (
    <div className="flex max-w-[220px] items-center gap-2 rounded-xl border border-black/[0.08] bg-white p-1 pr-1.5 shadow-sm">
      {isImage && url ? (
        <img
          src={url}
          alt={attachment.name}
          className="h-9 w-9 shrink-0 rounded-lg object-cover"
        />
      ) : (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-500">
          {isVideo ? <PlayIcon size={16} /> : <FileIcon size={16} />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-[12px] leading-4 text-zinc-700"
          title={attachment.name}
        >
          {attachment.name}
        </span>
        <span className="block text-[11.5px] leading-4 text-zinc-400">
          {pending || attachment.uploading ? "上传中…" : formatBytes(attachment.size)}
        </span>
      </span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
          aria-label={"移除 " + attachment.name}
        >
          <XIcon size={10} />
        </button>
      ) : null}
    </div>
  );
}


/** 切换 Bot 且尚无缓存时的对话骨架：避免先闪空状态欢迎页再整页替换 */
export function ConversationSkeleton() {
  return (
    <div role="status" aria-live="polite" className="flex flex-1 flex-col gap-6 py-2">
      <span className="sr-only">正在加载对话…</span>
      <div className="flex justify-end">
        <div className="h-11 w-[52%] max-w-[420px] animate-pulse rounded-2xl bg-black/[0.055]" />
      </div>
      <div className="flex items-start gap-3">
        <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-black/[0.06]" />
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="h-3 w-28 animate-pulse rounded bg-black/[0.05]" />
          <div className="h-4 w-[92%] animate-pulse rounded bg-black/[0.045]" />
          <div className="h-4 w-[78%] animate-pulse rounded bg-black/[0.045]" />
          <div className="h-4 w-[64%] animate-pulse rounded bg-black/[0.04]" />
        </div>
      </div>
      <div className="flex justify-end">
        <div className="h-11 w-[42%] max-w-[340px] animate-pulse rounded-2xl bg-black/[0.045]" />
      </div>
      <div className="flex items-start gap-3">
        <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-black/[0.045]" />
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="h-3 w-24 animate-pulse rounded bg-black/[0.04]" />
          <div className="h-4 w-[85%] animate-pulse rounded bg-black/[0.04]" />
          <div className="h-4 w-[70%] animate-pulse rounded bg-black/[0.035]" />
        </div>
      </div>
    </div>
  );
}

/** 按需加载面板时的占位：画成页面骨架，不再盖一层整页白纱 */
export function PageLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-40 flex flex-col bg-[var(--bg)]"
    >
      <span className="sr-only">加载中…</span>
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-black/[0.06] px-4 sm:px-6">
        <span className="h-4 w-4 animate-pulse rounded-md bg-black/[0.08]" />
        <span className="h-4 w-20 animate-pulse rounded-md bg-black/[0.06]" />
        <span className="ml-auto h-7 w-16 animate-pulse rounded-lg bg-black/[0.05]" />
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-4 py-4 sm:px-6">
        <div className="mx-auto w-full max-w-[1100px] space-y-4">
          <div className="h-16 animate-pulse rounded-2xl bg-black/[0.035]" />
          <div className="h-9 animate-pulse rounded-lg bg-black/[0.03]" />
          <div className="grid gap-2 sm:grid-cols-2">
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <div key={index} className="h-24 animate-pulse rounded-xl bg-black/[0.03]" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
