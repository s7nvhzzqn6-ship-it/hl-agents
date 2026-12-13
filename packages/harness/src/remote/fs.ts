import * as nodePath from "node:path";
import type { SFTPWrapper, Stats } from "ssh2";
import type { FsDirent, FsStats, WorkspaceFs } from "./types.ts";

function toFsStats(info: Stats): FsStats {
  return {
    isFile: () => info.isFile(),
    isDirectory: () => info.isDirectory(),
    isSymbolicLink: () => info.isSymbolicLink(),
    size: info.size,
    mode: info.mode ?? 0,
    mtimeMs: info.mtime ?? 0,
  };
}

type RawDirent = { filename: string; longname: string; attrs: Stats };

function toDirent(entry: RawDirent): FsDirent {
  const attrs = entry.attrs;
  return {
    name: entry.filename,
    isFile: () => attrs?.isFile?.() ?? false,
    isDirectory: () => attrs?.isDirectory?.() ?? false,
    isSymbolicLink: () => attrs?.isSymbolicLink?.() ?? false,
    size: attrs?.size,
  };
}

/**
 * 基于 SSH/SFTP 的工作区文件系统。所有路径都是远端 POSIX 绝对路径。
 * 通过注入的 sftp 提供者按需获取通道，由 RemoteConnectionManager 负责连接复用。
 */
export class SftpWorkspaceFs implements WorkspaceFs {
  readonly path = nodePath.posix;
  readonly kind = "remote" as const;

  private readonly sftp: () => Promise<SFTPWrapper>;
  constructor(sftp: () => Promise<SFTPWrapper>) {
    this.sftp = sftp;
  }

  private async channel(): Promise<SFTPWrapper> {
    return await this.sftp();
  }

  async stat(path: string): Promise<FsStats> {
    const sftp = await this.channel();
    return await new Promise<FsStats>((resolve, reject) => {
      sftp.stat(path, (error, stats) => {
        if (error) reject(error);
        else resolve(toFsStats(stats));
      });
    });
  }

  async lstat(path: string): Promise<FsStats> {
    const sftp = await this.channel();
    return await new Promise<FsStats>((resolve, reject) => {
      sftp.lstat(path, (error, stats) => {
        if (error) reject(error);
        else resolve(toFsStats(stats));
      });
    });
  }

  async realpath(path: string): Promise<string> {
    const sftp = await this.channel();
    return await new Promise<string>((resolve, reject) => {
      sftp.realpath(path, (error, resolved) => {
        if (error) reject(error);
        else resolve(String(resolved));
      });
    });
  }

  async readFile(path: string, encoding: BufferEncoding): Promise<string> {
    const buffer = await this.readFileBuffer(path);
    return buffer.toString(encoding);
  }

  async readFileBuffer(path: string): Promise<Buffer> {
    const sftp = await this.channel();
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(path);
      stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      stream.on("error", (error: Error) => reject(error));
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  }

  async writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void> {
    const sftp = await this.channel();
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(path, options?.mode !== undefined ? { mode: options.mode } : undefined);
      stream.on("error", (error: Error) => reject(error));
      stream.on("close", () => resolve());
      stream.end(payload);
    });
  }

  async readdir(path: string, options?: { withFileTypes?: false }): Promise<string[]>;
  async readdir(path: string, options: { withFileTypes: true }): Promise<FsDirent[]>;
  async readdir(path: string, options?: { withFileTypes?: boolean }): Promise<string[] | FsDirent[]> {
    const sftp = await this.channel();
    const entries = await new Promise<RawDirent[]>((resolve, reject) => {
      sftp.readdir(path, (error, list) => {
        if (error) reject(error);
        else resolve((list ?? []) as RawDirent[]);
      });
    });
    const filtered = entries.filter((e) => e.filename !== "." && e.filename !== "..");
    if (options?.withFileTypes) return filtered.map(toDirent);
    return filtered.map((e) => e.filename);
  }

  async mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void> {
    if (!options?.recursive) return await this.mkdirOne(path, options?.mode);
    const normalized = this.path.normalize(path);
    const parts = normalized.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current += "/" + part;
      try {
        await this.mkdirOne(current, options?.mode);
      } catch (error) {
        if (!(await this.existsQuiet(current))) throw error;
      }
    }
  }

  private async mkdirOne(path: string, mode?: number): Promise<void> {
    const sftp = await this.channel();
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(path, { mode: mode ?? 0o755 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async existsQuiet(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const sftp = await this.channel();
    await new Promise<void>((resolve, reject) => {
      sftp.rename(oldPath, newPath, (error) => (error ? reject(error) : resolve()));
    });
  }

  async rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void> {
    const info = await this.stat(path).catch(() => null);
    if (!info) {
      if (options?.force) return;
      throw new Error(`ENOENT: no such file: ${path}`);
    }
    const sftp = await this.channel();
    if (info.isDirectory()) {
      if (options?.recursive) {
        for (const name of await this.readdir(path)) {
          await this.rm(this.path.join(path, name), { recursive: true, force: true });
        }
      }
      await new Promise<void>((resolve, reject) => {
        sftp.rmdir(path, (error) => (error ? reject(error) : resolve()));
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      sftp.unlink(path, (error) => (error ? reject(error) : resolve()));
    });
  }

  async chmod(path: string, mode: number): Promise<void> {
    const sftp = await this.channel();
    await new Promise<void>((resolve, reject) => {
      sftp.chmod(path, mode, (error) => (error ? reject(error) : resolve()));
    });
  }

  async isDirectory(path: string): Promise<boolean> {
    const info = await this.stat(path).catch(() => null);
    return info?.isDirectory() ?? false;
  }
}
