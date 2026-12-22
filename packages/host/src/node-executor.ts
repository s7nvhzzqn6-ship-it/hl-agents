/**
 * 控制面 → 节点 Bot 子进程执行器客户端（阶段 2b）。
 *
 * 提供两样东西：
 * 1. NodeExecutorWorkspaceFs：实现 harness 的 WorkspaceFs，把文件操作经节点 HTTP 端点路由到远端工作区；
 * 2. execToolOnNode：把 bash 等工具调用路由到节点执行器执行。
 *
 * 所有请求经 nodeBaseUrl（SSH 隧道或直连）到达节点 agent，再由 agent 转发到目标 botId 子进程。
 * 组件不持有模型密钥；仅用节点调用凭证（invokeCredential）做 Bearer 鉴权。
 */
import * as nodePath from "node:path";
import type {
  FsDirent,
  FsStats,
  WorkspaceFs,
} from "@hl/harness";
import type {
  RemoteToolResult,
  RemoteExecResult,
  NodeFsRequest,
  NodeFsResult,
  NodeFsStats,
  NodeFsDirent,
} from "@hl/contracts";

export interface NodeExecutorOptions {
  /** 节点 agent 基址（经 SSH 隧道的 127.0.0.1 或直连 endpoint）。同步构造时用 resolver 延迟解析。 */
  baseUrl?: string;
  /** 异步解析节点基址（SSH 隧道按需建立）；优先于 baseUrl */
  resolveBaseUrl?: () => Promise<string | undefined>;
  /** 节点调用凭证 */
  credential: string;
  /** 目标 Bot id */
  botId: string;
  /** 工作区绝对路径（POSIX），随每次工具请求下发 */
  workspace: string;
  /** 单次请求超时 */
  timeoutMs?: number;
  /** 结构化日志 */
  logger?: (event: Record<string, unknown>) => void;
  /** 取消信号（当前回合中断时中止在途请求） */
  signal?: AbortSignal;
}

function toFsStats(info: NodeFsStats): FsStats {
  return {
    isFile: () => info.isFile,
    isDirectory: () => info.isDirectory,
    isSymbolicLink: () => info.isSymbolicLink,
    size: info.size,
    mode: info.mode,
    mtimeMs: info.mtimeMs,
  };
}

function toFsDirent(entry: NodeFsDirent): FsDirent {
  return {
    name: entry.name,
    isFile: () => entry.isFile,
    isDirectory: () => entry.isDirectory,
    isSymbolicLink: () => entry.isSymbolicLink,
    size: entry.size,
  };
}

/** 把节点执行器结果里的错误还原为带 code 的 Error，供 fs 调用方按 ENOENT 判断。 */
function fsError(result: NodeFsResult, op: string): Error {
  const error = new Error(result.error?.message || `node fs ${op} failed`);
  if (result.error?.code) (error as NodeJS.ErrnoException).code = result.error.code;
  return error;
}

export class NodeExecutorClient {
  private readonly opts: {
    baseUrl?: string;
    resolveBaseUrl?: () => Promise<string | undefined>;
    credential: string;
    botId: string;
    workspace: string;
    timeoutMs: number;
    logger?: (event: Record<string, unknown>) => void;
    signal?: AbortSignal;
  };

  constructor(options: NodeExecutorOptions) {
    this.opts = {
      baseUrl: options.baseUrl?.replace(/\/$/, ""),
      resolveBaseUrl: options.resolveBaseUrl,
      credential: options.credential,
      botId: options.botId,
      workspace: options.workspace,
      timeoutMs: options.timeoutMs ?? 120_000,
      logger: options.logger,
      signal: options.signal,
    };
  }

  /** 解析节点基址；缓存最近一次成功结果，SSH 连接断开时由 resolver 重建。 */
  private async baseUrl(): Promise<string | undefined> {
    if (this.opts.resolveBaseUrl) {
      const url = await this.opts.resolveBaseUrl();
      return url?.replace(/\/$/, "");
    }
    return this.opts.baseUrl;
  }

