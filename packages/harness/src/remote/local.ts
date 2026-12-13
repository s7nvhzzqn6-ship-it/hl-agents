import * as nodeFs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import type { FsDirent, FsStats, WorkspaceFs } from "./types.ts";

function toFsStats(info: nodeFs.Stats): FsStats {
  return {
    isFile: () => info.isFile(),
    isDirectory: () => info.isDirectory(),
    isSymbolicLink: () => info.isSymbolicLink(),
    size: info.size,
    mode: info.mode,
    mtimeMs: info.mtimeMs,
  };
}

/** 本地文件系统（windows / wsl 环境；wsl 的 workspace 已是 UNC 路径，Node fs 可直接访问） */
export class LocalWorkspaceFs implements WorkspaceFs {
  readonly path = nodePath;
  readonly kind = "local" as const;

  async stat(path: string): Promise<FsStats> {
    return toFsStats(await fsp.stat(path));
  }

  async lstat(path: string): Promise<FsStats> {
    return toFsStats(await fsp.lstat(path));
  }

  async realpath(path: string): Promise<string> {
    return await fsp.realpath(path);
  }

  async readFile(path: string, encoding: BufferEncoding): Promise<string> {
    return await fsp.readFile(path, { encoding });
  }

  async readFileBuffer(path: string): Promise<Buffer> {
    return await fsp.readFile(path);
  }

  async writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void> {
    await fsp.writeFile(path, data, options?.mode !== undefined ? { mode: options.mode } : undefined);
  }

  async readdir(path: string, options?: { withFileTypes?: false }): Promise<string[]>;
  async readdir(path: string, options: { withFileTypes: true }): Promise<FsDirent[]>;
  async readdir(path: string, options?: { withFileTypes?: boolean }): Promise<string[] | FsDirent[]> {
    if (options?.withFileTypes) {
      const entries = await fsp.readdir(path, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        isFile: () => entry.isFile(),
        isDirectory: () => entry.isDirectory(),
        isSymbolicLink: () => entry.isSymbolicLink(),
      }));
    }
    return await fsp.readdir(path);
  }

  async mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void> {
    await fsp.mkdir(path, options);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await fsp.rename(oldPath, newPath);
  }

  async rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void> {
    await fsp.rm(path, options);
  }

  async chmod(path: string, mode: number): Promise<void> {
    await fsp.chmod(path, mode);
  }

  async isDirectory(path: string): Promise<boolean> {
    try {
      return (await fsp.stat(path)).isDirectory();
    } catch {
      return false;
    }
  }
}

export const localWorkspaceFs = new LocalWorkspaceFs();
