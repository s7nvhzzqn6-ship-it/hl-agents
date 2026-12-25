import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../core/index.ts";
import type {
  WorkspaceEntryView,
  WorkspaceGitDiffView,
  WorkspaceGitStatusView,
  WorkspaceSearchEntryView,
  WorkspaceTreeView,
} from "@hl/contracts";
import { artifactKey, type ArtifactRef } from "./app/artifacts.ts";
import { artifactKind, artifactKindLabel } from "./app/artifact-kinds.ts";
import { artifactRenderers, prefetchArtifactText } from "./app/artifact-renderers.tsx";
import { formatBytes } from "./app/helpers.ts";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  ListChecksIcon,
  MonitorIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  TerminalIcon,
  XIcon,
} from "./icons.tsx";
import { WindowControls } from "./app/window-controls.tsx";
import {
  INITIAL_WORKSPACE_TABS,
  WORKSPACE_TAB_KINDS,
  type TabKind,
  type WorkspaceTab,
} from "./app/workspace-tabs.ts";
const BrowserPanel = lazy(() => import("./BrowserPanel.tsx").then((m) => ({ default: m.BrowserPanel })));
const RemoteDesktopPanel = lazy(() => import("./remote-desktop-panel.tsx").then((m) => ({ default: m.RemoteDesktopPanel })));
const TerminalPanel = lazy(() => import("./terminal-panel.tsx").then((m) => ({ default: m.TerminalPanel })));
const TaskCenterPanel = lazy(() => import("./task-center-panel.tsx").then((m) => ({ default: m.TaskCenterPanel })));
import type { BrowserBridge } from "./desktop-bridge.ts";

const WIDTH_RATIO_KEY = "hl.workspace.panel.widthRatio";
const LEGACY_WIDTH_KEY = "hl.workspace.panel.width";
const DEFAULT_RATIO = 0.58;
const MIN_WIDTH = 380;
const MIN_CHAT_WIDTH = 320;

export { INITIAL_WORKSPACE_TABS, WORKSPACE_TAB_KINDS, type TabKind, type WorkspaceTab };

function availableWidth(reserved: number): number {
  return Math.max(MIN_WIDTH + MIN_CHAT_WIDTH, window.innerWidth - reserved);
}

function maxPanelWidth(reserved: number): number {
  return Math.max(MIN_WIDTH, availableWidth(reserved) - MIN_CHAT_WIDTH);
}

function clampWidth(value: number, reserved: number): number {
  return Math.max(MIN_WIDTH, Math.min(value, maxPanelWidth(reserved)));
}

function clampRatio(ratio: number): number {
  return Math.max(0.15, Math.min(0.85, ratio));
}

function readRatio(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_RATIO_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return clampRatio(parsed);
    }
    // 迁移旧版保存的固定像素宽度。
    const legacy = localStorage.getItem(LEGACY_WIDTH_KEY);
    if (legacy) {
      const parsed = Number(legacy);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampRatio(parsed / Math.max(1, window.innerWidth - reserved));
      }
    }
  } catch {
    // 存储不可用时用默认比例
  }
  return DEFAULT_RATIO;
}

function widthFromRatio(ratio: number, reserved: number): number {
  return clampWidth(Math.round(availableWidth(reserved) * ratio), reserved);
}

