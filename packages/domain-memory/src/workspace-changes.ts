import type { TurnChangeFileView, TurnChangeView } from "@hl/contracts";

/** 工作区在某一时刻的改动快照；来自 git status --porcelain + numstat */
export interface WorkspaceChangeEntry {
  path: string;
  mark: "M" | "A" | "D" | "R" | "?";
  added: number;
  removed: number;
}

const MAX_FILES = 60;

/**
 * 用「本轮开始前」与「本轮结束后」的 git 状态差分出本轮改动。
 *
 * 只做集合与行数差分，不跑额外 diff：
 * - 开始前不存在的文件 → added
 * - 前后都存在但状态标记或行数变化 → modified
 * - 开始前存在、结束后消失 → deleted
 *
 * 工作区不是 Git 仓库（快照为 null）时返回 undefined，不伪造结论。
 */
export function diffWorkspaceChanges(
  before: readonly WorkspaceChangeEntry[] | null,
  after: readonly WorkspaceChangeEntry[] | null,
): TurnChangeView | undefined {
  if (!before || !after) return undefined;
  const previous = new Map(before.map((entry) => [entry.path, entry]));
  const current = new Map(after.map((entry) => [entry.path, entry]));
  const files: TurnChangeFileView[] = [];
  let added = 0;
  let removed = 0;

  for (const entry of after) {
    const old = previous.get(entry.path);
    if (!old) {
      files.push({ path: entry.path, status: "added", added: entry.added, removed: entry.removed });
      added += entry.added;
      removed += entry.removed;
      continue;
    }
    const changed =
      old.mark !== entry.mark || old.added !== entry.added || old.removed !== entry.removed;
    if (!changed) continue;
    // 同一文件本轮之前已有未提交改动时，只能取行数增量；取不到就记 0，
    // 但文件仍列出来，保证「改了哪些文件」这一事实不丢。
    const addedDelta = Math.max(0, entry.added - old.added);
    const removedDelta = Math.max(0, entry.removed - old.removed);
    files.push({ path: entry.path, status: "modified", added: addedDelta, removed: removedDelta });
    added += addedDelta;
    removed += removedDelta;
  }

  for (const entry of before) {
    if (current.has(entry.path)) continue;
    files.push({ path: entry.path, status: "deleted", added: 0, removed: entry.removed });
    removed += entry.removed;
  }

  if (files.length === 0) return { files: [], added: 0, removed: 0 };
  files.sort((a, b) => a.path.localeCompare(b.path));
  const truncated = files.length > MAX_FILES;
  return {
    files: truncated ? files.slice(0, MAX_FILES) : files,
    added,
    removed,
    ...(truncated ? { truncated: true } : {}),
  };
}
