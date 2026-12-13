import { Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { RemoteAuthMethod } from "@hl/protocol";
import type { RemoteExecStream } from "./types.ts";

/**
 * 已解析凭证的远端连接配置。
 * 明文凭证只存在于内存；由宿主层从 vault:// 解析后构造。
 */
export interface ResolvedRemoteConnection {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: RemoteAuthMethod;
  /** 密码明文（auth=password） */
  password?: string;
  /** 私钥 PEM 文本（auth=privateKey） */
  privateKey?: string;
  /** 私钥口令（auth=privateKey 且密钥加密） */
  passphrase?: string;
  timeoutSeconds?: number;
  /** 远端真实 home 绝对路径；由管理器首次探测后缓存，用于展开 $HOME 占位符 */
  home?: string;
}

interface ManagedConnection {
  config: ResolvedRemoteConnection;
  client: Client;
  sftp?: SFTPWrapper;
  ready: Promise<ManagedConnection>;
  lastUsed: number;
  /** 配置项指纹；变化时旧连接失效 */
  fingerprint: string;
  /** $HOME 探测 Promise（去重并缓存） */
  homePromise?: Promise<string>;
}

export interface ExecResult {
  code: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function fingerprintOf(config: ResolvedRemoteConnection): string {
  // 凭证参与指纹，避免改密码后仍复用旧连接
  return JSON.stringify([
    config.host,
    config.port,
    config.user,
    config.auth,
    config.password ?? "",
    config.privateKey ?? "",
    config.passphrase ?? "",
  ]);
}

/**
 * SSH 连接管理器（进程内单例语义，由宿主创建并共享）。
 * - 按连接 id 复用长连接，配置变化自动重建
 * - 提供 exec（带超时、取消）与 sftp 访问
 * - 失败连接会被丢弃，下次重新建立
 */
export class RemoteConnectionManager {
  private readonly connections = new Map<string, ManagedConnection>();
  /** 空闲连接回收定时器 */
  private readonly reaper: NodeJS.Timeout;

  private readonly options: { idleMs?: number };
  constructor(options: { idleMs?: number } = {}) {
    this.options = options;
    const idleMs = options.idleMs ?? 10 * 60 * 1000;
    this.reaper = setInterval(() => void this.reap(idleMs), Math.min(idleMs, 60_000));
    this.reaper.unref?.();
  }

  close(): void {
    clearInterval(this.reaper);
    for (const conn of this.connections.values()) {
      try {
        conn.client.end();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }

  /** 关闭并移除指定连接的长连接 */
  closeConnection(id: string): void {
    const conn = this.connections.get(id);
    if (!conn) return;
    try {
      conn.client.end();
    } catch {
      // ignore
    }
    this.connections.delete(id);
  }

  private async reap(idleMs: number): Promise<void> {
    const now = Date.now();
    for (const [id, conn] of this.connections) {
      if (now - conn.lastUsed <= idleMs) continue;
      try {
        conn.client.end();
      } catch {
        // ignore
      }
      this.connections.delete(id);
    }
  }

  /** 建立或复用连接；返回已就绪的 client */
  async connect(config: ResolvedRemoteConnection): Promise<ManagedConnection> {
    const fingerprint = fingerprintOf(config);
    const existing = this.connections.get(config.id);
    if (existing && existing.fingerprint === fingerprint) {
      existing.lastUsed = Date.now();
      // 等待就绪（若仍在连接中）；已失败的连接会在 ready reject 后被清理
      try {
        await existing.ready;
        return existing;
      } catch {
        this.connections.delete(config.id);
      }
    }
    if (existing) {
      try {
        existing.client.end();
      } catch {
        // ignore
      }
      this.connections.delete(config.id);
    }

    const client = new Client();
    const managed: ManagedConnection = {
      config,
      client,
      ready: Promise.resolve(undefined as unknown as ManagedConnection),
      lastUsed: Date.now(),
      fingerprint,
    };
    // 先占位再握手：并发的 connect(同一 id) 会命中上面的 in-flight 分支复用该连接，
    // 避免各自 new Client() 导致前者泄漏。
    this.connections.set(config.id, managed);
    managed.ready = this.handshake(client, config)
      .then(() => {
        this.attachRuntimeHandlers(managed);
        return managed;
      })
      .catch((error) => {
        if (this.connections.get(config.id) === managed) {
          this.connections.delete(config.id);
        }
        throw error;
      });
    return await managed.ready;
  }

  /**
   * 握手完成后挂持久 error/close 监听。
   * ssh2 的 Client 在 ready 之后仍会发 error（keepalive 超时、断网等）；
   * 没有监听器时 Node 会把未处理的 error 事件直接抛成进程级异常。
   */
  private attachRuntimeHandlers(managed: ManagedConnection): void {
    managed.client.on("error", () => this.dropConnection(managed));
    managed.client.on("close", () => this.dropConnection(managed));
  }

  private dropConnection(managed: ManagedConnection): void {
    if (this.connections.get(managed.config.id) === managed) {
      this.connections.delete(managed.config.id);
    }
    try {
      managed.client.end();
    } catch {
      // ignore
    }
  }

  private handshake(client: Client, config: ResolvedRemoteConnection): Promise<void> {
    const auth: Partial<ConnectConfig> =
      config.auth === "password"
        ? { password: config.password ?? "" }
        : config.auth === "privateKey"
          ? {
              privateKey: config.privateKey ?? "",
              ...(config.passphrase ? { passphrase: config.passphrase } : {}),
            }
          : { agent: process.env.SSH_AUTH_SOCK };
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeoutMs = (config.timeoutSeconds ?? 15) * 1000;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`SSH connection to ${config.host} timed out`));
      }, timeoutMs);
      client.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      client.once("ready", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      client.connect({
        host: config.host,
        port: config.port || 22,
        username: config.user,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 6,
        readyTimeout: timeoutMs,
        ...auth,
      });
    });
  }

  /** 获取 SFTP 通道（按需创建并缓存） */
  async sftp(config: ResolvedRemoteConnection): Promise<SFTPWrapper> {
    const conn = await this.connect(config);
    if (conn.sftp) return conn.sftp;
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      conn.client.sftp((error, channel) => {
        if (error) reject(error);
        else resolve(channel);
      });
    });
    conn.sftp = sftp;
    return sftp;
  }

  /**
   * 执行远端命令。cwd 通过 `cd` 前缀实现；环境变量用 `export KEY='...'` 注入。
   * 返回 stdout / stderr / 退出码；超时后 kill 远端进程。
   */
  /**
   * 探测并缓存远端真实 home。上层路径里用 $HOME 占位，命令执行前替换为真实绝对路径，
   * 避免 shellQuote 单引号把 $HOME 当字面量（否则 '$HOME/.hl/...' 根本不存在）。
   */
  async home(config: ResolvedRemoteConnection): Promise<string> {
    if (config.home) return config.home;
    const conn = await this.connect(config);
    if (!conn.homePromise) {
      conn.homePromise = new Promise<string>((resolve) => {
        conn.client.exec('printf "%s" "$HOME"', (error, stream) => {
          if (error) {
            conn.homePromise = undefined;
            resolve("");
            return;
          }
          let out = "";
          stream.on("data", (chunk: Buffer) => (out += chunk.toString()));
          stream.on("close", () => {
            const home = out.trim();
            if (!home) conn.homePromise = undefined;
            resolve(home);
          });
        });
      });
    }
    return await conn.homePromise;
  }

  /** 把 $HOME（含 $HOME/ 形式）替换为真实绝对路径 */
  private async expandHome(config: ResolvedRemoteConnection, value: string): Promise<string> {
    if (!value.includes("$HOME")) return value;
    const home = await this.home(config);
    if (!home) return value;
    return value.split("$HOME").join(home);
  }

  async exec(
    config: ResolvedRemoteConnection,
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ExecResult> {
    const conn = await this.connect(config);
    conn.lastUsed = Date.now();

    const parts: string[] = [];
    if (options.cwd) {
      parts.push(`cd ${shellQuote(await this.expandHome(config, options.cwd))} 2>/dev/null || exit 127`);
    }
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      parts.push(`export ${key}=${shellQuote(value)}`);
    }
    parts.push(await this.expandHome(config, command));
    const script = PATH_PREFIX + parts.join("\n");

    return await new Promise<ExecResult>((resolve) => {
      conn.client.exec(script, (error, stream) => {
        if (error) {
          resolve({ code: null, stdout: "", stderr: error.message, timedOut: false });
          return;
        }
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let finished = false;
        const finish = (code: number | null, signal?: string): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve({
            code,
            signal,
            stdout: stdout.slice(-4 * 1024 * 1024),
            stderr: stderr.slice(-4 * 1024 * 1024),
            timedOut,
          });
        };
        const timeoutMs = options.timeoutMs ?? (config.timeoutSeconds ?? 15) * 1000;
        const timer = setTimeout(() => {
          timedOut = true;
          stream.write("\u0003"); // 尝试中断
          stream.close();
          finish(null);
        }, timeoutMs);
        timer.unref?.();
        const onAbort = (): void => {
          stream.close();
          finish(null);
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        stream.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        stream.on("close", (code: number | undefined, signal?: string) => {
          finish(code ?? null, signal);
        });
      });
    });
  }

  /**
   * 打开一个双工 exec 流（stdin/stdout/stderr），用于 ACP 的 JSONL 双向通信。
   * 写入即远端 stdin，data 即远端 stdout，stderr 为独立流。
   */
  async execStream(
    config: ResolvedRemoteConnection,
    command: string,
  ): Promise<RemoteExecStream> {
    const conn = await this.connect(config);
    conn.lastUsed = Date.now();
    const script = PATH_PREFIX + (await this.expandHome(config, command));
    return await new Promise<RemoteExecStream>((resolve, reject) => {
      conn.client.exec(script, (error, stream) => {
        if (error) reject(error);
        else resolve(stream as unknown as RemoteExecStream);
      });
    });
  }

  /** 测试连接并探查远端环境 */
  async probe(config: ResolvedRemoteConnection): Promise<{
    ok: boolean;
    message?: string;
    platform?: string;
    home?: string;
    shell?: string;
  }> {
    try {
      await this.connect(config);
      const result = await this.exec(
        config,
        "printf '%s\\n' \"$(uname -s)\" \"$HOME\" \"$SHELL\"",
        { timeoutMs: (config.timeoutSeconds ?? 15) * 1000 },
      );
      if (result.code !== 0) {
        return { ok: false, message: result.stderr || `remote exited ${result.code}` };
      }
      const [platform, home, shell] = result.stdout.trim().split("\n");
      return {
        ok: true,
        platform: platform?.trim() || undefined,
        home: home?.trim() || undefined,
        shell: shell?.trim() || undefined,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** POSIX shell 单引号转义 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * SSH exec 默认是非登录 shell，nvm / 自定义安装的 node 不在 PATH 里，
 * 导致 `npm` 找不到。用一行前缀把常见 node bin 目录前置到 PATH（存在才加，幂等）。
 */
const PATH_PREFIX =
  // 先补常见 node bin 目录（nvm / 系统 / 自定义前缀），再在仍找不到 npm 时才兜底 find。
  'for d in "$HOME/.nvm/versions/node/"*/bin "$HOME/.local/bin" /usr/local/bin /opt/node/bin ' +
  '/usr/local/node/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done; ' +
  'command -v npm >/dev/null 2>&1 || for n in $(find "$HOME/.nvm" /usr/local /opt -maxdepth 5 -type f -name npm 2>/dev/null | head -5); do ' +
  'd=$(dirname "$n"); PATH="$d:$PATH"; done; ' +
  'export PATH; ';

/** 进程内共享单例：宿主创建一次，所有子系统复用 */
let sharedManager: RemoteConnectionManager | undefined;

export function getRemoteConnections(): RemoteConnectionManager {
  if (!sharedManager) sharedManager = new RemoteConnectionManager();
  return sharedManager;
}

export function setRemoteConnections(manager: RemoteConnectionManager | undefined): void {
  sharedManager = manager;
}
