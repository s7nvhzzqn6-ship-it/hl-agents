import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { api } from "../core/index.ts";
import type { WorkspaceGitDiffView, WorkspaceGitStatusView, WorkspaceTreeView } from "@hl/protocol";
import { artifactKey, type ArtifactRef } from "./app/artifacts.ts";
import { artifactKind, artifactKindLabel } from "./app/artifact-kinds.ts";
import { artifactRenderers } from "./app/artifact-renderers.tsx";
import { formatBytes } from "./app/helpers.ts";
import {
  ArrowUpRightIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  ListChecksIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from "./icons.tsx";
import { WindowControls } from "./app/window-controls.tsx";

const WIDTH_KEY = "hl.workspace.panel.width";
const MIN_WIDTH = 380;
const MIN_CHAT_WIDTH = 320;

export type TabKind = "new" | "review" | "browser" | "files" | "file";
export interface WorkspaceTab {
  id: string;
  kind: TabKind;
  title: string;
  /** kind === "file" 时对应的产物路径 */
  path?: string;
}

export const INITIAL_WORKSPACE_TABS: WorkspaceTab[] = [
  { id: "new-1", kind: "new", title: "新建" },
];

export const WORKSPACE_TAB_KINDS: Array<{ kind: TabKind; title: string }> = [
  { kind: "review", title: "审阅" },
  { kind: "browser", title: "浏览器" },
  { kind: "files", title: "文件管理器" },
];

function maxPanelWidth(reserved: number): number {
  return Math.max(MIN_WIDTH, window.innerWidth - reserved - MIN_CHAT_WIDTH);
}

function clampWidth(value: number, reserved: number): number {
  return Math.max(MIN_WIDTH, Math.min(value, maxPanelWidth(reserved)));
}

function defaultWidth(reserved: number): number {
  return clampWidth(Math.round((window.innerWidth - reserved) * 0.58), reserved);
}

function readWidth(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (!raw) return defaultWidth(reserved);
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampWidth(parsed, reserved) : defaultWidth(reserved);
  } catch {
    return defaultWidth(reserved);
  }
}

