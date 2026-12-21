import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import type { FrpConfig, FrpStatus } from "@hl/contracts";

/**
 * 云端映射（frp）客户端管理。
 *
 * - 配置由界面写入，持久化到 userData/desktop.json（见 client.ts）
 * - frpc 二进制随应用打包，按平台/架构取对应文件
 * - 主进程持有子进程，负责启动、停止、断线重连与状态推送
 * - frpc 的 localPort 永远取内嵌 host 的实际端口，不需要用户填写
 */

type StatusListener = (status: FrpStatus) => void;

const DIST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_DIR = app.isPackaged
  ? process.resourcesPath
  : path.join(DIST_DIR, "..", "resources");

function frpcBinaryName(): string {
  const platform = process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (platform === "win32") return `frpc-win32-${arch}.exe`;
  if (platform === "darwin") return `frpc-darwin-${arch}`;
  return `frpc-linux-${arch}`;
}

function resolveFrpcPath(): string {
  return path.join(RESOURCE_DIR, "bin", frpcBinaryName());
}

function maskToken(config: FrpConfig): FrpConfig {
  const token = config.token.trim();
  return {
    ...config,
    token: token ? token.slice(0, 4) + "****" + token.slice(-4) : "",
  };
}

export function normalizeFrpConfig(input: unknown): FrpConfig | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const serverAddr = typeof raw.serverAddr === "string" ? raw.serverAddr.trim() : "";
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  const publicUrl = typeof raw.publicUrl === "string" ? raw.publicUrl.trim() : "";
  const serverPort = Number(raw.serverPort);
  const remotePort = Number(raw.remotePort);
  if (!serverAddr || !token) return null;
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) return null;
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return null;
  if (publicUrl && !/^https?:\/\//i.test(publicUrl)) return null;
  return {
    enabled: raw.enabled === true,
    serverAddr,
    serverPort,
    token,
    remotePort,
    publicUrl,
  };
}

export class FrpManager {
  private config: FrpConfig | null = null;
  private localPort = 0;
  private child: ChildProcess | null = null;
  private state: FrpStatus["state"] = "stopped";
  private message = "";
  private manuallyStopped = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<StatusListener>();

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.status());
    return () => this.listeners.delete(listener);
  }

  status(): FrpStatus {
    return {
      supported: true,
      enabled: this.config?.enabled ?? false,
      state: this.state,
      message: this.message || undefined,
      ...(this.config ? { config: maskToken(this.config) } : {}),
    };
  }

  /** 主进程拿到配置后调用；不立即连接，等 host 就绪拿到实际端口再 start */
  configure(config: FrpConfig | null): void {
    this.config = config ? normalizeFrpConfig(config) : null;
    if (!this.config?.enabled) {
      this.stop();
      return;
    }
    if (this.localPort > 0) void this.start();
  }

  /** 内嵌 host 就绪后回调，port 是实际监听端口（端口占用时会是随机端口） */
  setLocalPort(port: number): void {
    this.localPort = port;
    if (this.config?.enabled) void this.start();
  }

  /** 当前生效的云端访问地址（用于注入 host 的 Host 白名单和配对链接） */
  publicUrl(): string {
    return this.config?.enabled ? this.config.publicUrl : "";
  }

  private emit(): void {
    const snapshot = this.status();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private setState(state: FrpStatus["state"], message: string): void {
    this.state = state;
    this.message = message;
    this.emit();
  }

  private configFile(): string {
    return path.join(app.getPath("userData"), "frpc.toml");
  }

  private async writeConfig(): Promise<void> {
    const config = this.config;
    if (!config) throw new Error("尚未配置云端映射");
    const body = [
      `serverAddr = ${JSON.stringify(config.serverAddr)}`,
      `serverPort = ${config.serverPort}`,
      `auth.token = ${JSON.stringify(config.token)}`,
      "",
      "[[proxies]]",
      'name = "hl-agents"',
      'type = "tcp"',
      'localIP = "127.0.0.1"',
      `localPort = ${this.localPort}`,
      `remotePort = ${config.remotePort}`,
      "",
    ].join("\n");
    await mkdir(path.dirname(this.configFile()), { recursive: true, mode: 0o700 });
    await writeFile(this.configFile(), body, { mode: 0o600 });
  }

  async start(): Promise<void> {
    if (!this.config?.enabled) return;
    if (!this.localPort) {
      this.setState("error", "本地服务尚未就绪，请稍后重试");
      return;
    }
    if (this.child && !this.child.killed) return;
    const binary = resolveFrpcPath();
    if (!existsSync(binary)) {
      this.setState("error", `找不到 frpc 程序：${binary}`);
      return;
    }

    try {
      await this.writeConfig();
    } catch (error) {
      this.setState("error", error instanceof Error ? error.message : String(error));
      return;
    }

    this.manuallyStopped = false;
    this.setState("starting", "正在连接云端…");
    const child = spawn(binary, ["-c", this.configFile()], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      cwd: path.dirname(binary),
    });
    this.child = child;

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    // 日志分块时单次 chunk 可能截断关键字，累积缓冲后再匹配
    let stdoutLog = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutLog = (stdoutLog + chunk).slice(-8000);
      if (/login to server success|start proxy success/i.test(stdoutLog)) {
        this.markConnected();
      }
    });
    // 兜底：日志匹配可能因缓冲/编码漏掉，直接 TCP 探测云端映射端口是否可连通
    const probeConfig = this.config;
    const probeTimer = setTimeout(() => {
      if (probeConfig) void this.probeConnected(probeConfig, child);
    }, 2500);
    child.once("exit", () => clearTimeout(probeTimer));
    child.on("error", (error) => {
      this.setState("error", "frpc 启动失败：" + error.message);
      this.scheduleRestart();
    });
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.manuallyStopped) {
        this.setState("stopped", "");
        return;
      }
      const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
      this.setState("error", detail ? `云端连接断开：${detail}` : `云端连接断开（code ${code}）`);
      this.scheduleRestart();
    });
  }

  /** 只有状态仍是 starting 时才推进到 running，避免被后续探测覆盖错误状态 */
  private markConnected(): void {
    if (this.state !== "starting") return;
    this.setState("running", "已连接云端");
  }

  /** TCP 探测云端映射端口；连得上说明 frpc 已把本地服务注册到云端 */
  private async probeConnected(config: FrpConfig, expectedChild: ChildProcess): Promise<void> {
    if (this.child !== expectedChild || this.state !== "starting") return;
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({
        host: config.serverAddr,
        port: config.remotePort,
      });
      const finish = (result: boolean): void => {
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(4000);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    });
    if (ok) this.markConnected();
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.manuallyStopped || !this.config?.enabled) return;
    this.setState("starting", "云端连接断开，5 秒后重连…");
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start();
    }, 5000);
  }

  stop(): void {
    this.manuallyStopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child && !child.killed) child.kill();
    this.setState("stopped", "");
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
  }
}

export const frpManager = new FrpManager();
