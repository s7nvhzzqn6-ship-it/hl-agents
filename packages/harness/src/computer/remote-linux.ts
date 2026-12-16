import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  getRemoteConnections,
  shellQuote,
  type ExecResult,
  type RemoteExecStream,
  type ResolvedRemoteConnection,
} from "../remote/index.ts";
import { InputArbiter, LINUX_USER_MONITOR_PY } from "./input-monitor.ts";
import {
  ComputerError,
  actionToPs,
  type ComputerAction,
  type ComputerBackend,
  type ComputerScriptName,
  type GuardPayload,
  type PsResult,
  type RunPsOptions,
} from "./backend.ts";
import { LINUX_HELPER_PY } from "./linux-helper.ts";
import {
  createLiveStreamFromDuplex,
  normalizeLiveConfig,
} from "./live-stream.ts";
import { defaultComputerStateDir, type ComputerStopReason } from "./state.ts";

/** 远端 helper / 状态目录（与内联 Python helper 的默认 STATE_DIR 保持一致） */
export const REMOTE_HELPER_DIR = "/tmp/hl-computer";
export const REMOTE_HELPER_PATH = `${REMOTE_HELPER_DIR}/hl-computer.py`;
export const REMOTE_SHOTS_DIR = `${REMOTE_HELPER_DIR}/shots`;

export interface RemoteLinuxTransport {
  /** 构建/更新通道都省略；测试传输层不提供流式通道时实时画面会给出明确错误 */
  exec(
    script: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ExecResult>;
  /** 分通道提供：实时桌面流（SSH exec 双工流） */
  openStream?(script: string): Promise<RemoteExecStream>;
  mkdirp(path: string): Promise<void>;
  writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void>;
  readFile(path: string): Promise<Buffer>;
  unlink(path: string): Promise<void>;
}

function sftpOf(config: ResolvedRemoteConnection) {
  return getRemoteConnections().sftp(config);
}

/** 默认传输：复用宿主现有的 SSH 长连接（RemoteConnectionManager） */
export function createRemoteLinuxTransport(
  config: ResolvedRemoteConnection,
): RemoteLinuxTransport {
  const manager = getRemoteConnections();
  return {
    exec: (script, options) =>
      manager.exec(config, script, {
        timeoutMs: options?.timeoutMs ?? 30_000,
        signal: options?.signal,
      }),
    openStream: (script) => manager.execStream(config, script),
    async mkdirp(target) {
      const sftp = await sftpOf(config);
      const parts = target.split("/").filter(Boolean);
      let current = "";
      for (const part of parts) {
        current += "/" + part;
        await new Promise<void>((resolve) => {
          sftp.mkdir(current, { mode: 0o755 }, () => resolve());
        });
      }
    },
    async writeFile(target, data, options) {
      const sftp = await sftpOf(config);
      await new Promise<void>((resolve, reject) => {
        sftp.writeFile(
          target,
          data,
          { mode: options?.mode ?? 0o644 },
          (error: Error | null | undefined) => (error ? reject(error) : resolve()),
        );
      });
    },
    async readFile(target) {
      const sftp = await sftpOf(config);
      return await new Promise<Buffer>((resolve, reject) => {
        sftp.readFile(target, (error: Error | null | undefined, data: Buffer) =>
          error ? reject(error) : resolve(data),
        );
      });
    },
    async unlink(target) {
      const sftp = await sftpOf(config);
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(target, (error: Error | null | undefined) =>
          error ? reject(error) : resolve(),
        );
      });
    },
  };
}

export interface RemoteLinuxBackendOptions {
  /** 解析远端连接（凭证在首次使用时由宿主从 vault 解出） */
  resolve: () => Promise<ResolvedRemoteConnection | undefined>;
  /** 远端连接 id，用于本机截图缓存目录与调试信息 */
  connectionId?: string;
  /** 测试注入的传输层；提供时不建立真实 SSH */
  transport?: RemoteLinuxTransport;
  /** 本机截图缓存目录（可选）；默认放在系统临时目录下按连接隔离 */
  stateDir?: string;
}

