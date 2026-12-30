import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, utilityProcess, type UtilityProcess } from "electron";
import { browserController } from "./browser-view.ts";
import { injectMacInput } from "./mac-input.ts";
import { WebRtcPeerController } from "./webrtc-peer-main.ts";
import type { P2pMainEvent } from "./p2p-rpc.ts";
import type {
  HostEvent,
  InboxView,
  ScheduledTasksView,
  UpdateStatusView,
  WorkflowsView,
} from "@hl/contracts";

/**
 * 主进程侧的 utilityProcess 客户端。
 * 只暴露桌面壳真正用到的 host 能力，其余逻辑（会话、工具、SSE）仍走 HTTP。
 */

type RpcRequest = { type: "rpcRequest"; id: string; method: string; args?: unknown[] };
type RpcResult = { type: "rpcResult"; id: string; ok: boolean; value?: unknown; error?: string };
type HostMessage =
  | { type: "ready"; port: number }
  | { type: "event"; event: HostEvent }
  | { type: "error"; message: string }
  | { type: "notify"; method: string; args?: unknown[] }
  | { type: "p2pEvent"; event: P2pMainEvent }
  | RpcRequest
  | RpcResult;

export interface EmbeddedHostClient {
  port: number;
  close(): Promise<void>;
  subscribeHostEvents(listener: (event: HostEvent) => void): () => void;
  inboxView(): Promise<InboxView>;
  workflowsView(): Promise<WorkflowsView>;
  scheduledTasksView(): Promise<ScheduledTasksView>;
}

/** 内嵌 Host 专属日志：启动/退出、stderr、崩溃堆栈与内存快照都落到这里 */
export function desktopHostLogPath(): string {
  const home = process.env.HL_HOME?.trim() || path.join(os.homedir(), ".hl");
  return path.join(home, "logs", "desktop-host.log");
}

export function appendDesktopHostLog(line: string): void {
  try {
    const file = desktopHostLogPath();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (statSync(file).size > 5 * 1024 * 1024) renameSync(file, file + ".1");
    } catch {
      // 文件不存在或轮转失败都不影响写日志
    }
    appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch {
    // 日志失败绝不能影响桌面主流程
  }
}

