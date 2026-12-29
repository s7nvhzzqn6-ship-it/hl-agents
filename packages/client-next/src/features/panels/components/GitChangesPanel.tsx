import { useEffect, useRef, useState } from "react";
import { ChevronDown, GitBranch, RefreshCw } from "lucide-react";
import type { WorkspaceGitDiffView, WorkspaceGitStatusView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Badge, ErrorState, IconButton, LoadingState } from "../../../ui/kit/index.ts";
import { errorMessage } from "../types.ts";

const MARK_LABEL: Record<string, string> = {
  M: "修改",
  A: "新增",
  D: "删除",
  R: "重命名",
  "?": "未跟踪",
};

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

export function GitChangesPanel({
  botId,
  git,
  gitError,
  loading,
  onRefresh,
}: {
  botId: string;
  git: WorkspaceGitStatusView | null;
  gitError: string | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceGitDiffView | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    setExpanded(null);
    setDiff(null);
    setDiffError(null);
    seqRef.current += 1;
  }, [botId]);

  async function toggleDiff(path: string): Promise<void> {
    if (expanded === path) {
      seqRef.current += 1;
      setExpanded(null);
      setDiff(null);
      setDiffError(null);
      return;
    }
    const seq = ++seqRef.current;
    setExpanded(path);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(true);
    try {
      const result = await api.workspaceGitDiff(botId, path);
      if (seq !== seqRef.current) return;
      setDiff(result);
      if (result.error) setDiffError(result.error);
    } catch (caught) {
      if (seq === seqRef.current) setDiffError(errorMessage(caught));
    } finally {
      if (seq === seqRef.current) setDiffLoading(false);
    }
  }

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
          <div className="flex flex-col gap-1.5">
            {changes.map((change) => {
              const open = expanded === change.path;
              return (
                <div key={change.path} className="overflow-hidden rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)]">
                  <button
                    type="button"
                    onClick={() => void toggleDiff(change.path)}
                    title={change.path}
                    className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-[12px] transition hover:bg-[var(--surface-2)]"
                  >
                    <ChevronDown
                      size={12}
                      className={`shrink-0 text-[var(--text-3)] transition-transform ${open ? "" : "-rotate-90"}`}
                    />
                    <Badge tone={change.mark === "D" ? "danger" : change.mark === "A" ? "success" : "neutral"}>
                      {MARK_LABEL[change.mark] ?? change.mark}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-[var(--text-1)]">{change.path}</span>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--success)]">+{change.added}</span>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--danger)]">−{change.removed}</span>
                  </button>
                  {open ? (
                    <div className="border-t border-[var(--hairline)]">
                      {diffLoading ? (
                        <div className="px-3 py-3 text-center text-[11.5px] text-[var(--text-3)]">正在读取 diff…</div>
                      ) : diffError ? (
                        <div className="px-3 py-2 text-[11.5px] text-[var(--danger)]">{diffError}</div>
                      ) : diff && diff.patch ? (
                        <pre className="thin-scroll max-h-[320px] overflow-auto px-2 py-2 font-mono text-[11px] leading-4">
                          {diff.patch.split("\n").map((line, index) => (
                            <div key={index} className={`whitespace-pre-wrap break-words rounded px-1 ${diffLineClass(line)}`}>
                              {line || " "}
                            </div>
                          ))}
                        </pre>
                      ) : (
                        <div className="px-3 py-3 text-center text-[11.5px] text-[var(--text-3)]">
                          {diff?.truncated ? "diff 过长已截断" : "（无 diff 内容）"}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