/** 默认上传缓存：同一远端连接在整个宿主进程内只上传一次 helper */
const defaultUploads = new Map<string, Promise<void>>();
const injectedUploads = new WeakMap<RemoteLinuxTransport, Promise<void>>();

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
}

/**
 * 远端 Linux（GNOME Wayland / X11）电脑操作后端。
 * 协议与 Windows 后端对齐：工具层仍然发送 capture.ps1 / input.ps1 / observe.ps1 动作，
 * 由内联 Python helper 在远端落地：gnome-screenshot 截图、/dev/uinput 键鼠、AT-SPI 控件树，
 * 截图经 SFTP 拉回宿主保存后内联给模型，急停标记与提示条进程留在远端。
 */
export function createRemoteLinuxBackend(options: RemoteLinuxBackendOptions): ComputerBackend {
  const connectionId = options.connectionId ?? "remote";
  const localStateDir =
    options.stateDir ?? join(defaultComputerStateDir(), "remote", safeSegment(connectionId));

  async function resolveConfig(): Promise<ResolvedRemoteConnection> {
    if (options.transport) {
      return {
        id: connectionId,
        host: "mock",
        port: 22,
        user: "root",
        auth: "password",
      };
    }
    const config = await options.resolve();
    if (!config) {
      throw new ComputerError(
        "COMPUTER_FAILED",
        "远端电脑操作不可用：工作区绑定的 SSH 连接未配置或凭证无法解析",
      );
    }
    return config;
  }

  function transportFor(config: ResolvedRemoteConnection): RemoteLinuxTransport {
    return options.transport ?? createRemoteLinuxTransport(config);
  }

  function uploadKeyFor(config: ResolvedRemoteConnection): string {
    return `${config.id}|${config.host}|${config.port}|${config.user}`;
  }

  async function ensureHelper(
    config: ResolvedRemoteConnection,
    transport: RemoteLinuxTransport,
  ): Promise<void> {
    const upload = async (): Promise<void> => {
      await transport.mkdirp(REMOTE_HELPER_DIR);
      await transport.mkdirp(REMOTE_SHOTS_DIR);
      await transport.writeFile(REMOTE_HELPER_PATH, LINUX_HELPER_PY, { mode: 0o755 });
      await transport.exec(
        `chmod 777 ${shellQuote(REMOTE_HELPER_DIR)} ${shellQuote(REMOTE_SHOTS_DIR)} && chmod 755 ${shellQuote(REMOTE_HELPER_PATH)}`,
        { timeoutMs: 15_000 },
      );
    };
    if (options.transport) {
      let pending = injectedUploads.get(transport);
      if (!pending) {
        pending = upload().catch((error) => {
          injectedUploads.delete(transport);
          throw error;
        });
        injectedUploads.set(transport, pending);
      }
      await pending;
      return;
    }
    const key = uploadKeyFor(config);
    let pending = defaultUploads.get(key);
    if (!pending) {
      pending = upload().catch((error) => {
        defaultUploads.delete(key);
        throw error;
      });
      defaultUploads.set(key, pending);
    }
    await pending;
  }

  // 预热：创建后端时立即上传 helper，和模型首 token 并行，避免首个截图等待上传。
  void (async () => {
    try {
      const config = await resolveConfig();
      if (config) await ensureHelper(config, transportFor(config));
    } catch {
      // 首次动作仍会自动重试上传，这里只做加速
    }
  })();

  function encodePayload(payload: object): string {
    return Buffer.from(JSON.stringify(payload ?? {}), "utf8").toString("base64");
  }

  async function helperCall(
    helperArgs: string[],
    callOptions: { timeoutMs?: number; signal?: AbortSignal; retryOnMissingHelper?: boolean } = {},
  ): Promise<PsResult> {
    const config = await resolveConfig();
    const transport = transportFor(config);
    await ensureHelper(config, transport);
    const command =
      `python3 ${shellQuote(REMOTE_HELPER_PATH)} ` +
      helperArgs.map((arg) => shellQuote(arg)).join(" ");
    const execTimeoutMs = (callOptions.timeoutMs ?? 30_000) + 5_000;
    let result = await transport.exec(command, {
      timeoutMs: execTimeoutMs,
      signal: callOptions.signal,
    });
    // 远端 /tmp 被清理后自动重新上传一次
    if (
      callOptions.retryOnMissingHelper !== false &&
      result.code !== 0 &&
      /No such file or directory|can't open file/i.test(result.stderr ?? "")
    ) {
      if (options.transport) injectedUploads.delete(transport);
      else defaultUploads.delete(uploadKeyFor(config));
      await ensureHelper(config, transport);
      result = await transport.exec(command, {
        timeoutMs: execTimeoutMs,
        signal: callOptions.signal,
      });
    }
    if (result.timedOut) {
      throw new ComputerError("TIMEOUT", "电脑操作执行超时（远端 Linux 桌面无响应）");
    }
    const lines = (result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[index] ?? "");
      } catch {
        continue;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { ok?: unknown }).ok === "boolean"
      ) {
        const record = parsed as PsResult;
        if (record.ok) return record;
        const message =
          typeof record.error === "string" && record.error
            ? record.error
            : "远端 Linux 电脑操作失败";
        throw new ComputerError("COMPUTER_FAILED", `电脑操作执行失败：${message}`);
      }
    }
    const detail = (result.stderr ?? "").trim();
    throw new ComputerError(
      "COMPUTER_FAILED",
      `远端电脑操作 helper 失败（退出码 ${result.code ?? "?"}）` +
        (detail ? `：${detail.slice(0, 300)}` : "（无输出）"),
    );
  }

  async function capture(payload: Record<string, unknown>, runOptions?: RunPsOptions): Promise<PsResult> {
    const localOutPath = String(payload.outPath ?? "");
    if (!localOutPath) {
      throw new ComputerError("COMPUTER_FAILED", "截图缺少输出路径");
    }
    const remoteOut = `${REMOTE_SHOTS_DIR}/shot-${Date.now()}-${randomBytes(4).toString("hex")}.png`;
    const result = await helperCall(
      [
        "run",
        "capture.ps1",
        encodePayload({ ...payload, outPath: remoteOut, inlineBase64: true }),
      ],
      { signal: runOptions?.signal, timeoutMs: 30_000 },
    );
    const inline = typeof result.imageBase64 === "string" ? result.imageBase64 : "";
    if (inline) {
      // 内联字节随 helper 的 JSON 一起回来，省掉 SFTP readFile + unlink 两次往返
      try {
        await mkdir(dirname(localOutPath), { recursive: true });
        await writeFile(localOutPath, Buffer.from(inline, "base64"));
      } catch (error) {
        throw new ComputerError(
          "COMPUTER_FAILED",
          `无法写入本地截图：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const { imageBase64: _b64, imageMime: _mime, ...rest } = result;
      return rest;
    }
    // 回退：helper 太旧不支持内联时仍走 SFTP
    try {
      const config = await resolveConfig();
      const data = await transportFor(config).readFile(remoteOut);
      await mkdir(dirname(localOutPath), { recursive: true });
      await writeFile(localOutPath, data);
    } catch (error) {
      throw new ComputerError(
        "COMPUTER_FAILED",
        `无法取回远端截图：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      try {
        const config = await resolveConfig();
        await transportFor(config).unlink(remoteOut);
      } catch {
        // 清理失败不影响截图
      }
    }
    return result;
  }

  const USER_MONITOR_PATH = `${REMOTE_HELPER_DIR}/user-monitor.py`;
  let userArbiter: InputArbiter | undefined;
  let userStream: RemoteExecStream | undefined;
  const ensureUserMonitor = async (): Promise<InputArbiter> => {
    if (userArbiter) return userArbiter;
    const config = await resolveConfig();
    if (!config) throw new ComputerError("COMPUTER_UNSUPPORTED", "远端连接未配置，无法监听用户接管");
    const transport = transportFor(config);
    await transport.writeFile(USER_MONITOR_PATH, LINUX_USER_MONITOR_PY, { mode: 0o755 });
    const openStream = transport.openStream;
    if (!openStream) throw new ComputerError("COMPUTER_UNSUPPORTED", "当前远端连接不支持流式输入监听");
    const stream = await openStream.call(transport, `python3 ${shellQuote(USER_MONITOR_PATH)}`);
    const arbiter = new InputArbiter();
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const raw = JSON.parse(line) as { kind?: string; tagged?: boolean; escape?: boolean };
          if (!raw.kind || raw.kind === "error") continue;
          arbiter.observe(
            {
              kind: raw.kind as "key_down" | "key_up" | "mouse_down" | "mouse_up" | "mouse_move" | "scroll",
              tagged: raw.tagged === true,
              escape: raw.escape === true,
              t: Date.now() / 1000,
            },
            true,
          );
        } catch { /* ignore */ }
      }
    });
    stream.on("close", () => {
      if (userArbiter === arbiter) {
        userArbiter = undefined;
        userStream = undefined;
      }
    });
    userArbiter = arbiter;
    userStream = stream;
    return arbiter;
  };

  return {
    platform: "linux",
    supported: true,
    target: "remote",
    stateDir: localStateDir,

    async runPs(
      script: ComputerScriptName,
      payload: Record<string, unknown>,
      runOptions?: RunPsOptions,
    ): Promise<PsResult> {
      if (script === "capture.ps1") return await capture(payload, runOptions);
      return await helperCall(["run", script, encodePayload(payload)], {
        signal: runOptions?.signal,
        timeoutMs: runOptions?.timeoutMs ?? 30_000,
      });
    },

    async executeBatch(actions: ComputerAction[], runOptions?: RunPsOptions): Promise<PsResult[]> {
      if (actions.length === 0) return [];
      const items = actions.map((action) => {
        const { script, payload } = actionToPs(action);
        const isShot = script === "capture.ps1";
        const remoteOut = isShot
          ? `${REMOTE_SHOTS_DIR}/shot-${Date.now()}-${randomBytes(4).toString("hex")}.png`
          : undefined;
        return {
          script,
          payload: encodePayload({
            ...payload,
            ...(remoteOut ? { outPath: remoteOut, inlineBase64: true } : {}),
          }),
          localOut: isShot ? String((action as { outPath?: string }).outPath ?? "") : undefined,
        };
      });
      const config = await resolveConfig();
      const transport = transportFor(config);
      const encoded = encodePayload(
        items.map((item) => ({ script: item.script, payload: item.payload })),
      );
      // 单次 exec 执行全部动作
      const result = await helperCall(["batch", encoded], {
        signal: runOptions?.signal,
        timeoutMs: (runOptions?.timeoutMs ?? 30_000) + actions.length * 10_000,
      });
      // helper 协议：{"ok":true,"batch":true,"results":[...]}
      const raw = Array.isArray(result.results) ? (result.results as PsResult[]) : [];
      const out: PsResult[] = [];
      for (let index = 0; index < actions.length; index += 1) {
        const record = raw[index] ?? { ok: false, error: "batch 未返回结果" };
        const localOut = items[index]?.localOut;
        const inline = typeof record.imageBase64 === "string" ? record.imageBase64 : "";
        if (localOut && inline) {
          try {
            await mkdir(dirname(localOut), { recursive: true });
            await writeFile(localOut, Buffer.from(inline, "base64"));
          } catch {
            // 写本地失败由工具层再截图兜底
          }
        }
        // 保留 imageBase64/imageMime：工具层 computer_batch 靠这两个字段把最后一帧
        // 直接构造成视觉输入（见 backend.ts 的 executeBatch 契约）。本地文件只是存档兜底。
        out.push(record);
      }
      return out;
    },

    async openLiveStream(liveConfig, handlers) {
      const config = await resolveConfig();
      const transport = transportFor(config);
      if (!transport.openStream) {
        throw new ComputerError(
          "COMPUTER_UNSUPPORTED",
          "当前远端连接不支持实时画面流（缺少 SSH 流式通道）",
        );
      }
      await ensureHelper(config, transport);
      const cfg = normalizeLiveConfig(liveConfig);
      const encodedConfig = encodePayload(cfg);
      const command =
        `python3 ${shellQuote(REMOTE_HELPER_PATH)} _live ${shellQuote(encodedConfig)}`;
      const execStream = await transport.openStream(command);
      let stderrTail = "";
      execStream.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-2000);
      });
      const dropUploadCache = (): void => {
        if (/No such file or directory|can't open file/i.test(stderrTail)) {
          if (options.transport) injectedUploads.delete(transport);
          else defaultUploads.delete(uploadKeyFor(config));
        }
      };
      return createLiveStreamFromDuplex(
        {
          writeLine(line) {
            try {
              execStream.write(line + "\n");
            } catch {
              // 流可能已结束
            }
          },
          close() {
            try {
              execStream.close();
            } catch {
              // 流可能已结束
            }
          },
          onData(callback) {
            execStream.on("data", callback);
          },
          onError(callback) {
            execStream.on("error", callback);
          },
          onClose(callback) {
            execStream.on("close", () => {
              dropUploadCache();
              callback({ stderr: stderrTail });
            });
          },
        },
        cfg,
        handlers,
      );
    },

    async ensureGuard(payload?: GuardPayload): Promise<boolean> {
      try {
        const res = await helperCall(
          ["guard-start", encodePayload((payload ?? {}) as Record<string, unknown>)],
          { timeoutMs: 12_000 },
        );
        return res.running === true;
      } catch {
        // 提示条是安全提示，不是动作前置条件
        return false;
      }
    },

    userInterrupt: async () => {
      try {
        const arbiter = await ensureUserMonitor();
        return arbiter.consumeInterrupt();
      } catch {
        return false;
      }
    },
    async stopGuard(stopOptions?: { hard?: boolean }): Promise<{ killed: boolean; hard: boolean }> {
      userStream?.close();
      userStream = undefined;
      userArbiter = undefined;
      const hard = stopOptions?.hard === true;
      const res = await helperCall(["guard-stop", hard ? "1" : "0"], { timeoutMs: 12_000 });
      return { killed: res.killed === true, hard };
    },

    async guardState(): Promise<{
      running: boolean;
      pid?: number;
      stopped: boolean;
      stateDir: string;
      sessionLocked?: boolean;
    }> {
      const res = await helperCall(["guard-state"], { timeoutMs: 12_000 });
      return {
        running: res.running === true,
        ...(typeof res.pid === "number" ? { pid: res.pid } : {}),
        stopped: res.stopped === true,
        stateDir: localStateDir,
        ...(typeof res.sessionLocked === "boolean" ? { sessionLocked: res.sessionLocked } : {}),
      };
    },

    async isStopped(): Promise<boolean> {
      const res = await helperCall(["state"], { timeoutMs: 12_000 });
      return res.stopped === true;
    },

    async stopReason(): Promise<ComputerStopReason | null> {
      const res = await helperCall(["state"], { timeoutMs: 12_000 });
      if (res.stopped !== true) return null;
      return (typeof res.reason === "string" && res.reason
        ? res.reason
        : "unknown") as ComputerStopReason;
    },

    async requestStop(reason = "agent"): Promise<void> {
      await helperCall(["stop", reason || "agent"], { timeoutMs: 12_000 });
    },

    async clearStop(): Promise<void> {
      await helperCall(["clear-stop"], { timeoutMs: 12_000 });
    },
  };
}