function persistRatio(ratio: number): void {
  try {
    localStorage.setItem(WIDTH_RATIO_KEY, String(clampRatio(ratio)));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

export function TabIcon({ kind }: { kind: TabKind }) {
  if (kind === "new") return <PlusIcon size={13} />;
  if (kind === "review") return <ListChecksIcon size={13} />;
  if (kind === "browser") return <ArrowUpRightIcon size={13} />;
  if (kind === "terminal") return <TerminalIcon size={13} />;
  if (kind === "desktop") return <MonitorIcon size={13} />;
  if (kind === "tasks") return <ListChecksIcon size={13} />;
  if (kind === "file") return <FileTextIcon size={13} />;
  return <FolderIcon size={13} />;
}

/** 按产物类型选择图标，避免所有文件都是同一个文本文件图标 */
function ArtifactTypeIcon({ file, size = 15 }: { file: ArtifactRef; size?: number }) {
  const kind = artifactKind(file);
  if (kind === "video") return <PlayIcon size={size} />;
  return <FileTextIcon size={size} />;
}

/** 产物列表行：类型图标 + 文件名 + 类型/大小 + 下载，和聊天区产物卡片口径一致。 */
function ArtifactItemRow({ file, onOpen }: { file: ArtifactRef; onOpen: (file: ArtifactRef) => void }) {
  const kind = artifactKind(file);
  const parent = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
  return (
    <div className="group flex items-center gap-2.5 rounded-lg border border-black/[0.07] bg-black/[0.02] px-2.5 py-2 transition hover:border-black/15 hover:bg-black/[0.04]">
      <button
        type="button"
        onClick={() => onOpen(file)}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        title={file.path}
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white text-zinc-500 shadow-sm">
          <ArtifactTypeIcon file={file} size={15} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-medium text-zinc-800">{file.name}</span>
          <span className="mt-0.5 block truncate text-[11px] text-zinc-500">
            {artifactKindLabel[kind]}
            {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
            {parent ? " · " + parent : ""}
          </span>
        </span>
      </button>
      <a
        href={file.url}
        download={file.name}
        title="下载文件"
        aria-label={`下载${file.name}`}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900"
      >
        <DownloadIcon size={14} />
      </a>
    </div>
  );
}

/** 面板已展开但还没选面板时：对应 Pi Desktop 的 WorkTabEmpty（左对齐的「新建」列表）。 */
function WorkPanelEmpty({
  onOpen,
  files,
  onOpenFile,
}: {
  onOpen: (kind: TabKind, title: string) => void;
  files: ArtifactRef[];
  onOpenFile: (file: ArtifactRef) => void;
}) {
  return (
    <div className="h-full w-full overflow-y-auto px-5 py-6">
      <h2 className="mb-4 text-[12px] font-medium text-zinc-400">新建</h2>
      <div className="flex w-full flex-col gap-1">
        {WORKSPACE_TAB_KINDS.map((item) => (
          <button
            key={item.kind}
            type="button"
            onClick={() => onOpen(item.kind, item.title)}
            className="flex h-10 w-full items-center gap-3 rounded-lg px-2 text-left text-[13px] text-zinc-700 transition hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <TabIcon kind={item.kind} />
            <span>{item.title}</span>
          </button>
        ))}
      </div>
      {files.length > 0 ? (
        <>
          <h2 className="mb-3 mt-8 text-[12px] font-medium text-zinc-400">
            生成的产物 <span className="text-zinc-500">{files.length}</span>
          </h2>
          <div className="flex flex-col gap-1.5">
            {files.map((file) => (
              <ArtifactItemRow key={artifactKey(file)} file={file} onOpen={onOpenFile} />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

type DiffLineKind = "add" | "remove" | "context" | "meta";

interface DiffLine {
  kind: DiffLineKind;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** 把 unified diff 解析成 hunk + 逐行数据，供逐行着色与并排视图复用。 */
function parseDiffPatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("@@")) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      oldNo = match ? Number(match[1]) : 1;
      newNo = match ? Number(match[2]) : 1;
      current = { header: raw, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (
      raw.startsWith("diff --git") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("new file") ||
      raw.startsWith("deleted file") ||
      raw.startsWith("similarity index") ||
      raw.startsWith("rename ")
    ) {
      continue;
    }
    if (raw.startsWith("\\") || raw.startsWith("…")) {
      current.lines.push({ kind: "meta", oldNo: null, newNo: null, text: raw });
      continue;
    }
    const marker = raw[0];
    if (marker === "+") {
      current.lines.push({ kind: "add", oldNo: null, newNo: newNo++, text: raw.slice(1) });
    } else if (marker === "-") {
      current.lines.push({ kind: "remove", oldNo: oldNo++, newNo: null, text: raw.slice(1) });
    } else {
      current.lines.push({ kind: "context", oldNo: oldNo++, newNo: newNo++, text: raw.slice(1) });
    }
  }
  return hunks;
}

/** 把同一个 hunk 内的增删行两两配对成并排行，上下文行左右各占一列。 */
function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.kind === "context" || line.kind === "meta") {
      rows.push({ left: line, right: line.kind === "context" ? line : null });
      index += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < lines.length && (lines[index].kind === "add" || lines[index].kind === "remove")) {
      if (lines[index].kind === "add") added.push(lines[index]);
      else removed.push(lines[index]);
      index += 1;
    }
    const count = Math.max(removed.length, added.length);
    for (let slot = 0; slot < count; slot += 1) {
      rows.push({ left: removed[slot] ?? null, right: added[slot] ?? null });
    }
  }
  return rows;
}

function diffLineClass(kind: DiffLineKind): string {
  if (kind === "add") return "review-diff-add";
  if (kind === "remove") return "review-diff-remove";
  return "";
}

function UnifiedLine({ line }: { line: DiffLine }) {
  const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " ";
  return (
    <div className={"review-diff-row " + diffLineClass(line.kind)}>
      <span className="review-diff-gutter">{line.oldNo ?? ""}</span>
      <span className="review-diff-gutter">{line.newNo ?? ""}</span>
      <span className="review-diff-code">{sign}{line.text}</span>
    </div>
  );
}

function SplitLine({ row }: { row: SplitRow }) {
  const leftSign = row.left?.kind === "remove" ? "−" : " ";
  const rightSign = row.right?.kind === "add" ? "+" : " ";
  return (
    <div className="review-diff-row">
      <div className={"review-diff-half " + (row.left ? diffLineClass(row.left.kind) : "")}>
        <span className="review-diff-gutter">{row.left?.oldNo ?? ""}</span>
        <span className="review-diff-code">{row.left ? leftSign + row.left.text : ""}</span>
      </div>
      <div className={"review-diff-half " + (row.right ? diffLineClass(row.right.kind) : "")}>
        <span className="review-diff-gutter">{row.right?.newNo ?? ""}</span>
        <span className="review-diff-code">{row.right ? rightSign + row.right.text : ""}</span>
      </div>
    </div>
  );
}

const FILE_BADGES: Record<string, { label: string; cls: string }> = {
  ts: { label: "TS", cls: "review-badge-blue" },
  tsx: { label: "TSX", cls: "review-badge-blue" },
  js: { label: "JS", cls: "review-badge-amber" },
  mjs: { label: "MJS", cls: "review-badge-amber" },
  cjs: { label: "CJS", cls: "review-badge-amber" },
  jsx: { label: "JSX", cls: "review-badge-amber" },
  json: { label: "{}", cls: "review-badge-amber" },
  md: { label: "MD", cls: "review-badge-violet" },
  css: { label: "CSS", cls: "review-badge-rose" },
  scss: { label: "SCSS", cls: "review-badge-rose" },
  html: { label: "HTML", cls: "review-badge-rose" },
  py: { label: "PY", cls: "review-badge-blue" },
  yaml: { label: "YML", cls: "review-badge-green" },
  yml: { label: "YML", cls: "review-badge-green" },
  sh: { label: "SH", cls: "review-badge-green" },
};

function FileTypeBadge({ path }: { path: string }) {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const badge = FILE_BADGES[ext] ?? {
    label: (ext || "FILE").slice(0, 3).toUpperCase(),
    cls: "review-badge-gray",
  };
  return <span className={"review-badge " + badge.cls}>{badge.label}</span>;
}

const MARK_TITLES: Record<string, string> = {
  M: "已修改",
  A: "已新增",
  D: "已删除",
  R: "已重命名",
  "?": "未跟踪",
};

/** 审阅面板：读取工作区真实 Git 改动，点击文件展开逐行着色的 diff。 */
function ReviewPane({
  botId,
  onReview,
  panelWidth,
}: {
  botId: string;
  onReview: () => void;
  panelWidth: number;
}) {
  const [status, setStatus] = useState<WorkspaceGitStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceGitDiffView | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [wide, setWide] = useState(() => panelWidth >= 720);
  // 只接受最后一次 diff 请求的结果，避免快速切换文件时旧请求覆盖新文件的内容
  const diffSeq = useRef(0);

  useEffect(() => {
    let alive = true;
    diffSeq.current += 1;
    setStatus(null);
    setError(null);
    setExpanded(null);
    setDiff(null);
    setDiffLoading(false);
    void api
      .workspaceGitStatus(botId)
      .then((value) => {
        if (alive) setStatus(value);
      })
      .catch((cause: unknown) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  async function toggleDiff(file: string): Promise<void> {
    if (expanded === file) {
      diffSeq.current += 1;
      setExpanded(null);
      setDiff(null);
      return;
    }
    const seq = ++diffSeq.current;
    setExpanded(file);
    setDiff(null);
    setError(null);
    setDiffLoading(true);
    try {
      const result = await api.workspaceGitDiff(botId, file);
      if (seq === diffSeq.current) setDiff(result);
    } catch (cause) {
      if (seq === diffSeq.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === diffSeq.current) setDiffLoading(false);
    }
  }

  const changes = status?.changes ?? [];
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const hunks = useMemo(() => (diff ? parseDiffPatch(diff.patch) : []), [diff]);

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-black/[0.06] px-3">
        <span className="flex min-w-0 items-center gap-2 text-[12px] font-medium text-zinc-700">
          <ListChecksIcon size={13} />
          <span>审阅</span>
          {status?.available ? (
            <span className="truncate rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-normal text-zinc-500">
              {status.branch}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
          <span className="text-emerald-600">+{added}</span> <span className="text-rose-600">−{removed}</span>
        </span>
      </div>
      {error ? (
        <p className="shrink-0 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-rose-600">{error}</p>
      ) : null}
      {status && changes.length > 0 ? (
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-black/[0.06] px-3">
          <span className="text-[11px] text-zinc-500">
            <span className="font-medium text-zinc-700">{changes.length}</span> 个文件改动
          </span>
          <button
            type="button"
            onClick={() => setWide((value) => !value)}
            title={wide ? "切换为逐行视图" : "切换为并排视图"}
            aria-label={wide ? "切换为逐行视图" : "切换为并排视图"}
            className="flex h-6 items-center gap-1 rounded-md border border-black/[0.07] px-2 text-[11px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
          >
            <span className="flex items-center gap-[2px]">
              <span className="inline-block h-2.5 w-[3px] rounded-sm bg-current opacity-60" />
              <span className="inline-block h-2.5 w-[3px] rounded-sm bg-current opacity-60" />
            </span>
            {wide ? "并排" : "逐行"}
          </button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {status && changes.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-12 text-center">
            <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-black/[0.04] text-zinc-400">
              <ListChecksIcon size={18} />
            </span>
            <p className="text-[12px] font-medium text-zinc-600">
              {status.available ? "工作区没有未提交的改动" : "当前工作区不是 Git 仓库"}
            </p>
            <p className="mt-1 text-[11px] leading-5 text-zinc-400">
              {status.available ? "文件发生改动后会在这里逐行展示" : "在设置中为 Bot 指定一个 Git 工作区"}
            </p>
          </div>
        ) : null}
        {!status && !error ? <p className="px-1 py-6 text-center text-[12px] text-zinc-400">正在读取改动…</p> : null}
        {changes.length > 0 ? <p className="mb-1.5 px-2 text-[10px] font-medium uppercase tracking-[0.08em] text-zinc-400">未暂存的改动</p> : null}
        <div className="flex flex-col gap-1">
          {changes.map((change) => {
            const normalized = change.path.replace(/\\/g, "/");
            const slash = normalized.lastIndexOf("/");
            const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
            const dir = slash >= 0 ? normalized.slice(0, slash) : "";
            const open = expanded === change.path;
            return (
              <div key={change.path} className="overflow-hidden rounded-lg border border-black/[0.07] bg-black/[0.015]">
                <button
                  type="button"
                  onClick={() => void toggleDiff(change.path)}
                  title={MARK_TITLES[change.mark] ?? change.path}
                  className="flex h-9 w-full items-center gap-2 px-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                >
                  <ChevronDownIcon
                    size={12}
                    className={"shrink-0 text-zinc-400 transition-transform " + (open ? "" : "-rotate-90")}
                  />
                  <FileTypeBadge path={change.path} />
                  <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                  {dir ? <span className="max-w-[38%] shrink-0 truncate text-[11px] text-zinc-400">{dir}</span> : null}
                  <span className="flex shrink-0 items-center gap-2 tabular-nums text-[11px]">
                    {change.added > 0 ? <span className="text-emerald-600">+{change.added}</span> : null}
                    {change.removed > 0 ? <span className="text-rose-600">−{change.removed}</span> : null}
                  </span>
                </button>
                {open ? (
                  <div className="border-t border-black/[0.06] bg-white">
                    <div className="flex h-7 items-center justify-between border-b border-black/[0.05] px-2">
                      <span className="truncate font-mono text-[10px] text-zinc-400">{change.path}</span>
                      {hunks.length > 0 ? (
                        <span className="ml-2 shrink-0 text-[10px] text-zinc-400">{hunks.length} 段改动</span>
                      ) : null}
                    </div>
                    {diffLoading ? (
                      <p className="px-3 py-4 text-center text-[11px] text-zinc-400">正在读取 diff…</p>
                    ) : hunks.length === 0 ? (
                      <p className="px-3 py-4 text-center text-[11px] text-zinc-400">（无 diff 内容）</p>
                    ) : (
                      <div className="review-diff thin-scroll max-h-[420px] overflow-auto py-1">
                        {hunks.map((hunk, hunkIndex) => (
                          <div key={hunkIndex}>
                            <div className="review-diff-hunk">{hunk.header}</div>
                            {wide
                              ? toSplitRows(hunk.lines).map((row, rowIndex) => (
                                  <SplitLine key={rowIndex} row={row} />
                                ))
                              : hunk.lines.map((line, lineIndex) => (
                                  <UnifiedLine key={lineIndex} line={line} />
                                ))}
                          </div>
                        ))}
                        {diff?.truncated ? (
                          <p className="px-2 py-1 text-[10px] text-amber-600">diff 内容过长，已截断</p>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      <div className="shrink-0 border-t border-black/[0.06] p-3">
        <button
          type="button"
          onClick={onReview}
          className="w-full rounded-lg bg-black/[0.06] py-1.5 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.1]"
        >
          发起代码审查
        </button>
      </div>
    </div>
  );
}

/** 浏览器面板：输入网址后经桌面桥在原生浏览器打开/导航。 */
function BrowserPlaceholder({ onOpen }: { onOpen: (url?: string) => void }) {
  const [url, setUrl] = useState("");
  return (
    <div className="flex h-full w-full flex-col">
      <form
        className="flex h-10 shrink-0 items-center gap-2 border-b border-black/[0.06] px-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim()) onOpen(url.trim());
        }}
      >
        <ArrowUpRightIcon size={13} className="shrink-0 text-zinc-500" />
        <input
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="输入网址预览本地服务"
          className="h-7 min-w-0 flex-1 rounded-md border border-black/[0.08] bg-black/[0.02] px-2 text-[12px] text-zinc-700 outline-none placeholder:text-zinc-400"
        />
      </form>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <ArrowUpRightIcon size={30} className="text-zinc-400" />
        <p className="text-[13px] font-medium text-zinc-700">在浏览器中预览网页</p>
        <p className="max-w-[240px] text-[12px] leading-5 text-zinc-500">
          输入网址并回车，即可在内置浏览器中打开；桌面端以外仅显示面板。
        </p>
        <button
          type="button"
          onClick={() => onOpen(url.trim() || undefined)}
          className="rounded-lg bg-black/[0.06] px-3 py-1.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.1]"
        >
          打开内置浏览器
        </button>
      </div>
    </div>
  );
}

function FileManagerPane({
  botId,
  onSaved,
}: {
  botId: string;
  onSaved?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<WorkspaceSearchEntryView[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  // dirs[relative path]: undefined=未加载, null=加载失败, 对象=已加载
  const [dirs, setDirs] = useState<Record<string, WorkspaceTreeView | null>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [rootName, setRootName] = useState("");
  const [activeFile, setActiveFile] = useState<ArtifactRef | null>(null);
  const [git, setGit] = useState<WorkspaceGitStatusView | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);
  // 每个目录独立序号，避免并发展开两个目录时先返回的那个被误判为过期
  const seqRef = useRef(new Map<string, number>());
  // 文件树宽度（百分比），可拖拽调整；容器 ref 用于把像素位移换算成百分比
  const [treeRatio, setTreeRatio] = useState(0.42);
  const containerRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  // 拖拽中切换 tab 会卸载组件，这里兜底移除 window 监听，避免泄漏与卸载后 setState
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const total = container.getBoundingClientRect().width;
    if (total <= 0) return;
    const startX = event.clientX;
    const startRatio = treeRatio;
    const handle = event.currentTarget;
    handle.setPointerCapture?.(event.pointerId);

    const onMove = (move: PointerEvent): void => {
      const next = startRatio + (move.clientX - startX) / total;
      setTreeRatio(Math.min(0.75, Math.max(0.18, next)));
    };
    const cleanup = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }

  const loadDir = useCallback(
    async (dirPath: string): Promise<void> => {
      const seq = (seqRef.current.get(dirPath) ?? 0) + 1;
      seqRef.current.set(dirPath, seq);
      try {
        const view = await api.workspaceTree(botId, dirPath);
        if (seq !== seqRef.current.get(dirPath)) return;
        setRootName(view.root);
        setDirs((current) => ({ ...current, [dirPath]: view }));
        setListError(null);
      } catch (cause) {
        if (seq !== seqRef.current.get(dirPath)) return;
        setDirs((current) => ({ ...current, [dirPath]: null }));
        setListError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [botId],
  );

  useEffect(() => {
    seqRef.current.clear();
    setDirs({});
    setExpanded(new Set<string>());
    setActiveFile(null);
    setQuery("");
    setListError(null);
    setGitError(null);
    void loadDir("");
  }, [botId, loadDir]);

  useEffect(() => {
    let alive = true;
    void api
      .workspaceGitStatus(botId)
      .then((value) => {
        if (alive) setGit(value);
      })
      .catch((cause: unknown) => {
        if (alive) setGitError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // filename search across directories, debounced
  useEffect(() => {
    const needle = query.trim();
    if (!needle) {
      setSearchResults([]);
      setSearchTruncated(false);
      setSearching(false);
      return;
    }
    setSearching(true);
    let alive = true;
    const timer = setTimeout(() => {
      void api
        .workspaceSearch(botId, needle)
        .then((result) => {
          if (alive) {
            setSearchResults(result.results);
            setSearchTruncated(result.truncated);
            setSearching(false);
          }
        })
        .catch(() => {
          if (alive) {
            setSearchResults([]);
            setSearchTruncated(false);
            setSearching(false);
          }
        });
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [botId, query]);

  function toggleDir(path: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    // 首次展开或上次加载失败（null）时才重新请求
    if (!expanded.has(path) && !dirs[path]) void loadDir(path);
  }

  function openFile(entry: WorkspaceEntryView): void {
    setActiveFile({
      botId,
      path: entry.path,
      name: entry.name,
      size: entry.size,
      url: api.workspaceContentUrl(botId, entry.path),
    });
  }

  const changes = git?.changes ?? [];

  function renderDir(dirPath: string, depth: number): React.ReactNode {
    const view = dirs[dirPath];
    if (!view) {
      if (view === null) {
        return (
          <button
            type="button"
            key={dirPath + ":error"}
            onClick={() => void loadDir(dirPath)}
            title="点击重试"
            className="flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[11px] text-rose-600 transition hover:bg-black/[0.03]"
            style={{ paddingLeft: 12 + depth * 14 }}
          >
            无法读取目录，点击重试
          </button>
        );
      }
      return (
        <div className="file-tree-note" style={{ paddingLeft: 12 + depth * 14 }} key={dirPath + ":loading"}>
          加载中…
        </div>
      );
    }
    return (
      <div key={dirPath + ":entries"}>
        {view.entries.map((entry) => {
          const isOpen = expanded.has(entry.path);
          if (entry.kind === "dir") {
            return (
              <div key={entry.path}>
                <button
                  type="button"
                  onClick={() => toggleDir(entry.path)}
                  onMouseEnter={() => api.prefetchWorkspaceTree(botId, entry.path)}
                  className="flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12px] text-zinc-600 transition hover:bg-black/[0.03]"
                  style={{ paddingLeft: 12 + depth * 14 }}
                  title={entry.path}
                >
                  <span className="w-3 shrink-0 text-[10px] text-zinc-400">{isOpen ? "▾" : "▸"}</span>
                  <FolderIcon size={13} className="shrink-0 text-zinc-400" />
                  <span className="truncate">{entry.name}</span>
                </button>
                {isOpen ? renderDir(entry.path, depth + 1) : null}
              </div>
            );
          }
          return (
            <FileRow
              key={entry.path}
              file={{
                botId,
                path: entry.path,
                name: entry.name,
                size: entry.size,
                url: api.workspaceContentUrl(botId, entry.path),
              }}
              active={activeFile?.path === entry.path}
              depth={depth + 1}
              onSelect={() => openFile(entry)}
            />
          );
        })}
        {view.truncated ? (
          <div className="file-tree-note" style={{ paddingLeft: 12 + depth * 14 }}>
            仅显示前 500 项
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1">
      <div
        className="flex min-w-[160px] shrink-0 flex-col"
        style={{ width: (treeRatio * 100).toFixed(2) + "%" }}
      >
        <div className="shrink-0 border-b border-black/[0.06] px-3 py-2.5">
          <div className="flex items-center gap-2 text-[12px] font-medium text-zinc-800">
            <FolderIcon size={14} className="shrink-0 text-zinc-500" />
            <span className="truncate" title={rootName || botId}>{rootName || botId}</span>
          </div>
          <div className="mt-1.5 text-[11px] text-zinc-400">
            {gitError
              ? "Git 状态不可用"
              : git?.available
                ? `${git.branch} · ${changes.length} 个已修改`
                : git ? "非 Git 工作区" : "正在读取状态…"}
          </div>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索文件名…"
            className="mt-2 h-7 w-full rounded-md border border-black/[0.08] bg-black/[0.02] px-2 text-[12px] text-zinc-700 outline-none placeholder:text-zinc-400"
          />
          {listError ? <p className="mt-1 text-[11px] text-rose-600">{listError}</p> : null}
          {gitError ? <p className="mt-1 text-[11px] text-zinc-400" title={gitError}>无法读取 Git 状态</p> : null}
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto py-1">
          {query.trim() ? (
            <>
              <p className="px-3 py-1 text-[11px] text-zinc-400">
                {searching
                  ? "搜索中…"
                  : `找到 ${searchResults.length} 个文件${searchTruncated ? "（结果过多，已截断）" : ""}`}
              </p>
              {searchResults.map((entry) => (
                <FileRow
                  key={entry.path}
                  file={{
                    botId,
                    path: entry.path,
                    name: entry.name,
                    size: entry.size,
                    url: api.workspaceContentUrl(botId, entry.path),
                  }}
                  active={activeFile?.path === entry.path}
                  depth={0}
                  onSelect={() =>
                    setActiveFile({
                      botId,
                      path: entry.path,
                      name: entry.name,
                      size: entry.size,
                      url: api.workspaceContentUrl(botId, entry.path),
                    })
                  }
                />
              ))}
            </>
          ) : (
            renderDir("", 0)
          )}
        </div>
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整文件树宽度"
        onPointerDown={startResize}
        className="desktop-no-drag group relative w-1 shrink-0 cursor-col-resize bg-black/[0.04] transition hover:bg-black/[0.12]"
      >
        <span className="pointer-events-none absolute inset-y-0 -left-1 -right-1" />
      </div>
      {activeFile ? (
        <FileViewer
          file={activeFile}
          emptyText="文件不可用"
          onSaved={onSaved}
          onBack={() => setActiveFile(null)}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileTextIcon size={28} className="text-zinc-300" />
          <p className="text-[13px] text-zinc-500">选择左侧文件查看或编辑</p>
          <p className="text-[11px] text-zinc-400">点击文件夹展开，点击文件打开</p>
        </div>
      )}
    </div>
  );
}

function FileRow({
  file,
  active,
  depth,
  onSelect,
}: {
  file: ArtifactRef;
  active: boolean;
  depth: number;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      onMouseEnter={() => prefetchArtifactText(file)}
      className={
        "flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12px] transition " +
        (active ? "bg-black/[0.07] text-zinc-900" : "text-zinc-600 hover:bg-black/[0.03]")
      }
      style={{ paddingLeft: 12 + depth * 12 }}
    >
      <span className="shrink-0 text-zinc-400"><ArtifactTypeIcon file={file} size={12} /></span>
      <span className="truncate">{file.path.split("/").at(-1)}</span>
    </button>
  );
}

/** 从「生成的产物」打开的单个文件标签：按类型复用产物渲染器，文本仍可编辑保存。 */
/** 通用文件查看器：按类型复用产物渲染器（代码带行号样式、Markdown 预览、图片直显）。 */
function FileViewer({
  file,
  emptyText,
  onSaved,
  onBack,
}: {
  file: ArtifactRef | null;
  emptyText: string;
  onSaved?: () => void;
  onBack?: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [wrap, setWrap] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const saveRef = useRef<() => void>(() => {});

  // Ctrl/Cmd+S 保存当前文件；用 ref 持有最新 save，避免把 dirty/saving 放进依赖反复注册
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const detectedKind = file ? artifactKind(file) : null;
  // 文件管理器里展示的文件都按文本兜底：未知后缀也尝试以纯文本打开，能看能改
  const kind = detectedKind && detectedKind !== "other" ? detectedKind : "text";
  const renderer = artifactRenderers[kind];
  const fileKey = file ? artifactKey(file) : "";

  useEffect(() => {
    setEditing(false);
    setDraft("");
    setError(null);
    setZoom(1);
    setWrap(true);
  }, [fileKey]);

  const { text, error: loadError } = useRendererText(file ?? null, renderer?.loadText, reloadSeq, fileKey);

  if (!file || !kind || !renderer) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-[12px] text-zinc-400">
        {emptyText}
      </div>
    );
  }

  const dirty = editing && draft !== (text ?? "");

  function startEditing(): void {
    setDraft(text ?? "");
    setEditing(true);
    setError(null);
  }

  function stopEditing(): void {
    setEditing(false);
    setError(null);
  }

  async function save(): Promise<void> {
    if (!file || !renderer?.saveText || !dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      await renderer.saveText(file, draft);
      setEditing(false);
      setReloadSeq((value) => value + 1);
      onSaved?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }
  saveRef.current = () => {
    void save();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-black/[0.06] px-3">
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            title="返回文件列表"
            aria-label="返回文件列表"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-500 transition hover:bg-black/[0.05]"
          >
            ←
          </button>
        ) : null}
        <ArtifactTypeIcon file={file} size={13} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-800" title={file.path}>
          {file.name}
        </span>
        <span className="shrink-0 text-[11px] text-zinc-400">
          {artifactKindLabel[kind]}
          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
        </span>
        {renderer?.zoomable ? (
          <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-black/[0.08] p-0.5 text-[11px]">
            <button
              type="button"
              title="缩小"
              onClick={() => setZoom((value) => Math.max(0.5, Number((value - 0.1).toFixed(2))))}
              className="rounded px-1.5 text-zinc-500 hover:bg-black/[0.06]"
            >
              −
            </button>
            <button type="button" title="还原大小" onClick={() => setZoom(1)} className="min-w-[36px] text-zinc-600 hover:bg-black/[0.06]">
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              title="放大"
              onClick={() => setZoom((value) => Math.min(3, Number((value + 0.1).toFixed(2))))}
              className="rounded px-1.5 text-zinc-500 hover:bg-black/[0.06]"
            >
              +
            </button>
          </div>
        ) : null}
        {renderer?.editable ? (
          <div className="flex shrink-0 items-center gap-1">
            {editing ? (
              <button
                type="button"
                onClick={stopEditing}
                className="rounded-md border border-black/[0.08] px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.04]"
              >
                取消
              </button>
            ) : (
              <button
                type="button"
                onClick={startEditing}
                disabled={text === null}
                className="rounded-md border border-black/[0.08] px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-40"
              >
                编辑
              </button>
            )}
            {editing ? (
              <button
                type="button"
                onClick={() => void save()}
                disabled={!dirty || saving}
                className="rounded-md bg-black/[0.06] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.1] disabled:opacity-40"
              >
                {saving ? "保存中…" : "保存"}
              </button>
            ) : null}
          </div>
        ) : null}
        <a
          href={file.url}
          download={file.name}
          title="下载文件"
          aria-label={`下载${file.name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900"
        >
          <DownloadIcon size={14} />
        </a>
      </div>
      {error || loadError ? (
        <p className="shrink-0 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-rose-600">
          读取失败：{error ?? loadError}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden">
        <renderer.Component
          file={file}
          zoom={zoom}
          wrap={wrap}
          text={text}
          error={loadError}
          editing={editing}
          draft={draft}
          onDraftChange={setDraft}
        />
      </div>
    </div>
  );
}

/** 供工作面板复用：加载产物正文（文本/PDF/Word 等渲染器需要）。 */
function useRendererText(
  file: ArtifactRef | null,
  load: ((file: ArtifactRef) => Promise<string>) | undefined,
  seq: number,
  fileKey: string,
): { text: string | null; error: string | null } {
  const [state, setState] = useState<{ text: string | null; error: string | null }>({ text: null, error: null });
  useEffect(() => {
    if (!file || !load) {
      setState({ text: null, error: null });
      return;
    }
    let alive = true;
    setState({ text: null, error: null });
    void load(file)
      .then((value) => {
        if (alive) setState({ text: value, error: null });
      })
      .catch((caught: unknown) => {
        if (alive) setState({ text: null, error: caught instanceof Error ? caught.message : String(caught) });
      });
    return () => {
      alive = false;
    };
  }, [fileKey, load, seq]);
  return state;
}

/** 右侧工作区：多标签界面壳，文件与管理能力复用现有产物读写接口。 */
export function WorkspacePanel({
  botId,
  files,
  tabs,
  activeId,
  maximized,
  onOpenTab,
  onOpenFile,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onToggleMaximized,
  onClosePanel,
  onReview,
  onOpenBrowser,
  onSaved,
  browserBridge,
  tasksVersion = 0,
  onOpenBot,
  reservedWidth = 0,
}: {
  botId: string;
  files: ArtifactRef[];
  tabs: WorkspaceTab[];
  activeId: string | null;
  maximized: boolean;
  onOpenTab: (kind: TabKind, title: string) => void;
  onOpenFile: (file: ArtifactRef) => void;
  onSelectTab: (id: string) => void;
  onNewTab: () => void;
  onCloseTab: (id: string) => void;
  onToggleMaximized: () => void;
  onClosePanel: () => void;
  onReview: () => void;
  onOpenBrowser: (url?: string) => void;
  onSaved?: () => void;
  browserBridge?: BrowserBridge;
  tasksVersion?: number;
  onOpenBot?: (botId: string) => void;
  reservedWidth?: number;
}) {
  const ratioRef = useRef(readRatio(reservedWidth));
  const [width, setWidth] = useState<number>(() => widthFromRatio(ratioRef.current, reservedWidth));
  const [, setResizing] = useState(false);
  const widthRef = useRef(width);
  const reservedRef = useRef(reservedWidth);
  widthRef.current = width;
  reservedRef.current = reservedWidth;

  useEffect(() => {
    const onResize = (): void => {
      setWidth(widthFromRatio(ratioRef.current, reservedRef.current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setWidth(widthFromRatio(ratioRef.current, reservedWidth));
  }, [reservedWidth]);

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = widthRef.current;
    let next = startWidth;
    setResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampWidth(startWidth - (moveEvent.clientX - startX), reservedRef.current);
      setWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      setResizing(false);
      const ratio = next / availableWidth(reservedRef.current);
      ratioRef.current = clampRatio(ratio);
      persistRatio(ratio);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null;
  const panelWidth = maximized
    ? Math.max(MIN_WIDTH, window.innerWidth - reservedWidth)
    : width;

  return (
    <section
      data-testid="workspace-panel"
      aria-label="工作区"
      className="mobile-fullscreen relative flex h-full shrink-0 flex-col border-l border-black/[0.08] bg-white"
      style={{ width: panelWidth }}
    >
      <header className="titlebar desktop-drag flex h-10 shrink-0 items-center gap-1 border-b border-black/[0.08] px-2">
        <div className="no-scrollbar desktop-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const active = tab.id === activeId;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                onClick={() => onSelectTab(tab.id)}
                className={
                  "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] transition " +
                  (active
                    ? "bg-black/[0.07] text-zinc-900"
                    : "text-zinc-500 hover:bg-black/[0.04] hover:text-zinc-800")
                }
              >
                <TabIcon kind={tab.kind} />
                <span className="whitespace-nowrap">{tab.title}</span>
                <button
                  type="button"
                  aria-label={`关闭${tab.title}`}
                  title={`关闭${tab.title}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  className="ml-0.5 rounded text-zinc-400 hover:text-zinc-700"
                >
                  <XIcon size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            title="新建标签页"
            aria-label="新建标签页"
            onClick={onNewTab}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <PlusIcon size={15} />
          </button>
        </div>
        <div className="ml-1 flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="toggle-workspace-panel"
            title="收起工作面板"
            aria-label="收起工作面板"
            onClick={onClosePanel}
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <PanelRightIcon size={15} />
          </button>
          <button
            type="button"
            title={maximized ? "还原工作面板" : "最大化工作面板"}
            aria-label={maximized ? "还原工作面板" : "最大化工作面板"}
            onClick={onToggleMaximized}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[13px] text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900"
          >
            ⤢
          </button>
          <WindowControls />
        </div>
      </header>
      {!maximized ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整工作区宽度"
          tabIndex={0}
          title="拖动调整宽度"
          onPointerDown={startResize}
          className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none focus:outline-none"
        >
          <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent group-hover:bg-black/20" />
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-3)]">
              正在加载面板…
            </div>
          }
        >
        {activeTab?.kind === "review" ? (
          <ReviewPane botId={botId} onReview={onReview} panelWidth={panelWidth} />
        ) : null}
        {activeTab?.kind === "browser" ? (
          browserBridge ? (
            <BrowserPanel
              bridge={browserBridge}
              onClose={onClosePanel}
              reservedWidth={reservedWidth}
              embedded
            />
          ) : (
            <BrowserPlaceholder onOpen={onOpenBrowser} />
          )
        ) : null}
        {activeTab?.kind === "files" ? (
          <FileManagerPane botId={botId} onSaved={onSaved} />
        ) : null}
        {activeTab?.kind === "terminal" ? <TerminalPanel botId={botId} /> : null}
        {activeTab?.kind === "desktop" ? <RemoteDesktopPanel botId={botId} /> : null}
        {activeTab?.kind === "tasks" ? (
          <TaskCenterPanel version={tasksVersion} onOpenBot={onOpenBot} />
        ) : null}
        {activeTab?.kind === "file" && activeTab.path ? (
          <FileViewer
            file={files.find((entry) => entry.path === activeTab.path) ?? null}
            emptyText="产物已不存在于当前对话"
            onSaved={onSaved}
          />
        ) : null}
        {activeTab?.kind === "new" ? (
          <WorkPanelEmpty onOpen={onOpenTab} files={files} onOpenFile={onOpenFile} />
        ) : null}
        {!activeTab ? <WorkPanelEmpty onOpen={onOpenTab} files={files} onOpenFile={onOpenFile} /> : null}
        </Suspense>
      </div>
    </section>
  );
}
