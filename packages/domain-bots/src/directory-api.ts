import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  remoteFsFromResolver,
  isWslUncPath,
  runtimeWorkspace,
  wslDistro,
  wslHome,
  wslUncToLinux,
  type ResolvedRemoteConnection,
  type WorkspaceEnvironment,
} from "@hl/harness";
import type { DirectoryEntryView, DirectoryListingView } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

const MAX_ENTRIES = 500;

function defaultDistro(): string {
  return wslDistro();
}

/** 起始目录：windows 用用户 home，wsl 用发行版 home */
function rootFor(env: WorkspaceEnvironment): string {
  if (env === "wsl") return wslHome(defaultDistro());
  return os.homedir();
}

/** 校验并归一化请求路径：只接受对应环境的绝对路径 */
function normalizePath(raw: string, env: WorkspaceEnvironment): string {
  const value = raw.trim();
  if (!value) return rootFor(env);
  if (env === "wsl") {
    if (isWslUncPath(value)) {
      const linux = wslUncToLinux(value);
      if (linux) return linux;
    }
    if (!value.startsWith("/")) {
      throw new HttpError(422, "INVALID_PATH", "WSL 目录必须是 Linux 绝对路径");
    }
    return value;
  }
  if (!path.isAbsolute(value)) {
    throw new HttpError(422, "INVALID_PATH", "目录必须是绝对路径");
  }
  return path.resolve(value);
}

/** 宿主侧 fs 可访问路径 */
function hostPath(value: string, env: WorkspaceEnvironment): string {
  return runtimeWorkspace(value, env, defaultDistro());
}

/** 返回给前端的路径：wsl 统一 Linux 形式 */
function viewPath(value: string, env: WorkspaceEnvironment): string {
  return env === "wsl" ? wslUncToLinux(value) ?? value : value;
}

async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await stat(value)).isDirectory();
  } catch {
    return false;
  }
}

export const directoryApi = {
  /** 列出指定目录下的子目录（仅目录，不返回文件） */
  async listDirectories(
    rawPath: string,
    env: WorkspaceEnvironment = "windows",
    resolveRemote?: () => Promise<ResolvedRemoteConnection | undefined>,
  ): Promise<DirectoryListingView> {
    if (env === "remote") {
      if (!resolveRemote) {
        return { path: rawPath, parent: null, entries: [], supported: false, error: "未配置远端连接" };
      }
      const config = await resolveRemote().catch(() => undefined);
      if (!config) {
        return { path: rawPath, parent: null, entries: [], supported: false, error: "远端连接不可用" };
      }
      const fs = remoteFsFromResolver(() => Promise.resolve(config));
      const current = rawPath.trim() || "/";
      if (!current.startsWith("/")) {
        throw new HttpError(422, "INVALID_PATH", "远端目录必须是绝对路径");
      }
      const normalized = fs.path.normalize(current);
      let dirents;
      try {
        // 一次 readdir 同时完成「目录校验 + 子目录筛选」，省去远端额外一次 stat 往返。
        dirents = await fs.readdir(normalized, { withFileTypes: true });
      } catch {
        throw new HttpError(422, "INVALID_PATH", "目录不存在或不是文件夹：" + normalized);
      }
      const names = dirents
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_ENTRIES);
      const entries: DirectoryEntryView[] = names.map((name) => ({
        name,
        path: fs.path.join(normalized, name),
      }));
      const parentRaw = fs.path.dirname(normalized);
      const parent = parentRaw !== normalized ? parentRaw : null;
      return { path: normalized, parent, entries, supported: true };
    }
    if (env === "wsl" && process.platform !== "win32") {
      return { path: rawPath, parent: null, entries: [], supported: false, error: "当前 host 不在 Windows 上，无法使用 WSL" };
    }
    const current = normalizePath(rawPath, env);
    const fsPath = hostPath(current, env);
    if (!(await isDirectory(fsPath))) {
      throw new HttpError(422, "INVALID_PATH", "目录不存在或不是文件夹：" + current);
    }
    let names: string[];
    try {
      const entries = await readdir(fsPath, { withFileTypes: true });
      names = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_ENTRIES);
    } catch (error) {
      throw new HttpError(
        422,
        "LIST_FAILED",
        error instanceof Error ? error.message : "无法读取目录",
      );
    }
    const childViews: DirectoryEntryView[] = names.map((name) => ({
      name,
      path: viewPath(path.join(fsPath, name), env),
    }));
    const parentRaw = path.dirname(current);
    const parent = parentRaw !== current ? viewPath(parentRaw, env) : null;
    return { path: viewPath(current, env), parent, entries: childViews, supported: true };
  },
};

export type DirectoryApi = {
  [K in keyof typeof directoryApi]: (...args: Parameters<(typeof directoryApi)[K]>) => ReturnType<(typeof directoryApi)[K]>;
};
