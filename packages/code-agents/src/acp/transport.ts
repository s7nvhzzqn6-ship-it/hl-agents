import { spawn } from "node:child_process";
import { type AgentRuntimeEnv, agentRuntimeEnv, agentSpawnSpec } from "../wsl-runtime.ts";
import { getRemoteConnections, shellQuote, type RemoteExecStream } from "@hl/harness";

/** 统一的可读写通道：本地为 ChildProcess 的三条流，远端为 ssh2 exec 流 */
interface Channel {
  stdin: { write(data: string): boolean; writable: boolean };
  stdout: { on(event: "data", cb: (chunk: Buffer) => void): unknown };
  stderr: { on(event: "data", cb: (chunk: Buffer) => void): unknown };
  pid?: number;
  kill(signal?: NodeJS.Signals): void;
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(method: string, error: RpcError) {
    super(`${method}: ${error.message}`);
    this.name = "AcpRpcError";
    this.code = error.code;
    this.data = error.data;
  }
}

export interface TransportOptions {
  exe: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (text: string) => void;
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  /** 执行手运行环境；wsl 时通过 wsl.exe 在 Linux 中启动 */
  runtime?: AgentRuntimeEnv;
  /**
   * 需要传进 WSL 的环境变量名。WSL 不会自动导入 Windows 环境变量，
   * 只有在这里声明的键才会经 WSLENV 送到发行版内的进程。
   */
  envKeys?: string[];
}

/**
 * ACP 的 JSONL 传输。
 *
 * 只按 \n 切分记录（ACP 是严格 JSONL），不用 readline —— readline 会额外按
 * U+2028 / U+2029 切分，而这两个字符在 JSON 字符串里是合法的。
 */
export class AcpTransport {
  private readonly child: Channel;
  private readonly options: TransportOptions;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private readonly exitListeners: Array<(code: number | null) => void> = [];

  constructor(options: TransportOptions) {
    this.options = options;
    const runtime = options.runtime ?? agentRuntimeEnv("windows");
    if (runtime.environment === "remote" && runtime.remote) {
      this.child = this.openRemoteChannel(options, runtime.remote);
    } else {
      const spec = agentSpawnSpec({
        exe: options.exe,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        envKeys: options.envKeys,
        runtime,
      });
      const child = spawn(spec.command, spec.args, {
        ...spec.options,
        stdio: ["pipe", "pipe", "pipe"],
      });
      // 在原始 ChildProcess 上订阅：包装后的 channel 没有 on()，挂上去会静默失效。
      child.on("error", (error) => this.failAll(error));
      child.on("close", (code) => this.onClosed(code));
      this.child = {
        stdin: child.stdin!,
        stdout: child.stdout!,
        stderr: child.stderr!,
        get pid() { return child.pid; },
        kill: (signal) => child.kill(signal),
      };
    }

    this.child.stdout.on("data", (chunk: Buffer) => this.consume(chunk.toString()));
    this.child.stderr.on("data", (chunk: Buffer) => {
      options.onStderr?.(chunk.toString());
    });
  }

  private onClosed(code: number | null): void {
    this.closed = true;
    this.failAll(new Error(`agent process exited (code=${code})`));
    for (const listener of this.exitListeners) listener(code);
  }

  /** 远端：用 ssh2 exec 起 ACP 进程，把流适配成统一通道 */
  private openRemoteChannel(
    options: TransportOptions,
    remote: import("@hl/harness").ResolvedRemoteConnection,
  ): Channel {
    const envParts = Object.entries(options.env ?? {})
      .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      .map(([key, value]) => `export ${key}=${shellQuote(String(value ?? ""))}`);
    const cmdParts = [
      ...(options.cwd ? [`cd ${shellQuote(options.cwd)}`] : []),
      ...envParts,
      `exec ${shellQuote(options.exe)} ${options.args.map(shellQuote).join(" ")}`,
    ];
    const command = cmdParts.join(" && ");

    // exec 返回 Promise，构造期间无法 await；用一个就绪队列缓存 stdin 写入。
    const pendingWrites: string[] = [];
    let stream: RemoteExecStream | undefined;
    let writable = false;
    const channel: Channel = {
      stdin: {
        // 未就绪时也要报告可写：write 内部会缓存到 pendingWrites，
        // 若这里返回 false，request()/send() 会把 initialize 等首帧消息直接丢弃。
        get writable() { return true; },
        write: (data: string) => {
          if (stream && writable) return stream.write(data);
          pendingWrites.push(data);
          return true;
        },
      },
      stdout: { on: (_event, cb) => { void ready.then((s) => s.on("data", (c: Buffer) => cb(c))).catch(() => undefined); } },
      stderr: { on: (_event, cb) => { void ready.then((s) => s.stderr?.on("data", (c: Buffer) => cb(c))).catch(() => undefined); } },
      kill: () => { stream?.close(); },
    };
    const ready = getRemoteConnections()
      .execStream(remote, command)
      .then((s) => {
        stream = s;
        writable = true;
        for (const data of pendingWrites) s.write(data);
        pendingWrites.length = 0;
        s.on("error", (error: Error) => this.failAll(error));
        s.on("close", () => this.onClosed(null));
        return s;
      })
      .catch((error) => {
        this.failAll(error instanceof Error ? error : new Error(String(error)));
        throw error;
      });
    // 构造期无法 await；订阅方可能不 catch，兜底吞掉 rejection，避免 unhandled rejection
    void ready.catch(() => undefined);
    return channel;
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListeners.push(listener);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error);
    this.pending.clear();
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const raw = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (raw.trim()) this.dispatch(raw);
      index = this.buffer.indexOf("\n");
    }
  }

  private dispatch(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.options.onStderr?.(`[acp] non-JSON line: ${raw.slice(0, 200)}\n`);
      return;
    }

    const id = message.id as number | undefined;
    const method = message.method as string | undefined;

    if (id !== undefined && method) {
      void this.handleInboundRequest(id, method, (message.params ?? {}) as Record<string, unknown>);
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (message.error) pending.reject(new AcpRpcError(pending.method, message.error as RpcError));
      else pending.resolve(message.result);
      return;
    }
    if (method) {
      this.options.onNotification(method, (message.params ?? {}) as Record<string, unknown>);
    }
  }

  private async handleInboundRequest(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = await this.options.onRequest(method, params);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("agent process already exited"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  kill(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (process.platform === "win32" && this.child.pid) {
        // .cmd / wsl.exe 都会再拉起一层子进程，只 kill 包装层会留下孤儿。
        // WSL 下 child.pid 是 wsl.exe 的 Windows PID，绝不能拿去发行版里 kill。
        spawn("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }).on("error", () => this.child.kill());
      } else {
        this.child.kill("SIGTERM");
      }
    } catch {
      this.child.kill();
    }
  }
}
