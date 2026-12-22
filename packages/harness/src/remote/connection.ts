import { createHash } from "node:crypto";
import net from "node:net";
import { Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { RemoteAuthMethod } from "@hl/contracts";
import type { RemoteExecStream, RemoteShellStream } from "./types.ts";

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
  /** SSH 主机公钥 SHA-256 指纹（hex）；配置后严格校验 */
  hostFingerprint?: string;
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
  /** npm bin 目录：空串表示探测失败、永久走通用前缀；undefined 表示尚未探测 */
  npmBin?: string;
  npmBinPromise?: Promise<string | undefined>;
  /** 正在执行的命令数；>0 时空闲回收器不得关闭连接，避免长命令/ACP 流被误杀 */
  activeExecs: number;
}

/** 注入 SSH Client 工厂，测试时可用 fake 模拟 ssh2 的 ready/error/close/exec 事件流 */
export type RemoteClientFactory = () => Client;

export interface RemoteConnectionManagerOptions {
  idleMs?: number;
  clientFactory?: RemoteClientFactory;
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
    config.hostFingerprint ?? "",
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
  /** 本地端口转发缓存：key = connectionId:remotePort */
  private readonly tunnels = new Map<string, { port: number; close: () => void }>();
  /** 空闲连接回收定时器 */
  private readonly reaper: NodeJS.Timeout;

  private readonly clientFactory: RemoteClientFactory;
  constructor(options: RemoteConnectionManagerOptions = {}) {
    this.clientFactory = options.clientFactory ?? (() => new Client());
    const idleMs = options.idleMs ?? 10 * 60 * 1000;
    this.reaper = setInterval(() => void this.reap(idleMs), Math.min(idleMs, 60_000));
    this.reaper.unref?.();
  }

