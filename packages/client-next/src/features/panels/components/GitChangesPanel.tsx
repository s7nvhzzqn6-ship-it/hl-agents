import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  ChevronsDownUp,
  Columns2,
  FileText,
  GitBranch,
  RefreshCw,
  Rows3,
  WrapText,
} from "lucide-react";
import type { WorkspaceGitDiffView, WorkspaceGitStatusView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Badge, ErrorState, IconButton, LoadingState } from "../../../ui/kit/index.ts";
import { errorMessage } from "../types.ts";

// Keep @codemirror/merge out of the main bundle; it loads only when a diff
// is selected for the main diff pane.
const WorkspaceDiffViewer = lazy(() => import("./WorkspaceDiffViewer.tsx"));

const MARK_LABEL: Record<string, string> = {
  M: "修改",
  A: "新增",
  D: "删除",
  R: "重命名",
  "?": "未跟踪",
};

type DiffMode = "split" | "unified";

/**
 * Whether the structured sides are complete enough to render with MergeView.
 * Binary files, errored diffs, and diffs without both complete sides fall back
 * to the patch renderer.
 */
export function isMergeableDiff(
  diff: WorkspaceGitDiffView | null,
): diff is WorkspaceGitDiffView & { original: string; modified: string } {
  return (
    diff !== null &&
    !diff.binary &&
    !diff.error &&
    typeof diff.original === "string" &&
    typeof diff.modified === "string"
  );
}

function diffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]";
  }
  if (line.startsWith("@@")) return "text-[var(--link)]";
  return "text-[var(--text-2)]";
}