function persistWidth(value: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

export function TabIcon({ kind }: { kind: TabKind }) {
  if (kind === "new") return <PlusIcon size={13} />;
  if (kind === "review") return <ListChecksIcon size={13} />;
  if (kind === "browser") return <ArrowUpRightIcon size={13} />;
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
    <div className="h-full overflow-y-auto px-5 py-6">
      <h2 className="mb-4 text-[12px] font-medium text-zinc-400">新建</h2>
      <div className="flex flex-col gap-1">
        {WORKSPACE_TAB_KINDS.map((item) => (
          <button
            key={item.kind}
            type="button"
            onClick={() => onOpen(item.kind, item.title)}
            className="flex h-10 items-center gap-3 rounded-lg px-2 text-left text-[13px] text-zinc-700 transition hover:bg-black/[0.05] hover:text-zinc-900"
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

/** 审阅面板：读取工作区真实 Git 改动，点击文件展开 diff。 */
function ReviewPane({ botId, onReview }: { botId: string; onReview: () => void }) {
  const [status, setStatus] = useState<WorkspaceGitStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceGitDiffView | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setStatus(null);
    setError(null);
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
      setExpanded(null);
      setDiff(null);
      return;
    }
    setExpanded(file);
    setDiff(null);
    setError(null);
    setDiffLoading(true);
    try {
      setDiff(await api.workspaceGitDiff(botId, file));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDiffLoading(false);
    }
  }

  const changes = status?.changes ?? [];
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-black/[0.06] px-3">
        <span className="text-[12px] font-medium text-zinc-700">
          审阅
          {status?.available ? (
            <span className="ml-2 font-normal text-zinc-400">{status.branch}</span>
          ) : null}
        </span>
        <span className="text-[11px] tabular-nums text-zinc-500">
          <span className="text-emerald-600">+{added}</span> <span className="text-rose-600">−{removed}</span>
        </span>
      </div>
      {error ? (
        <p className="shrink-0 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-rose-600">{error}</p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {status && changes.length === 0 ? (
          <p className="px-1 py-6 text-center text-[12px] leading-5 text-zinc-400">
            {status.available ? "工作区没有未提交的改动" : "当前工作区不是 Git 仓库"}
          </p>
        ) : null}
        {!status && !error ? <p className="px-1 py-6 text-center text-[12px] text-zinc-400">正在读取改动…</p> : null}
        <div className="flex flex-col gap-0.5">
          {changes.map((change) => (
            <div key={change.path}>
              <button
                type="button"
                onClick={() => void toggleDiff(change.path)}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
              >
                <span className="w-3 shrink-0 font-mono text-[11px] text-zinc-500">{change.mark}</span>
                <span className="min-w-0 flex-1 truncate">{change.path}</span>
                <span className="shrink-0 tabular-nums text-emerald-600">+{change.added}</span>
                <span className="shrink-0 tabular-nums text-rose-600">−{change.removed}</span>
              </button>
              {expanded === change.path ? (
                <pre className="thin-scroll mx-1 mb-2 max-h-64 overflow-auto rounded-md bg-black/[0.03] p-2 font-mono text-[11px] leading-4 text-zinc-600">
                  {diffLoading ? "正在读取 diff…" : (diff?.patch || "（无 diff 内容）")}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      <div className="shrink-0 border-t border-black/[0.06] p-3">
        <button
          type="button"
          onClick={onReview}
          className="w-full rounded-lg bg-black/[0.06] py-1.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.1]"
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
    <div className="flex h-full flex-col">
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

function MarkdownPane({
  botId,
  file,
  onSaved,
}: {
  botId: string;
  file: ArtifactRef;
  onSaved?: () => void;
}) {
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"edit" | "preview">("preview");
  const [scrollTop, setScrollTop] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    setDirty(false);
    setMode("preview");
    void api
      .workspaceText(botId, file.path)
      .then((value) => {
        if (!alive) return;
        setText(value);
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, [botId, file.path]);

  async function save(): Promise<void> {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.saveWorkspaceText(botId, file.path, text);
      setDirty(false);
      onSaved?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const lineCount = Math.max(1, text.split("\n").length);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-black/[0.06] px-3">
        <FileTextIcon size={13} className="shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-700">
          {file.name}
        </span>
        <span className="shrink-0 text-[11px] text-zinc-400">
          {saving ? "保存中…" : dirty ? "未保存" : "已保存"}
        </span>
        <div className="flex shrink-0 rounded-md border border-black/[0.08] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setMode("edit")}
            className={mode === "edit" ? "rounded bg-black/[0.08] px-2 py-0.5 text-zinc-800" : "px-2 py-0.5 text-zinc-500"}
          >
            编辑
          </button>
          <button
            type="button"
            onClick={() => setMode("preview")}
            className={mode === "preview" ? "rounded bg-black/[0.08] px-2 py-0.5 text-zinc-800" : "px-2 py-0.5 text-zinc-500"}
          >
            预览
          </button>
        </div>
        <button
          type="button"
          onClick={() => void save()}
          disabled={!dirty || saving}
          className="shrink-0 rounded-md bg-black/[0.06] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.1] disabled:opacity-40"
        >
          保存
        </button>
      </div>
      {error ? (
        <p className="shrink-0 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-red-600">{error}</p>
      ) : null}
      {mode === "edit" ? (
        <div className="relative flex min-h-0 flex-1 overflow-hidden font-mono text-[12px] leading-5">
          <div className="w-11 shrink-0 overflow-hidden border-r border-black/[0.06] bg-black/[0.02] text-right text-zinc-400">
            <div style={{ transform: `translateY(${-scrollTop}px)` }}>
              {Array.from({ length: lineCount }, (_, index) => (
                <div key={index} className="h-5 pr-2">
                  {index + 1}
                </div>
              ))}
            </div>
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            spellCheck={false}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            onChange={(event) => {
              setText(event.target.value);
              setDirty(true);
            }}
            className="min-h-0 flex-1 resize-none bg-transparent px-3 py-0 text-zinc-800 outline-none"
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-[13px] leading-6 text-zinc-700">
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
            {text}
          </ReactMarkdown>
        </div>
      )}
    </div>
  );
}

function FileManagerPane({
  botId,
  tree,
  onSaved,
}: {
  botId: string;
  tree: WorkspaceTreeView | null;
  onSaved?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [git, setGit] = useState<WorkspaceGitStatusView | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api
      .workspaceGitStatus(botId)
      .then((value) => {
        if (alive) setGit(value);
      })
      .catch((cause: unknown) => {
        if (alive) setListError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // 真实工作区文件 → ArtifactRef，复用现有的查看/编辑/保存能力
  const source = useMemo<ArtifactRef[]>(
    () =>
      (tree?.files ?? []).map((file) => ({
        botId,
        path: file.path,
        name: file.name,
        size: file.size,
        url: api.workspaceContentUrl(botId, file.path),
      })),
    [tree, botId],
  );
  const changes = git?.changes ?? [];

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? source.filter((file) => file.path.toLowerCase().includes(needle)) : source;
  }, [source, query]);

  const activeKey = filtered.some((file) => artifactKey(file) === selectedKey)
    ? selectedKey
    : (filtered[0] ? artifactKey(filtered[0]) : null);
  const activeFile = filtered.find((file) => artifactKey(file) === activeKey) ?? null;

  const folders = useMemo(() => {
    const found = new Set<string>();
    for (const file of filtered) {
      const parts = file.path.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        found.add(parts.slice(0, index).join("/"));
      }
    }
    return [...found].sort();
  }, [filtered]);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[42%] min-w-[170px] shrink-0 flex-col border-r border-black/[0.06]">
        <div className="shrink-0 border-b border-black/[0.06] px-3 py-2.5">
          <div className="flex items-center gap-2 text-[12px] font-medium text-zinc-800">
            <FolderIcon size={14} className="shrink-0 text-zinc-500" />
            <span className="truncate" title={tree?.root ?? botId}>
              {tree?.root ?? botId}
            </span>
            {tree?.truncated ? (
              <span
                className="ml-auto shrink-0 rounded-full bg-black/[0.06] px-1.5 text-[10px] text-zinc-500"
                title="文件过多，仅显示部分"
              >
                部分
              </span>
            ) : null}
          </div>
          <div className="mt-1.5 text-[11px] text-zinc-400">
            {git?.available
              ? `${git.branch} · ${changes.length} 个已修改`
              : git
                ? "非 Git 工作区"
                : "正在读取状态…"}
          </div>
          {listError ? <p className="mt-1 text-[11px] text-rose-600">{listError}</p> : null}
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="按文件名搜索…"
            className="mt-2 h-7 w-full rounded-md border border-black/[0.08] bg-black/[0.02] px-2 text-[12px] text-zinc-700 outline-none placeholder:text-zinc-400"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {folders.map((folder) => {
            const depth = folder.split("/").length - 1;
            const isCollapsed = collapsed.has(folder);
            const children = filtered.filter(
              (file) => file.path.startsWith(folder + "/") && file.path.slice(folder.length + 1).indexOf("/") === -1,
            );
            return (
              <div key={folder}>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed((current) => {
                      const next = new Set(current);
                      if (next.has(folder)) next.delete(folder);
                      else next.add(folder);
                      return next;
                    })
                  }
                  className="flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12px] text-zinc-600 hover:bg-black/[0.03]"
                  style={{ paddingLeft: 8 + depth * 12 }}
                >
                  <span className="w-3 text-[10px] text-zinc-400">{isCollapsed ? "▸" : "▾"}</span>
                  <FolderIcon size={12} className="shrink-0 text-zinc-400" />
                  <span className="truncate">{folder.split("/").at(-1)}</span>
                </button>
                {!isCollapsed
                  ? children.map((file) => (
                      <FileRow
                        key={artifactKey(file)}
                        file={file}
                        active={artifactKey(file) === activeKey}
                        depth={depth + 1}
                        onSelect={() => setSelectedKey(artifactKey(file))}
                      />
                    ))
                  : null}
              </div>
            );
          })}
          {filtered
            .filter((file) => !file.path.includes("/"))
            .map((file) => (
              <FileRow
                key={artifactKey(file)}
                file={file}
                active={artifactKey(file) === activeKey}
                depth={0}
                onSelect={() => setSelectedKey(artifactKey(file))}
              />
            ))}
          {filtered.length === 0 ? (
            <p className="px-3 py-6 text-center text-[12px] leading-5 text-zinc-400">
              {query ? "没有匹配的文件" : "工作区里没有可展示的文件"}
            </p>
          ) : null}
        </div>
      </div>
      {activeFile ? (
        <MarkdownPane botId={botId} file={activeFile} onSaved={onSaved} />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-[12px] text-zinc-400">
          选择左侧文件查看或编辑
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
function FileTabPane({
  files,
  path,
}: {
  files: ArtifactRef[];
  path: string;
}) {
  const file = files.find((entry) => entry.path === path);
  const [zoom, setZoom] = useState(1);
  const [wrap, setWrap] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const kind = file ? artifactKind(file) : null;
  const renderer = kind ? artifactRenderers[kind] : null;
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
        产物已不存在于当前对话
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-black/[0.06] px-3">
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
  tree,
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
  reservedWidth = 0,
}: {
  botId: string;
  files: ArtifactRef[];
  tree: WorkspaceTreeView | null;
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
  reservedWidth?: number;
}) {
  const [width, setWidth] = useState<number>(() => readWidth(reservedWidth));
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  const reservedRef = useRef(reservedWidth);
  widthRef.current = width;
  reservedRef.current = reservedWidth;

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
      persistWidth(next);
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
      className="relative flex h-full shrink-0 flex-col border-l border-black/[0.08] bg-white"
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

      <div className="min-h-0 flex-1 overflow-hidden">
        {activeTab?.kind === "review" ? <ReviewPane botId={botId} onReview={onReview} /> : null}
        {activeTab?.kind === "browser" ? <BrowserPlaceholder onOpen={onOpenBrowser} /> : null}
        {activeTab?.kind === "files" ? (
          <FileManagerPane botId={botId} tree={tree} onSaved={onSaved} />
        ) : null}
        {activeTab?.kind === "file" && activeTab.path ? (
          <FileTabPane files={files} path={activeTab.path} />
        ) : null}
        {activeTab?.kind === "new" ? (
          <WorkPanelEmpty onOpen={onOpenTab} files={files} onOpenFile={onOpenFile} />
        ) : null}
        {!activeTab ? <WorkPanelEmpty onOpen={onOpenTab} files={files} onOpenFile={onOpenFile} /> : null}
      </div>
    </section>
  );
}
