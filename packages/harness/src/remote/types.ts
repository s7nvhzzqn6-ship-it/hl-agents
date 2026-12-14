import type * as nodePath from "node:path";

/**
 * 工作区文件系统抽象。
 * 本地环境（windows / wsl）用 Node fs 实现；remote 环境用 SSH/SFTP 实现。
 * 文件工具只依赖这个接口，从而在同一套路径校验规则下访问远端目录。
 *
 * 语义对齐 node:fs/promises：方法抛出带 code（如 ENOENT）的错误，
 * 调用方据此区分「文件不存在」与其它错误。
 */
export interface WorkspaceFs {
  /** 路径风格：远端为 posix，本地随宿主 */
  readonly path: typeof nodePath.posix | typeof nodePath.win32;
  /** 远端环境的绝对路径根；本地为空 */
  readonly kind: "local" | "remote";

  stat(path: string): Promise<FsStats>;
  lstat(path: string): Promise<FsStats>;
  realpath(path: string): Promise<string>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  readFileBuffer(path: string): Promise<Buffer>;
  writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void>;
  readdir(path: string, options?: { withFileTypes?: false }): Promise<string[]>;
  readdir(path: string, options: { withFileTypes: true }): Promise<FsDirent[]>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  /** 目录是否存在（不抛错） */
  isDirectory(path: string): Promise<boolean>;
}

export interface FsStats {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface FsDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  /** 条目字节数；SFTP readdir 的 attrs 自带，本地 fs 的 Dirent 无此字段 */
  size?: number;
}

/** 远端 exec 的双工流（ssh2 ClientChannel 的结构子集，避免向调用方泄漏 ssh2 类型） */
export interface RemoteExecStream {
  write(data: string | Buffer): boolean;
  on(event: "data", cb: (chunk: Buffer) => void): this;
  on(event: "error", cb: (error: Error) => void): this;
  on(event: "close", cb: () => void): this;
  stderr?: {
    on(event: "data", cb: (chunk: Buffer) => void): unknown;
  };
  close(): void;
}

/**
 * 远端交互式 shell 流（ssh2 ClientChannel 的结构子集）。
 * 相比 exec 流多了窗口尺寸同步与信号发送，供浏览器终端的 resize / Ctrl-C 使用。
 */
export interface RemoteShellStream extends RemoteExecStream {
  setWindow(rows: number, cols: number, heightPx?: number, widthPx?: number): boolean;
  signal(name: string): boolean;
}
