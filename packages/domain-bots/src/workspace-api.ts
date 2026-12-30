import { gitDiff, gitStatus } from "@hl/code-agents";
import type { AgentRuntimeEnv } from "@hl/code-agents";
import { resolveWorkspacePath, type WorkspaceEnvironment, type WorkspaceFs } from "@hl/harness";
import type {
  TurnChangeView,
  WorkspaceGitDiffView,
  WorkspaceGitStatusView,
  WorkspaceInfoView,
  WorkspaceTreeView,
  WorkspaceSearchResultView,
} from "@hl/contracts";
import { diffWorkspaceChanges, type WorkspaceChangeEntry } from "@hl/domain-memory";
import { HttpError } from "@hl/contracts";

const MAX_ENTRIES = 500;
const MAX_SEARCH_RESULTS = 300;
const SEARCH_DEPTH = 12;
/** 搜索时的总扫描预算（目录数 + 文件数），防止浅而宽的目录树拖慢单次请求 */
const MAX_SEARCH_VISITS = 20_000;
/** 与 harness workspace_search 一致：跳过版本控制与依赖目录，避免把 node_modules 塞进面板 */
const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".hl",
  "dist",
  "build",
  "out",
  "release",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv",
]);

/** 不可在面板里浏览的二进制/打包产物；图片、PDF 等可预览类型保留 */
const SKIP_EXT = new Set([
  "dll", "exe", "so", "dylib", "pdb", "pak", "bin", "dat", "node", "wasm",
  "zip", "tar", "gz", "7z", "rar", "jar", "class", "o", "a", "lib", "obj",
  "woff", "woff2", "ttf", "eot", "map",
]);

function isBrowsable(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return true;
  return !SKIP_EXT.has(name.slice(dot + 1).toLowerCase());
}

interface Ctx {
  ensureState(botId: string): Promise<{
    profile: { workspace: string; workspaceEnv?: WorkspaceEnvironment };
  }>;
  /** 与该 bot 工作区环境匹配的文件系统：节点执行器 / 本地 fs / 远端 SFTP */
  workspaceFs(botId: string): Promise<WorkspaceFs>;
  /** 该 bot 实际工作区根（节点部署为节点工作区，否则按本地/WSL/远端环境解析） */
  workspaceRootPath(botId: string): Promise<string>;
  /** 与该 bot 工作区环境匹配的操作运行时（remote 时带已解析连接/节点执行器） */
  workspaceRuntime(botId: string): Promise<AgentRuntimeEnv>;
  workspaceChangeBaseline(botId: string): Promise<WorkspaceChangeEntry[] | null>;
}

/** 校验审阅请求的文件路径，只允许工作区内的相对路径 */
async function safeRelativePath(
  fs: WorkspaceFs,
  workspace: string,
  rawPath: string,
): Promise<string> {
  const rel = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!rel) throw new HttpError(422, "INVALID_INPUT", "path is required");
  try {
    const resolved = await resolveWorkspacePath(workspace, rel, { fs });
    return resolved.relative;
  } catch {
    throw new HttpError(403, "FORBIDDEN", "path escapes workspace");
  }
}

/** 拿到 Bot 工作区根目录，并做一次 realpath 防逃逸校验 */
async function workspaceRoot(ctx: Ctx, botId: string): Promise<{ fs: WorkspaceFs; root: string }> {
  const fs = await ctx.workspaceFs(botId);
  const base = await ctx.workspaceRootPath(botId);
  const resolved = await fs.realpath(base).catch(() => {
    throw new HttpError(404, "WORKSPACE_NOT_FOUND", "工作区目录不存在");
  });
  const info = await fs.stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new HttpError(404, "WORKSPACE_NOT_FOUND", "工作区目录不存在");
  }
  return { fs, root: resolved };
}

/** 把工作区相对路径解析成绝对路径，并做防逃逸校验 */
async function safeDir(
  fs: WorkspaceFs,
  workspace: string,
  rawPath: string,
): Promise<{ absolute: string; relative: string }> {
  const rel = typeof rawPath === "string" ? rawPath.trim().replace(/\\/g, "/") : "";
  try {
    const resolved = await resolveWorkspacePath(workspace, rel || ".", { fs });
    return { absolute: resolved.absolute, relative: resolved.relative };
  } catch {
    throw new HttpError(403, "FORBIDDEN", "path escapes workspace");
  }
}