  private async urlBase(): Promise<string | undefined> {
    const base = await this.baseUrl();
    return base ? base + "/v1/bots/" + encodeURIComponent(this.opts.botId) : undefined;
  }

  private headers(): Record<string, string> {
    return { "content-type": "application/json", authorization: "Bearer " + this.opts.credential };
  }

  private async post(path: string, body: unknown, timeoutMs = this.opts.timeoutMs): Promise<Response> {
    const urlBase = await this.urlBase();
    if (!urlBase) throw new Error("node endpoint unavailable");
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = this.opts.signal
      ? AbortSignal.any([this.opts.signal, timeout])
      : timeout;
    return await fetch(urlBase + path, {
      method: "POST", headers: this.headers(), body: JSON.stringify(body), signal,
    });
  }

  /** 调用受控工具（bash/read/write/edit/list）。 */
  async execTool(tool: string, input: Record<string, unknown>, requestId?: string): Promise<RemoteToolResult> {
    try {
      const response = await this.post("/tools/exec", {
        tool, input, workspace: this.opts.workspace,
        ...(requestId ? { requestId } : {}),
      });
      if (!response.ok && response.status !== 400) {
        return { ok: false, content: "", error: { code: "NODE_HTTP_" + response.status, message: "node executor http " + response.status, retryable: response.status >= 500 } };
      }
      return await response.json() as RemoteToolResult;
    } catch (error) {
      return {
        ok: false, content: "",
        error: { code: "NODE_UNREACHABLE", message: error instanceof Error ? error.message : String(error), retryable: true },
      };
    }
  }

  /** 执行命令（供 bash 工具路由）。 */
  async exec(command: string, cwd: string, timeoutMs: number, env?: Record<string, string>): Promise<RemoteExecResult> {
    const response = await this.post("/exec", { command, cwd, timeoutMs, ...(env ? { env } : {}) }, timeoutMs + 10_000);
    if (!response.ok) {
      return { ok: false, code: response.status, stdout: "", stderr: "", error: "node executor http " + response.status };
    }
    return await response.json() as RemoteExecResult;
  }

  /** 底层 FS RPC。 */
  async fs(req: Omit<NodeFsRequest, "path"> & { path: string }): Promise<NodeFsResult> {
    const response = await this.post("/fs", req);
    if (!response.ok && response.status !== 400) {
      return { ok: false, error: { code: "NODE_HTTP_" + response.status, message: "node fs http " + response.status } };
    }
    return await response.json() as NodeFsResult;
  }

  /** 探测执行器健康（协议版本/能力）。 */
  async health(): Promise<{ ok: boolean; protocolVersion?: number; executor?: boolean; tools?: string[] } | null> {
    try {
      const urlBase = await this.urlBase();
      if (!urlBase) return null;
      const timeout = AbortSignal.timeout(3000);
      const response = await fetch(urlBase + "/health", {
        headers: { authorization: "Bearer " + this.opts.credential }, signal: timeout,
      });
      if (!response.ok) return null;
      return await response.json() as { ok: boolean; protocolVersion?: number; executor?: boolean; tools?: string[] };
    } catch {
      return null;
    }
  }
}

/**
 * 节点执行器的 WorkspaceFs 实现：所有文件操作经 HTTP 路由到远端工作区。
 * 使用 POSIX 路径风格、kind=remote，与 SftpWorkspaceFs 语义一致。
 */
export class NodeExecutorWorkspaceFs implements WorkspaceFs {
  readonly path = nodePath.posix;
  readonly kind = "remote" as const;

  /**
   * client 可为实例或异步 provider：provider 让 control 面在同步创建 runtime 后，
   * 于工具真正执行时才解析节点地址（含 SSH 隧道）。
   */
  private readonly clientOf: () => Promise<NodeExecutorClient>;
  private readonly workspace: string;