export function startEmbeddedHostProcess(options: {
  devUiUrl?: string;
  version: string;
  relaunch(): void;
  updater: {
    check(): Promise<UpdateStatusView>;
    download(): Promise<{ started: boolean; message?: string }>;
  };
  /** 隐藏 WebRTC peer 页与 preload 的产物路径（打包/开发均由 dist 提供） */
  p2pPeer?: { preloadPath: string; pagePath: string };
  /** 内嵌 Host 进程退出回调（含主动关闭 exit）；期望退出由调用方判断 expected */
  onExit?: (info: { code: number | null; expected: boolean; uptimeMs: number }) => void;
}): Promise<EmbeddedHostClient> {
  const entry = fileURLToPath(new URL("./embedded-host.mjs", import.meta.url));
  const logFile = desktopHostLogPath();
  appendDesktopHostLog(`starting embedded host entry=${entry} packaged=${app.isPackaged ? "1" : "0"}`);
  const child: UtilityProcess = utilityProcess.fork(entry, [], {
    serviceName: "hl-embedded-host",
    stdio: "pipe",
    env: {
      ...process.env,
      HL_DESKTOP_VERSION: options.version,
      HL_DESKTOP_PACKAGED: app.isPackaged ? "1" : "0",
      HL_DESKTOP_RESOURCES: process.resourcesPath ?? "",
      HL_DESKTOP_APP_PATH: app.getAppPath(),
      HL_DESKTOP_HOST_LOG: logFile,
      ...(options.devUiUrl ? { HL_DESKTOP_UI_URL: options.devUiUrl } : {}),
    },
  });
  const startedAt = Date.now();
  let expectedExit = false;
  let exitNotified = false;
  const forwardOutput = (
    stream: NodeJS.ReadableStream | null | undefined,
    target: NodeJS.WriteStream,
    prefix: string,
  ): void => {
    if (!stream) return;
    stream.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      target.write(text);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) appendDesktopHostLog(prefix + line);
      }
    });
  };
  forwardOutput(child.stdout, process.stdout, "[host-out] ");
  forwardOutput(child.stderr, process.stderr, "[host-err] ");

  let sequence = 0;
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const listeners = new Set<(event: HostEvent) => void>();
  let resolveReady: ((value: { port: number }) => void) | null = null;
  let rejectReady: ((error: Error) => void) | null = null;
  let ready = false;
  const readyPromise = new Promise<{ port: number }>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function post(message: HostMessage): void {
    try {
      child.postMessage(message);
    } catch {
      // utilityProcess 可能已经退出，忽略收尾阶段的消息
    }
  }

  const peerController = new WebRtcPeerController({
    preloadPath:
      options.p2pPeer?.preloadPath ??
      fileURLToPath(new URL("./webrtc-peer-preload.cjs", import.meta.url)),
    pagePath:
      options.p2pPeer?.pagePath ??
      fileURLToPath(new URL("./webrtc-peer.html", import.meta.url)),
    onEvent: (event) => {
      try {
        post({ type: "p2pEvent", event });
      } catch {
        // utilityProcess may already be gone
      }
    },
    logger: (event) => {
      process.stderr.write("[desktop] p2p: " + JSON.stringify(event) + "\n");
    },
  });

  function handleNotify(method: string, args: unknown[] | undefined): void {
    const payload = args?.[0];
    const record =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {};
    switch (method) {
      case "p2p.peerSendData":
        peerController.sendData(record.peerId, record.data);
        break;
      case "p2p.peerCloseChannel":
        peerController.closeDataChannel(record.peerId, record.code, record.reason);
        break;
      default:
        process.stderr.write("[desktop] unknown notify method: " + method + "\n");
    }
  }

  function rpc<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = `m2u-${(sequence += 1)}`;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      post({ type: "rpcRequest", id, method, args });
    });
  }

  function settle(id: string, ok: boolean, value?: unknown, error?: string): void {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    if (ok) waiter.resolve(value);
    else waiter.reject(new Error(error ?? "utilityProcess 调用失败"));
  }

  child.on("message", (received) => {
    // Electron 各版本对 UtilityProcess 的 message 事件传的是数据本身或 MessageEvent，两种都兼容
    const message = (
      received && typeof received === "object" && "data" in received
        ? received.data
        : received
    ) as HostMessage;
    if (message.type === "ready") {
      ready = true;
      resolveReady?.({ port: message.port });
      return;
    }
    if (message.type === "event") {
      for (const listener of [...listeners]) listener(message.event);
      return;
    }
    if (message.type === "error") {
      if (!ready) rejectReady?.(new Error(message.message));
      process.stderr.write("[desktop] embedded host: " + message.message + "\n");
      return;
    }
    if (message.type === "rpcResult") {
      settle(message.id, message.ok, message.value, message.error);
      return;
    }
    if (message.type === "notify") {
      handleNotify(message.method, message.args);
      return;
    }
    if (message.type === "rpcRequest") {
      void (async () => {
        try {
          let value: unknown;
          switch (message.method) {
            case "relaunch":
              options.relaunch();
              break;
            case "updater.check":
              value = await options.updater.check();
              break;
            case "updater.download":
              value = await options.updater.download();
              break;
            case "computer.injectInput": {
              const payload = ((message.args?.[0] ?? {}) as { action?: Record<string, unknown> });
              value = injectMacInput(payload.action ?? {});
              break;
            }
            case "browser.invoke": {
              const payload = ((message.args?.[0] ?? {}) as {
                method?: string;
                args?: Record<string, unknown>;
              });
              value = await browserController.invoke(
                String(payload.method ?? ""),
                payload.args ?? {},
              );
              break;
            }
            case "p2p.peerCreate":
              value = await peerController.createPeer(message.args?.[0]);
              break;
            case "p2p.peerSetRemote":
              await peerController.setRemote(message.args?.[0]);
              break;
            case "p2p.peerCreateAnswer":
              value = await peerController.createAnswer(message.args?.[0]);
              break;
            case "p2p.peerAddIce":
              await peerController.addIce(message.args?.[0]);
              break;
            case "p2p.peerClose":
              await peerController.closePeer(message.args?.[0]);
              break;
            default:
              throw new Error(`未知的主进程方法：${message.method}`);
          }
          post({ type: "rpcResult", id: message.id, ok: true, value });
        } catch (error) {
          post({
            type: "rpcResult",
            id: message.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    }
  });

  child.on("exit", (code) => {
    const uptimeMs = Date.now() - startedAt;
    const expected = expectedExit;
    appendDesktopHostLog(
      `embedded host exited code=${code ?? "null"} expected=${expected} uptimeMs=${uptimeMs} pid=${child.pid ?? "?"}`,
    );
    const error = new Error(`内嵌 host 进程已退出（code ${code}）`);
    peerController.dispose();
    if (!exitNotified) {
      exitNotified = true;
      if (!ready) rejectReady?.(error);
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      listeners.clear();
      options.onExit?.({ code, expected, uptimeMs });
    }
  });

  child.on("error", (type, location, report) => {
    const message = `内嵌 host 进程错误：${type} ${location}\n${report?.slice(0, 2000) ?? ""}`;
    if (!ready) rejectReady?.(new Error(message));
    process.stderr.write("[desktop] " + message + "\n");
  });

  const clientPromise: Promise<EmbeddedHostClient> = readyPromise.then(({ port }) => ({
    port,
    close: async () => {
      expectedExit = true;
      try {
        await rpc("close");
      } catch {
        // 进程可能已经退出，关闭失败不应阻塞退出流程
      }
      child.kill();
      peerController.dispose();
    },
    subscribeHostEvents(listener: (event: HostEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    inboxView: () => rpc<InboxView>("inboxView"),
    workflowsView: () => rpc<WorkflowsView>("workflowsView"),
    scheduledTasksView: () => rpc<ScheduledTasksView>("scheduledTasksView"),
  }));
  // 启动失败时不要遗留隐藏 WebRTC 窗口 / ipcMain 监听
  void clientPromise.catch(() => {
    peerController.dispose();
  });
  return clientPromise;
}
