import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { resolveWorkspacePath, runtimeWorkspace } from "@hl/harness";
import { gitDiff, gitStatus } from "@hl/code-agents";
import type {
  WorkspaceGitDiffView,
  WorkspaceGitStatusView,
  WorkspaceTreeView,
  WorkspaceEnvironment,
} from "@hl/protocol";
import { HttpError } from "./errors.ts";

const MAX_FILES = 2000;
const MAX_DEPTH = 12;
/** 与 harness workspace_search 一致：跳过版本控制与依赖目录，避免把 node_modules 塞进面板 */
const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".hl",
  "dist",
  "build",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
]);

interface Ctx {
  ensureState(botId: string): Promise<{
    profile: { workspace: string; workspaceEnv?: WorkspaceEnvironment };
  }>;
}

/** 校验审阅请求的文件路径，只允许工作区内的相对路径 */
async function safeRelativePath(workspace: string, rawPath: string): Promise<string> {
  const rel = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!rel) throw new HttpError(422, "INVALID_INPUT", "path is required");
  try {
    const resolved = await resolveWorkspacePath(workspace, rel, {});
    return resolved.relative;
  } catch {
    throw new HttpError(403, "FORBIDDEN", "path escapes workspace");
  }
}

/** 拿到 Bot 工作区在宿主侧的真实路径，并做一次 realpath 防逃逸校验 */
async function workspaceRoot(ctx: Ctx, botId: string): Promise<string> {
  const state = await ctx.ensureState(botId);
  const base = runtimeWorkspace(
    state.profile.workspace,
    state.profile.workspaceEnv ?? "windows",
  );
  const resolved = await realpath(base).catch(() => {
    throw new HttpError(404, "WORKSPACE_NOT_FOUND", "工作区目录不存在");
  });
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new HttpError(404, "WORKSPACE_NOT_FOUND", "工作区目录不存在");
  }
  return resolved;
}

/** 工作面板：递归列出工作区文件 + 真实 Git 状态。 */
export const workspaceApi = {
  async workspaceTree(this: Ctx, botId: string): Promise<WorkspaceTreeView> {
    const root = await workspaceRoot(this, botId);
    const files: WorkspaceTreeView["files"] = [];
    let truncated = false;

    async function walk(dir: string, relative: string, depth: number): Promise<void> {
      if (truncated || depth > MAX_DEPTH) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) return;
        if (entry.isSymbolicLink()) continue;
        const rel = relative ? relative + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          await walk(path.join(dir, entry.name), rel, depth + 1);
        } else if (entry.isFile()) {
          if (entry.name.startsWith(".")) continue;
          const info = await stat(path.join(dir, entry.name)).catch(() => null);
          files.push({
            path: rel,
            name: entry.name,
            size: info?.size ?? 0,
          });
          if (files.length >= MAX_FILES) truncated = true;
        }
      }
    }

    await walk(root, "", 0);
    return {
      root: path.basename(root),
      files,
      truncated,
    };
  },

  async workspaceGitStatus(this: Ctx, botId: string): Promise<WorkspaceGitStatusView> {
    const root = await workspaceRoot(this, botId);
    const result = await gitStatus(root);
    if (!result) return { available: false, branch: "—", changes: [] };
    return {
      available: true,
      branch: result.branch,
      changes: result.changes,
    };
  },

  async workspaceGitDiff(this: Ctx, botId: string, rawPath: string): Promise<WorkspaceGitDiffView> {
    const state = await this.ensureState(botId);
    const workspace = runtimeWorkspace(
      state.profile.workspace,
      state.profile.workspaceEnv ?? "windows",
    );
    const rel = await safeRelativePath(workspace, rawPath);
    const result = await gitDiff(workspace, rel);
    if (!result) {
      return { path: rel, patch: "", truncated: false, error: "工作区不是 Git 仓库" };
    }
    return { path: rel, patch: result.patch, truncated: result.truncated };
  },
};

export type WorkspaceApi = {
  [K in keyof typeof workspaceApi]: (...args: Parameters<(typeof workspaceApi)[K]>) => ReturnType<(typeof workspaceApi)[K]>;
};