/** 工作面板：按目录列出条目（按需加载，点目录才请求下一层）。 */
export const workspaceApi = {
  async workspaceInfo(this: Ctx, botId: string): Promise<WorkspaceInfoView> {
    try {
      const { fs, root } = await workspaceRoot(this, botId);
      return { root: fs.path.basename(root), available: true };
    } catch {
      return { root: botId, available: false };
    }
  },

  async workspaceTree(this: Ctx, botId: string, rawPath: string): Promise<WorkspaceTreeView> {
    const { fs, root } = await workspaceRoot(this, botId);
    const dir = await safeDir(fs, root, rawPath);
    const info = await fs.stat(dir.absolute).catch(() => null);
    if (!info?.isDirectory()) throw new HttpError(404, "NOT_A_DIRECTORY", "目录不存在");

    let listed;
    try {
      listed = await fs.readdir(dir.absolute, { withFileTypes: true });
    } catch {
      throw new HttpError(422, "LIST_FAILED", "无法读取目录");
    }
    listed.sort((a, b) => {
      // 目录排在文件前，同级再按名称排序，贴近文件管理器习惯
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const entries: WorkspaceTreeView["entries"] = [];
    let truncated = false;
    for (const entry of listed) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const isDir = entry.isDirectory() && !SKIP_DIRS.has(entry.name);
      const isFile = entry.isFile() && isBrowsable(entry.name);
      if (!isDir && !isFile) continue;
      if (entries.length >= MAX_ENTRIES) {
        truncated = true;
        continue;
      }
      const rel = dir.relative ? dir.relative + "/" + entry.name : entry.name;
      if (isDir) {
        entries.push({ name: entry.name, path: rel, kind: "dir" });
      } else {
        // 远端 readdir 已随 attrs 带回 size，直接用可省去每个文件一次 SFTP 往返；
        // 本地 fs 的 Dirent 无 size，才回退到 stat（本地调用，无网络开销）。
        let size = entry.size;
        if (size === undefined) {
          const fileInfo = await fs.stat(fs.path.join(dir.absolute, entry.name)).catch(() => null);
          size = fileInfo?.size ?? 0;
        }
        entries.push({ name: entry.name, path: rel, kind: "file", size });
      }
    }
    return {
      root: fs.path.basename(root),
      path: dir.relative,
      entries,
      truncated,
    };
  },

  /** 按文件名跨目录搜索（面板搜索框用），跳过不可浏览文件与构建目录。 */
  async workspaceSearch(this: Ctx, botId: string, query: string): Promise<WorkspaceSearchResultView> {
    const needle = query.trim().toLowerCase();
    if (!needle) return { results: [], truncated: false };
    const { fs, root } = await workspaceRoot(this, botId);
    const results: WorkspaceSearchResultView["results"] = [];
    let visits = 0;
    let truncated = false;

    async function walk(dir: string, relative: string, depth: number): Promise<void> {
      if (results.length >= MAX_SEARCH_RESULTS || depth > SEARCH_DEPTH) {
        truncated = true;
        return;
      }
      let listed;
      try {
        listed = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of listed) {
        if (results.length >= MAX_SEARCH_RESULTS || visits >= MAX_SEARCH_VISITS) {
          truncated = true;
          return;
        }
        if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
        visits += 1;
        const rel = relative ? relative + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(fs.path.join(dir, entry.name), rel, depth + 1);
        } else if (entry.isFile() && isBrowsable(entry.name) && entry.name.toLowerCase().includes(needle)) {
          let size = entry.size;
          if (size === undefined) {
            const info = await fs.stat(fs.path.join(dir, entry.name)).catch(() => null);
            size = info?.size ?? 0;
          }
          results.push({ path: rel, name: entry.name, size });
        }
      }
    }

    await walk(root, "", 0);
    return { results, truncated };
  },

  async workspaceGitStatus(this: Ctx, botId: string): Promise<WorkspaceGitStatusView> {
    // root 经 realpath 校验，远端为远端绝对路径、WSL 为 UNC，git 命令可直接用
    const { root } = await workspaceRoot(this, botId);
    const runtime = await this.workspaceRuntime(botId);
    const result = await gitStatus(root, runtime);
    if (!result) return { available: false, branch: "—", changes: [] };
    return {
      available: true,
      branch: result.branch,
      changes: result.changes,
    };
  },

  /**
   * 本轮开始前的工作区快照。只读 git 查询，失败返回 null，
   * 由调用方在结束时判断能否生成 diff 摘要。
   */
  async workspaceChangeBaseline(
    this: Ctx,
    botId: string,
  ): Promise<WorkspaceChangeEntry[] | null> {
    try {
      const { root } = await workspaceRoot(this, botId);
      const runtime = await this.workspaceRuntime(botId);
      const result = await gitStatus(root, runtime);
      if (!result) return null;
      return result.changes.map((entry) => ({
        path: entry.path,
        mark: entry.mark,
        added: entry.added,
        removed: entry.removed,
      }));
    } catch {
      return null;
    }
  },

  /** 与本轮开始前的快照对比，得到本轮新增/修改/删除的文件与行数。 */
  async workspaceChangesSince(
    this: Ctx,
    botId: string,
    baseline: WorkspaceChangeEntry[] | null,
  ): Promise<TurnChangeView | undefined> {
    if (!baseline) return undefined;
    const after = await this.workspaceChangeBaseline(botId);
    return diffWorkspaceChanges(baseline, after);
  },

  async workspaceGitDiff(this: Ctx, botId: string, rawPath: string): Promise<WorkspaceGitDiffView> {
    const fs = await this.workspaceFs(botId);
    const workspace = await this.workspaceRootPath(botId);
    const rel = await safeRelativePath(fs, workspace, rawPath);
    const runtime = await this.workspaceRuntime(botId);
    const result = await gitDiff(workspace, rel, runtime);
    if (!result) {
      return { path: rel, patch: "", truncated: false, error: "工作区不是 Git 仓库" };
    }
    return {
      path: rel,
      patch: result.patch,
      truncated: result.truncated,
      ...(result.original !== undefined ? { original: result.original } : {}),
      ...(result.modified !== undefined ? { modified: result.modified } : {}),
      ...(result.binary ? { binary: true } : {}),
    };
  },
};

export type WorkspaceApi = {
  [K in keyof typeof workspaceApi]: (...args: Parameters<(typeof workspaceApi)[K]>) => ReturnType<(typeof workspaceApi)[K]>;
};
