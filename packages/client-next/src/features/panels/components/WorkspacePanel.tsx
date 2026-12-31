import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import type { WorkspaceEntryView, WorkspaceTreeView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Badge, Button, ErrorState, IconButton, LoadingState } from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { useWorkspaceTree } from "../hooks/use-workspace.ts";
import { baseName, errorMessage, formatBytes } from "../types.ts";
import { GitChangesPanel, GitDiffPane } from "./GitChangesPanel.tsx";
import { WorkspaceFileViewer, type ViewerFile } from "./WorkspaceFileViewer.tsx";

const TEXT_UPLOAD_EXT = new Set([
  "txt", "md", "markdown", "json", "jsonl", "csv", "tsv", "log", "yml", "yaml",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "html", "htm", "xml",
  "svg", "py", "sh", "bash", "ps1", "sql", "toml", "ini", "env", "conf", "go",
  "rs", "java", "c", "h", "cpp", "hpp", "rb", "php",
]);

function canUploadAsText(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (/^application\/(json|javascript|xml|x-yaml|yaml)/i.test(file.type)) return true;
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot >= 0 && TEXT_UPLOAD_EXT.has(name.slice(dot + 1));
}

function TreeRows({
  botId,
  dirPath,
  depth,
  controller,
  activePath,
  onOpenFile,
}: {
  botId: string;
  dirPath: string;
  depth: number;
  controller: ReturnType<typeof useWorkspaceTree>;
  activePath: string | null;
  onOpenFile: (entry: WorkspaceEntryView) => void;
}) {
  const view: WorkspaceTreeView | null | undefined = controller.dirs[dirPath];
  const indent = { paddingLeft: 10 + depth * 14 };

  if (view === undefined) {
    if (dirPath !== "") {
      return (
        <div style={indent} className="flex h-7 items-center gap-1.5 pr-2 text-[11.5px] text-[var(--text-3)]">
          加载中…
        </div>
      );
    }
    return <LoadingState label="正在读取工作区…" className="py-6" />;
  }
  if (view === null) {
    return (
      <button
        type="button"
        style={indent}
        onClick={() => void controller.loadDir(dirPath)}
        className="flex h-7 w-full items-center pr-2 text-left text-[11.5px] text-[var(--danger)] hover:bg-[var(--surface-2)]"
      >
        无法读取目录，点击重试
      </button>
    );
  }
  if (view.entries.length === 0) {
    return (
      <div style={indent} className="flex h-7 items-center pr-2 text-[11.5px] text-[var(--text-3)]">
        空目录
      </div>
    );
  }
  return (
    <>
      {view.entries.map((entry) => {
        if (entry.kind === "dir") {
          const open = controller.expanded.has(entry.path);
          return (
            <div key={entry.path}>
              <button
                type="button"
                style={indent}
                onClick={() => controller.toggleDir(entry.path)}
                onMouseEnter={() => api.prefetchWorkspaceTree(botId, entry.path)}
                title={entry.path}
                className="flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
              >
                <span className="w-2.5 shrink-0 text-[10px] text-[var(--text-3)]">{open ? "▾" : "▸"}</span>
                {open ? (
                  <FolderOpen size={13} className="shrink-0 text-[var(--text-3)]" />
                ) : (
                  <Folder size={13} className="shrink-0 text-[var(--text-3)]" />
                )}
                <span className="truncate">{entry.name}</span>
              </button>
              {open ? (
                <TreeRows
                  botId={botId}
                  dirPath={entry.path}
                  depth={depth + 1}
                  controller={controller}
                  activePath={activePath}
                  onOpenFile={onOpenFile}
                />
              ) : null}
            </div>
          );
        }
        const active = activePath === entry.path;
        return (
          <button
            key={entry.path}
            type="button"
            style={indent}
            onClick={() => onOpenFile(entry)}
            onMouseEnter={() => api.prefetchWorkspaceText(botId, entry.path)}
            title={entry.path}
            className={`flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12px] transition ${
              active
                ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)]"
                : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            }`}
          >
            <span className="w-2.5 shrink-0" />
            <FileText size={12} className="shrink-0 text-[var(--text-3)]" />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {entry.size !== undefined ? (
              <span className="shrink-0 text-[10px] text-[var(--text-3)]">{formatBytes(entry.size)}</span>
            ) : null}
          </button>
        );
      })}
      {view.truncated ? (
        <div style={{ ...indent, paddingLeft: indent.paddingLeft + 16 }} className="flex h-7 items-center text-[11px] text-[var(--text-3)]">
          仅显示前 500 项
        </div>
      ) : null}
    </>
  );
}