  close(): void {
    clearInterval(this.reaper);
    for (const tunnel of this.tunnels.values()) tunnel.close();
    this.tunnels.clear();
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
      // 有命令正在执行（含 ACP 长流）时绝不回收，否则会直接掐断任务
      if (conn.activeExecs > 0) continue;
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

    const client = this.clientFactory();
    const managed: ManagedConnection = {
      config,
      client,
      ready: Promise.resolve(undefined as unknown as ManagedConnection),
      lastUsed: Date.now(),
      fingerprint,
      activeExecs: 0,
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
        ...(config.hostFingerprint
          ? {
              hostVerifier: (key: Buffer) =>
                createHash("sha256").update(key).digest("hex") === config.hostFingerprint,
            }
          : {}),
      });
      // 关闭 Nagle：实时桌面/键鼠是大量小帧 + 小指令，被 Nagle + 延迟 ACK
      // 卡成 ~50ms 一次会让接管明显发粘。ssh2 的 socket 在 connect() 后已创建。
      try {
        client.setNoDelay(true);
      } catch {
        // 旧连接对象不支持时忽略
      }
    });
  }

  /**
   * 在 127.0.0.1 上开一个本地端口，转发到远端 loopback 的指定端口。
   * 用于访问只监听本机的节点 agent；连接复用，进程退出时统一关闭。
   */
  async forward(config: ResolvedRemoteConnection, remotePort: number): Promise<{ port: number }> {
    const key = config.id + ":" + remotePort;
    const cached = this.tunnels.get(key);
    if (cached) return { port: cached.port };
    const conn = await this.connect(config);
    const server = net.createServer((socket) => {
      conn.client.forwardOut("127.0.0.1", 0, "127.0.0.1", remotePort, (error, stream) => {
        if (error) { socket.destroy(); return; }
        socket.pipe(stream).pipe(socket);
        socket.on("error", () => stream.destroy());
        stream.on("error", () => socket.destroy());
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("failed to allocate tunnel port"); }
    this.tunnels.set(key, { port: address.port, close: () => server.close() });
    return { port: address.port };
  }

  closeTunnel(configId: string, remotePort: number): void {
    const key = configId + ":" + remotePort;
    const tunnel = this.tunnels.get(key);
    if (tunnel) { tunnel.close(); this.tunnels.delete(key); }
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
   * 真正把脚本交给 SSH exec 执行：维护活跃命令数、超时中断与取消。
   * 这是 exec / execStream / home / npmBin 共用的底层通道，不注入 PATH 前缀。
   */
  private runCommand(
    conn: ManagedConnection,
    script: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ExecResult> {
    conn.activeExecs += 1;
    return new Promise<ExecResult>((resolve) => {
      conn.client.exec(script, (error, stream) => {
        if (error) {
          conn.activeExecs -= 1;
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
          conn.activeExecs -= 1;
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
        const timeoutMs = options.timeoutMs ?? (conn.config.timeoutSeconds ?? 15) * 1000;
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
   * 探测并缓存远端真实 home。上层路径里用 $HOME 占位，命令执行前替换为真实绝对路径，
   * 避免 shellQuote 单引号把 $HOME 当字面量（否则 '$HOME/.hl/...' 根本不存在）。
   */
  async home(config: ResolvedRemoteConnection): Promise<string> {
    if (config.home) return config.home;
    const conn = await this.connect(config);
    if (!conn.homePromise) {
      conn.homePromise = (async () => {
        const result = await this.runCommand(conn, 'printf "%s" "$HOME"', {
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        const home = result.stdout.trim();
        if (!home) conn.homePromise = undefined;
        return home;
      })();
    }
    return await conn.homePromise;
  }

  /**
   * 探测 npm 所在 bin 目录并缓存到连接上。
   * SSH exec 是非登录 shell，nvm 等常不在 PATH：用登录 shell 探测一次，失败退回非登录 PATH。
   * 结果缓存后，后续每条命令只做一次极轻的 `export PATH='...':$PATH`，不再全盘 find。
   */
  private async npmBin(config: ResolvedRemoteConnection): Promise<string | undefined> {
    const conn = await this.connect(config);
    if (conn.npmBin !== undefined) return conn.npmBin || undefined;
    if (!conn.npmBinPromise) {
      conn.npmBinPromise = (async () => {
        const result = await this.runCommand(conn, NPM_BIN_PROBE, {
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        const found = result.stdout
          .trim()
          .split("\n")
          .map((line) => line.trim())
          // command -v 在 bash 可能输出别名/函数文本（如 "npm is aliased to ..."），
          // 只接受绝对路径，避免把非路径文本当成 bin 目录永久缓存
          .find((line) => line.startsWith("/"));
        // 空串表示"探测过但没有"，永久走通用前缀，避免每条命令重试登录 shell
        conn.npmBin = found ? found.replace(/\/[^/]+$/, "") : "";
        return conn.npmBin || undefined;
      })().catch(() => {
        conn.npmBin = "";
        return undefined;
      });
    }
    return await conn.npmBinPromise;
  }

  /** 命令执行前的 PATH 初始化：优先用缓存的 npm bin，否则退回通用目录 + find 前缀 */
  private async commandPrefix(config: ResolvedRemoteConnection): Promise<string> {
    const bin = await this.npmBin(config);
    if (bin) return `export PATH=${shellQuote(bin)}:$PATH;\n`;
    return PATH_PREFIX;
  }

  /** 把 $HOME（含 ${HOME}/$HOME/ 形式）替换为真实绝对路径 */
  private async expandHome(config: ResolvedRemoteConnection, value: string): Promise<string> {
    if (!value.includes("$HOME") && !value.includes("${HOME}")) return value;
    const home = await this.home(config);
    return expandRemoteHome(value, home);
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
    const script = (await this.commandPrefix(config)) + parts.join("\n");

    return await this.runCommand(conn, script, options);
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
    const script = (await this.commandPrefix(config)) + (await this.expandHome(config, command));
    // ACP 长流会长时间存活：计入活跃命令，流关闭时释放，期间空闲回收器不得掐断连接
    conn.activeExecs += 1;
    return await new Promise<RemoteExecStream>((resolve, reject) => {
      conn.client.exec(script, (error, stream) => {
        if (error) {
          conn.activeExecs -= 1;
          reject(error);
          return;
        }
        const wrapped = stream as unknown as RemoteExecStream;
        const originalClose = wrapped.close.bind(wrapped);
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          conn.activeExecs -= 1;
        };
        wrapped.on("close", release);
        wrapped.close = () => {
          release();
          originalClose();
        };
        resolve(wrapped);
      });
    });
  }

  /**
   * 打开一个交互式 shell 会话（带 PTY），用于浏览器终端。
   * 与 execStream 的区别：这里走 conn.shell()，远端分配伪终端，
   * 因此 vim / htop / Tab 补全 / Ctrl-C 等 tty 语义都可用。
   * 流关闭时释放 activeExecs，空闲回收器不会掐断存活的终端。
   */
  async openShell(
    config: ResolvedRemoteConnection,
    options: { cols?: number; rows?: number; term?: string; cwd?: string } = {},
  ): Promise<RemoteShellStream> {
    const conn = await this.connect(config);
    conn.lastUsed = Date.now();
    // cwd 里的 $HOME 占位符要在回调外展开（expandHome 是 async）
    const cdCommand = options.cwd
      ? `cd ${shellQuote(await this.expandHome(config, options.cwd))}\n`
      : undefined;
    conn.activeExecs += 1;
    return await new Promise<RemoteShellStream>((resolve, reject) => {
      conn.client.shell(
        {
          term: options.term ?? "xterm-256color",
          cols: options.cols ?? 80,
          rows: options.rows ?? 24,
        },
        (error, stream) => {
          if (error) {
            conn.activeExecs -= 1;
            reject(error);
            return;
          }
          const wrapped = stream as unknown as RemoteShellStream;
          const originalClose = wrapped.close.bind(wrapped);
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            conn.activeExecs -= 1;
          };
          wrapped.on("close", release);
          wrapped.close = () => {
            release();
            originalClose();
          };
          // 切到目标目录：交互式 shell 的 PTY 已经起来，用 cd 命令即可，
          // 失败（远端无该目录）时保留默认 home，不阻断会话。
          if (cdCommand) wrapped.write(cdCommand);
          resolve(wrapped);
        },
      );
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

/**
 * 把远端路径占位符 $HOME / ${HOME} 展开为探测到的真实绝对路径。
 * 导出为纯函数以便单测覆盖；home 为空（探测失败）时保持原样，由调用方决定是否报错。
 * 注意：这个替换在 shellQuote 之前进行，所以被单引号包裹的占位符同样能被展开。
 */
export function expandRemoteHome(value: string, home: string): string {
  if (!home || (!value.includes("$HOME") && !value.includes("${HOME}"))) return value;
  const normalized = home.replace(/\/+$/, "");
  return value.replace(/\$\{HOME\}|\$HOME/g, normalized);
}

/** POSIX shell 单引号转义 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 轻量探测超时：登录 shell 探测失败时快速退回通用前缀，不拖慢真正的命令 */
const PROBE_TIMEOUT_MS = 8_000;

/**
 * 探测 npm 可执行文件并返回绝对路径（只取第一行）。
 * 依次尝试：登录 shell 的 PATH → 当前非登录 shell 的 PATH → 显式 source nvm.sh。
 * 第三步是关键：Ubuntu 的 .bashrc 对非交互 shell 提前 return，`sh -lc` / `bash -lc`
 * 都加载不到 nvm，必须显式 source "$HOME/.nvm/nvm.sh" 才能拿到 npm。
 * 找到后取 dirname 作为 npm bin 缓存；全找不到时返回空，退回通用 PATH_PREFIX。
 */
export const NPM_BIN_PROBE =
  "{ sh -lc 'command -v npm' 2>/dev/null; command -v npm 2>/dev/null; " +
  '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" 2>/dev/null && command -v npm 2>/dev/null; ' +
  "} | grep -m1 . || true";

/**
 * SSH exec 默认是非登录 shell，nvm / 自定义安装的 node 不在 PATH 里，导致 `npm` 找不到。
 * 这是 npm bin 探测失败时的兜底前缀：先把常见 node bin 目录前置（存在才加，幂等），
 * 仍找不到才在有限范围内 find。现在只在每条连接的首次探测失败时使用，不再是每条命令都跑。
 */
export const REMOTE_PATH_PREFIX =
  'for d in "$HOME/.nvm/versions/node/"*/bin "$HOME/.local/bin" /usr/local/bin /opt/node/bin ' +
  '/usr/local/node/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done; ' +
  'command -v npm >/dev/null 2>&1 || for n in $(find "$HOME/.nvm" /usr/local "$HOME/.local" -maxdepth 4 -type f -name npm 2>/dev/null | head -5); do ' +
  'd=$(dirname "$n"); PATH="$d:$PATH"; done; ' +
  'export PATH; ';

/** 内部别名，保持既有引用不变 */
const PATH_PREFIX = REMOTE_PATH_PREFIX;

/** 进程内共享单例：宿主创建一次，所有子系统复用 */
let sharedManager: RemoteConnectionManager | undefined;

export function getRemoteConnections(): RemoteConnectionManager {
  if (!sharedManager) sharedManager = new RemoteConnectionManager();
  return sharedManager;
}

export function setRemoteConnections(manager: RemoteConnectionManager | undefined): void {
  sharedManager = manager;
}