function DiffToolbarButton({
  pressed,
  title,
  onClick,
  icon,
  children,
}: {
  pressed?: boolean;
  title: string;
  onClick: () => void;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={pressed}
      onClick={onClick}
      className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
        pressed
          ? "border-[color-mix(in_srgb,var(--accent)_55%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--text-1)]"
          : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
      }`}
    >
      <span className="shrink-0">{icon}</span>
      {children}
    </button>
  );
}

function DiffModeToggle({
  mode,
  onChange,
  onlyChanges,
  onToggleOnlyChanges,
  wrap,
  onToggleWrap,
  onRefresh,
  refreshing,
}: {
  mode: DiffMode;
  onChange: (mode: DiffMode) => void;
  onlyChanges: boolean;
  onToggleOnlyChanges: () => void;
  wrap: boolean;
  onToggleWrap: () => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-1.5">
      <div className="flex min-w-0 items-center gap-2.5 text-[11px] text-[var(--text-3)]">
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-[color-mix(in_srgb,var(--danger)_26%,transparent)]" />
          修改前
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-[color-mix(in_srgb,var(--success)_26%,transparent)]" />
          修改后
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <DiffToolbarButton
          pressed={onlyChanges}
          title={onlyChanges ? "当前只显示修改附近内容，点击展开全部" : "折叠未修改的代码，只显示修改附近内容"}
          onClick={onToggleOnlyChanges}
          icon={<ChevronsDownUp size={12} />}
        >
          只看修改
        </DiffToolbarButton>
        <DiffToolbarButton
          pressed={wrap}
          title="长行自动换行"
          onClick={onToggleWrap}
          icon={<WrapText size={12} />}
        >
          自动换行
        </DiffToolbarButton>
        <span className="mx-0.5 h-4 w-px bg-[var(--hairline)]" />
        <div
          role="group"
          aria-label="差异视图模式"
          className="flex shrink-0 items-center gap-0.5 rounded-md bg-[var(--surface-3)] p-0.5"
        >
          <DiffToolbarButton
            pressed={mode === "split"}
            title="左右并排对比修改前与修改后"
            onClick={() => onChange("split")}
            icon={<Columns2 size={12} />}
          >
            并排
          </DiffToolbarButton>
          <DiffToolbarButton
            pressed={mode === "unified"}
            title="在单个编辑器内统一显示差异"
            onClick={() => onChange("unified")}
            icon={<Rows3 size={12} />}
          >
            统一
          </DiffToolbarButton>
        </div>
        <IconButton label="刷新差异" size="sm" onClick={onRefresh} disabled={refreshing}>
          <RefreshCw size={12} className={refreshing ? "animate-spin" : undefined} />
        </IconButton>
      </div>
    </div>
  );
}

function DiffNote({ children }: { children: string }) {
  return (
    <div className="border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-1.5 text-[11.5px] leading-4 text-[var(--text-2)]">
      {children}
    </div>
  );
}

function DiffPatch({ patch }: { patch: string }) {
  return (
    <pre className="thin-scroll min-h-0 flex-1 overflow-auto px-3 py-3 font-mono text-[12px] leading-5">
      {patch.split("\n").map((line, index) => (
        <div key={index} className={`whitespace-pre-wrap break-words rounded px-1 ${diffLineClass(line)}`}>
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

/** 左侧 Git 改动列表：只负责浏览与选中文件，不在这里内嵌差异视图。 */
export function GitChangesPanel({
  git,
  gitError,
  loading,
  onRefresh,
  selectedPath,
  onSelect,
}: {
  git: WorkspaceGitStatusView | null;
  gitError: string | null;
  loading: boolean;
  onRefresh: () => void;
  selectedPath: string | null;
  onSelect: (path: string) => void;
}) {
  if (loading && !git) return <LoadingState label="正在读取 Git 状态…" />;
  if (gitError && !git) {
    return <ErrorState title="无法读取 Git 状态" message={gitError} onRetry={onRefresh} className="m-3" />;
  }

  const changes = git?.changes ?? [];
  const added = changes.reduce((sum, item) => sum + item.added, 0);
  const removed = changes.reduce((sum, item) => sum + item.removed, 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <GitBranch size={13} className="shrink-0 text-[var(--text-3)]" />
        {git?.available ? (
          <>
            <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--text-2)]">{git.branch}</span>
            <Badge tone="neutral">{changes.length} 个改动</Badge>
            <span className="text-[11px] tabular-nums text-[var(--success)]">+{added}</span>
            <span className="text-[11px] tabular-nums text-[var(--danger)]">−{removed}</span>
          </>
        ) : (
          <span className="text-[11.5px] text-[var(--text-3)]">非 Git 工作区</span>
        )}
        <IconButton label="刷新 Git 状态" size="sm" onClick={onRefresh} className="ml-auto">
          <RefreshCw size={13} />
        </IconButton>
      </div>
      {gitError ? (
        <div className="shrink-0 border-b border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--danger)]">
          {gitError}
        </div>
      ) : null}
      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {changes.length === 0 ? (
          <div className="px-3 py-10 text-center text-[12px] text-[var(--text-3)]">
            {git?.available ? "工作区没有未提交的改动" : "当前工作区不是 Git 仓库"}
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {changes.map((change) => {
              const selected = selectedPath === change.path;
              return (
                <button
                  key={change.path}
                  type="button"
                  onClick={() => onSelect(change.path)}
                  title={change.path}
                  aria-current={selected ? "true" : undefined}
                  className={`flex w-full min-w-0 items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-[12px] transition ${
                    selected
                      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)]"
                      : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]"
                  }`}
                >
                  <ChevronRight
                    size={12}
                    className={`shrink-0 transition-transform ${selected ? "rotate-90 text-[var(--text-2)]" : "text-[var(--text-3)]"}`}
                  />
                  <Badge tone={change.mark === "D" ? "danger" : change.mark === "A" ? "success" : "neutral"}>
                    {MARK_LABEL[change.mark] ?? change.mark}
                  </Badge>
                  <span
                    className={`min-w-0 flex-1 truncate ${selected ? "text-[var(--text-1)]" : "text-[var(--text-1)]"}`}
                  >
                    {change.path}
                  </span>
                  <span className="shrink-0 tabular-nums text-[11px] text-[var(--success)]">+{change.added}</span>
                  <span className="shrink-0 tabular-nums text-[11px] text-[var(--danger)]">−{change.removed}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** 右侧主区域的完整差异视图：占满剩余空间，加载并渲染 MergeView / 补丁。 */
export function GitDiffPane({
  botId,
  path,
  mark,
  added,
  removed,
}: {
  botId: string;
  path: string;
  mark?: string;
  added?: number;
  removed?: number;
}) {
  const [diff, setDiff] = useState<WorkspaceGitDiffView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<DiffMode>("split");
  const [onlyChanges, setOnlyChanges] = useState(true);
  const [wrap, setWrap] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    let cancelled = false;
    void api
      .workspaceGitDiff(botId, path)
      .then((result) => {
        if (cancelled || seq !== seqRef.current) return;
        setDiff(result);
        if (result.error) setError(result.error);
      })
      .catch((caught) => {
        if (cancelled || seq !== seqRef.current) return;
        setError(errorMessage(caught));
      })
      .finally(() => {
        if (cancelled || seq !== seqRef.current) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, path, reloadToken]);

  const mergeable = isMergeableDiff(diff);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-1)]" data-testid="git-diff-pane">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <FileText size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-1)]">
          {path}
        </span>
        {mark ? (
          <Badge tone={mark === "D" ? "danger" : mark === "A" ? "success" : "neutral"}>
            {MARK_LABEL[mark] ?? mark}
          </Badge>
        ) : null}
        {added !== undefined ? (
          <span className="shrink-0 tabular-nums text-[11px] text-[var(--success)]">+{added}</span>
        ) : null}
        {removed !== undefined ? (
          <span className="shrink-0 tabular-nums text-[11px] text-[var(--danger)]">−{removed}</span>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading ? (
          <LoadingState label="正在读取 diff…" className="h-full" />
        ) : !diff ? (
          <div className="px-4 py-6 text-center text-[12px] text-[var(--danger)]">
            {error ?? "无法读取差异"}
          </div>
        ) : mergeable ? (
          <>
            {diff.truncated ? (
              <DiffNote>差异内容过长，部分内容已截断；以下为可用文本的差异视图。</DiffNote>
            ) : null}
            <DiffModeToggle
              mode={mode}
              onChange={setMode}
              onlyChanges={onlyChanges}
              onToggleOnlyChanges={() => setOnlyChanges((value) => !value)}
              wrap={wrap}
              onToggleWrap={() => setWrap((value) => !value)}
              refreshing={loading}
              onRefresh={() => {
                setError(null);
                setLoading(true);
                setReloadToken((value) => value + 1);
              }}
            />
            <Suspense
              fallback={
                <div className="px-3 py-6 text-center text-[12px] text-[var(--text-3)]">
                  正在加载差异视图…
                </div>
              }
            >
              <WorkspaceDiffViewer
                path={diff.path || path}
                original={diff.original}
                modified={diff.modified}
                inline={mode === "unified"}
                collapseUnchanged={onlyChanges}
                wrap={wrap}
                className="hl-diff-viewer-fill"
              />
            </Suspense>
          </>
        ) : (
          <>
            {diff.binary ? (
              <DiffNote>二进制文件，无法显示文本差异视图，仅显示补丁摘要。</DiffNote>
            ) : diff.error ? (
              <DiffNote>{`无法加载完整差异视图：${diff.error}`}</DiffNote>
            ) : diff.truncated ? (
              <DiffNote>diff 过长已截断，且未提供完整文件内容，仅显示补丁。</DiffNote>
            ) : (
              <DiffNote>未提供完整文件内容，仅显示补丁。</DiffNote>
            )}
            {diff.patch ? (
              <DiffPatch patch={diff.patch} />
            ) : (
              <div className="px-4 py-6 text-center text-[12px] text-[var(--text-3)]">
                {diff.truncated ? "diff 过长已截断" : "（无 diff 内容）"}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