const WORKSPACE_SIDEBAR_WIDTH_KEY = "hl.workspace.sidebarWidth";
const DEFAULT_SIDEBAR_WIDTH = 280;

function readSidebarWidth(): number {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_WIDTH;
  try {
    const raw = Number(window.localStorage.getItem(WORKSPACE_SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 150 && raw <= 760) return raw;
  } catch {
    // 本地存储不可用时使用默认宽度
  }
  return DEFAULT_SIDEBAR_WIDTH;
}

export function WorkspacePanel({
  botId,
  initialPath,
  path,
  onSaved,
}: {
  botId: string;
  initialPath?: string;
  path?: string;
  onSaved?: () => void;
}) {
  const controller = useWorkspaceTree(botId);
  const [sidebarTab, setSidebarTab] = useState<"files" | "git">("files");
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [sidebarDragging, setSidebarDragging] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sidebarDragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [activeFile, setActiveFile] = useState<ViewerFile | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [pendingFile, setPendingFile] = useState<ViewerFile | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const dirtyRef = useRef(false);
  const activePathRef = useRef<string | null>(null);
  activePathRef.current = activeFile?.path ?? null;
  const previousBotRef = useRef(botId);
  const seededPath = initialPath ?? path ?? null;

  function handleDirtyChange(next: boolean): void {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    setDirty(next);
  }

  useEffect(() => {
    if (!botId || !seededPath) {
      setActiveFile(null);
      setPendingFile(null);
      return;
    }
    if (activePathRef.current === seededPath) return;
    const next: ViewerFile = { path: seededPath, name: baseName(seededPath) };
    if (dirtyRef.current) {
      setPendingFile(next);
      return;
    }
    setActiveFile(next);
  }, [botId, seededPath]);

  useEffect(() => {
    if (previousBotRef.current === botId) return;
    previousBotRef.current = botId;
    setActiveFile(null);
    setPendingFile(null);
    setUploadError(null);
    setSidebarTab("files");
    setActiveDiffPath(null);
    handleDirtyChange(false);
  }, [botId]);

  const gitChanges = controller.git?.available ? controller.git.changes : [];
  const changesCount = gitChanges.length;
  const searchMode = controller.query.trim().length > 0;

  // Git 改动页右侧始终展示选中的改动；选中项失效时自动回落到第一项，不额外存一份状态
  const selectedDiffPath =
    sidebarTab === "git"
      ? activeDiffPath && gitChanges.some((change) => change.path === activeDiffPath)
        ? activeDiffPath
        : gitChanges[0]?.path ?? null
      : null;
  const activeChange = selectedDiffPath
    ? gitChanges.find((change) => change.path === selectedDiffPath) ?? null
    : null;
  const showDiff = selectedDiffPath !== null && activeChange !== null;

  async function handleUpload(file: File | undefined): Promise<void> {
    if (!file) return;
    setUploadError(null);
    if (!canUploadAsText(file)) {
      setUploadError("仅支持导入文本类文件（代码、配置、Markdown 等）");
      return;
    }
    setUploading(true);
    try {
      const content = await file.text();
      await api.importWorkspaceFile(botId, file.name, content);
      controller.refreshAll();
    } catch (caught) {
      setUploadError(errorMessage(caught));
    } finally {
      setUploading(false);
    }
  }

  function openEntry(entry: WorkspaceEntryView | { path: string; name: string; size?: number }): void {
    if (!botId) return;
    if (activeFile?.path === entry.path) {
      setActiveDiffPath(null);
      return;
    }
    const file: ViewerFile = { path: entry.path, name: baseName(entry.path), size: entry.size };
    if (dirty || dirtyRef.current) {
      setPendingFile(file);
      return;
    }
    setActiveDiffPath(null);
    api.prefetchWorkspaceText(botId, entry.path);
    setActiveFile(file);
  }

  function confirmDiscardPending(): void {
    const next = pendingFile;
    setPendingFile(null);
    if (!next) return;
    handleDirtyChange(false);
    api.prefetchWorkspaceText(botId, next.path);
    setActiveFile(next);
  }

  function clampSidebarWidth(value: number): number {
    const total = rootRef.current?.getBoundingClientRect().width ?? 1200;
    const min = Math.min(150, Math.floor(total * 0.3));
    const max = Math.max(min + 60, Math.min(760, total - 220));
    return Math.round(Math.min(max, Math.max(min, value)));
  }

  function beginSidebarDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarDragRef.current = { startX: event.clientX, startWidth: sidebarWidth };
    setSidebarDragging(true);
  }

  function moveSidebarDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = sidebarDragRef.current;
    if (!drag) return;
    const next = clampSidebarWidth(drag.startWidth + event.clientX - drag.startX);
    setSidebarWidth(next);
    try {
      window.localStorage.setItem(WORKSPACE_SIDEBAR_WIDTH_KEY, String(next));
    } catch {
      // 忽略持久化失败
    }
  }

  function endSidebarDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!sidebarDragRef.current) return;
    sidebarDragRef.current = null;
    setSidebarDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略已释放的捕获
    }
  }

  function resetSidebarWidth(): void {
    sidebarDragRef.current = null;
    setSidebarDragging(false);
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    try {
      window.localStorage.removeItem(WORKSPACE_SIDEBAR_WIDTH_KEY);
    } catch {
      // 忽略清理失败
    }
  }

  if (!botId) {
    return <ErrorState title="未选择 Bot" message="请先选择或创建一个 Bot 后再查看工作区。" className="m-4" />;
  }

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 w-full bg-[var(--surface-1)] text-[var(--text-1)]"
    >
      <div style={{ width: sidebarWidth }} className="flex min-w-0 shrink-0 flex-col">
        <div className="shrink-0 border-b border-[var(--hairline)] px-3 py-2">
          <div className="flex items-center gap-1.5">
            <Folder size={14} className="shrink-0 text-[var(--text-3)]" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold" title={controller.rootName || botId}>
              {controller.rootName || botId}
            </span>
            <IconButton label="刷新工作区" size="sm" onClick={controller.refreshAll}>
              <RefreshCw size={13} />
            </IconButton>
            <IconButton
              label="上传文本文件"
              size="sm"
              onClick={() => uploadRef.current?.click()}
              disabled={uploading}
            >
              {uploading ? <span className="text-[10px]">…</span> : <Upload size={13} />}
            </IconButton>
            <input
              ref={uploadRef}
              type="file"
              className="hidden"
              aria-label="选择要导入工作区的文件"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                void handleUpload(file);
              }}
            />
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
            {controller.gitLoading ? (
              <span>正在读取 Git 状态…</span>
            ) : controller.gitError ? (
              <span title={controller.gitError}>Git 状态不可用</span>
            ) : controller.git?.available ? (
              <>
                <GitBranch size={11} className="shrink-0" />
                <span className="truncate font-mono">{controller.git.branch}</span>
                <Badge tone={changesCount > 0 ? "warning" : "neutral"}>{changesCount} 个改动</Badge>
              </>
            ) : (
              <span>非 Git 工作区</span>
            )}
          </div>
          <div className="relative mt-2">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
            <input
              value={controller.query}
              onChange={(event) => controller.setQuery(event.target.value)}
              placeholder="搜索文件名…"
              aria-label="搜索工作区文件名"
              className="h-7 w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-2)] pl-6 pr-6 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] outline-none focus:border-[var(--focus)]"
            />
            {controller.query ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => controller.setQuery("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-3)] hover:text-[var(--text-1)]"
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
          {uploadError ? <p className="mt-1.5 text-[11px] leading-4 text-[var(--danger)]">{uploadError}</p> : null}
          {controller.listError ? (
            <p className="mt-1.5 break-words text-[11px] leading-4 text-[var(--danger)]">{controller.listError}</p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--hairline)] px-2 py-1">
          <button
            type="button"
            onClick={() => setSidebarTab("files")}
            className={`rounded-md px-2 py-1 text-[11.5px] font-medium transition ${
              sidebarTab === "files"
                ? "bg-[var(--surface-2)] text-[var(--text-1)]"
                : "text-[var(--text-3)] hover:text-[var(--text-1)]"
            }`}
          >
            文件
          </button>
          <button
            type="button"
            onClick={() => setSidebarTab("git")}
            className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition ${
              sidebarTab === "git"
                ? "bg-[var(--surface-2)] text-[var(--text-1)]"
                : "text-[var(--text-3)] hover:text-[var(--text-1)]"
            }`}
          >
            Git 改动
            {changesCount > 0 ? <Badge tone="warning">{changesCount}</Badge> : null}
          </button>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto py-1">
          {sidebarTab === "git" ? (
            <GitChangesPanel
              git={controller.git}
              gitError={controller.gitError}
              loading={controller.gitLoading}
              onRefresh={controller.refreshGit}
              selectedPath={selectedDiffPath}
              onSelect={setActiveDiffPath}
            />
          ) : searchMode ? (
            <div>
              <p className="px-3 py-1.5 text-[11px] text-[var(--text-3)]">
                {controller.searching
                  ? "搜索中…"
                  : controller.searchError
                    ? `搜索失败：${controller.searchError}`
                    : `找到 ${controller.searchResults.length} 个文件${controller.searchTruncated ? "（已截断）" : ""}`}
              </p>
              {controller.searchResults.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => openEntry(entry)}
                  title={entry.path}
                  className={`flex h-8 w-full items-center gap-2 px-3 text-left text-[12px] transition ${
                    activeFile?.path === entry.path
                      ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)]"
                      : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                  }`}
                >
                  <FileText size={12} className="shrink-0 text-[var(--text-3)]" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <span className="shrink-0 text-[10px] text-[var(--text-3)]">{entry.path}</span>
                </button>
              ))}
            </div>
          ) : (
            <TreeRows
              botId={botId}
              dirPath=""
              depth={0}
              controller={controller}
              activePath={activeFile?.path ?? null}
              onOpenFile={openEntry}
            />
          )}
        </div>
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--text-3)]">
          <span>{controller.rootName ? `根目录：${controller.rootName}` : "工作区文件"}</span>
          <Button size="xs" variant="ghost" onClick={controller.refreshAll} loading={uploading}>
            刷新
          </Button>
        </div>
      </div>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整工作区侧栏宽度"
        title="拖动调整侧栏宽度，双击恢复默认"
        onPointerDown={beginSidebarDrag}
        onPointerMove={moveSidebarDrag}
        onPointerUp={endSidebarDrag}
        onPointerCancel={endSidebarDrag}
        onDoubleClick={resetSidebarWidth}
        className={`relative w-1.5 shrink-0 touch-none select-none cursor-col-resize ${
          sidebarDragging ? "bg-[color-mix(in_srgb,var(--accent)_22%,transparent)]" : ""
        }`}
      >
        <span
          className={`pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors ${
            sidebarDragging ? "bg-[var(--accent)]" : "bg-[var(--hairline)]"
          }`}
        />
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className={showDiff ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
          <WorkspaceFileViewer
            botId={botId}
            file={activeFile}
            onSaved={() => {
              controller.refreshGit();
              onSaved?.();
            }}
            onDirtyChange={handleDirtyChange}
          />
        </div>
        {showDiff && selectedDiffPath && activeChange ? (
          <GitDiffPane
            key={`${botId}:${selectedDiffPath}`}
            botId={botId}
            path={selectedDiffPath}
            mark={activeChange.mark}
            added={activeChange.added}
            removed={activeChange.removed}
          />
        ) : null}
      </div>

      <ConfirmDialog
        open={pendingFile !== null}
        onOpenChange={(open) => {
          if (!open) setPendingFile(null);
        }}
        title="放弃未保存的修改？"
        description={
          pendingFile
            ? `切换到 ${pendingFile.name ?? baseName(pendingFile.path)} 将丢弃当前尚未保存的修改。`
            : undefined
        }
        confirmLabel="放弃修改"
        destructive
        onConfirm={confirmDiscardPending}
      />
    </div>
  );
}