  constructor(
    clientOrProvider: NodeExecutorClient | (() => Promise<NodeExecutorClient>),
    workspace: string,
  ) {
    this.clientOf = typeof clientOrProvider === "function"
      ? clientOrProvider
      : async () => clientOrProvider;
    this.workspace = workspace;
  }

  private abs(p: string): string {
    return p.startsWith("/") ? p : nodePath.posix.resolve(this.workspace, p);
  }

  private get client(): Promise<NodeExecutorClient> { return this.clientOf(); }

  async stat(path: string): Promise<FsStats> {
    const r = await (await this.client).fs({ op: "stat", path: this.abs(path) });
    if (!r.ok || !r.stats) throw fsError(r, "stat");
    return toFsStats(r.stats);
  }

  async lstat(path: string): Promise<FsStats> {
    const r = await (await this.client).fs({ op: "lstat", path: this.abs(path) });
    if (!r.ok || !r.stats) throw fsError(r, "lstat");
    return toFsStats(r.stats);
  }

  async realpath(path: string): Promise<string> {
    const r = await (await this.client).fs({ op: "realpath", path: this.abs(path) });
    if (!r.ok || r.realpath === undefined) throw fsError(r, "realpath");
    return r.realpath;
  }

  async readFile(path: string, encoding: BufferEncoding): Promise<string> {
    const r = await (await this.client).fs({ op: "readFile", path: this.abs(path), encoding });
    if (!r.ok || r.data === undefined) throw fsError(r, "readFile");
    return Buffer.from(r.data, "base64").toString(encoding);
  }

  async readFileBuffer(path: string): Promise<Buffer> {
    const r = await (await this.client).fs({ op: "readFileBuffer", path: this.abs(path) });
    if (!r.ok || r.data === undefined) throw fsError(r, "readFileBuffer");
    return Buffer.from(r.data, "base64");
  }

  async writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void> {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const r = await (await this.client).fs({
      op: "writeFile", path: this.abs(path), data: payload.toString("base64"),
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    });
    if (!r.ok) throw fsError(r, "writeFile");
  }

  async readdir(path: string, options?: { withFileTypes?: false }): Promise<string[]>;
  async readdir(path: string, options: { withFileTypes: true }): Promise<FsDirent[]>;
  async readdir(path: string, options?: { withFileTypes?: boolean }): Promise<string[] | FsDirent[]> {
    const r = await (await this.client).fs({ op: "readdir", path: this.abs(path), withFileTypes: options?.withFileTypes === true });
    if (!r.ok) throw fsError(r, "readdir");
    if (options?.withFileTypes) return (r.dirents ?? []).map(toFsDirent);
    return r.entries ?? [];
  }

  async mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void> {
    const r = await (await this.client).fs({
      op: "mkdir",
      path: this.abs(path),
      ...(options?.recursive !== undefined ? { recursive: options.recursive } : {}),
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    });
    if (!r.ok) throw fsError(r, "mkdir");
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const r = await (await this.client).fs({ op: "rename", path: this.abs(oldPath), newPath: this.abs(newPath) });
    if (!r.ok) throw fsError(r, "rename");
  }

  async rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void> {
    const r = await (await this.client).fs({
      op: "rm",
      path: this.abs(path),
      ...(options?.force !== undefined ? { force: options.force } : {}),
      ...(options?.recursive !== undefined ? { recursive: options.recursive } : {}),
    });
    if (!r.ok) throw fsError(r, "rm");
  }

  async chmod(path: string, mode: number): Promise<void> {
    const r = await (await this.client).fs({ op: "chmod", path: this.abs(path), mode });
    if (!r.ok) throw fsError(r, "chmod");
  }

  async isDirectory(path: string): Promise<boolean> {
    const r = await (await this.client).fs({ op: "isDirectory", path: this.abs(path) });
    return r.ok && Boolean(r.stats?.isDirectory);
  }
}
