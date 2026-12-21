import { fileURLToPath } from "node:url";
import { app, utilityProcess, type UtilityProcess } from "electron";
import { browserController } from "./browser-view.ts";
import { injectMacInput } from "./mac-input.ts";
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
  | { type: "ready"; port: number; bootstrapUrl: string }
  | { type: "event"; event: HostEvent }
  | { type: "error"; message: string }
  | RpcRequest
  | RpcResult;

export interface EmbeddedHostClient {
  port: number;
  bootstrapUrl: string;
  close(): Promise<void>;
  subscribeHostEvents(listener: (event: HostEvent) => void): () => void;
  inboxView(): Promise<InboxView>;
  workflowsView(): Promise<WorkflowsView>;
  scheduledTasksView(): Promise<ScheduledTasksView>;
  setRemoteBaseUrl(url: string): Promise<void>;
}

export function startEmbeddedHostProcess(options: {
  devUiUrl?: string;
  version: string;
  relaunch(): void;
  updater: {
    check(): Promise<UpdateStatusView>;
    download(): Promise<{ started: boolean; message?: string }>;
  };
}): Promise<EmbeddedHostClient> {
  const entry = fileURLToPath(new URL("./embedded-host.mjs", import.meta.url));
  const child: UtilityProcess = utilityProcess.fork(entry, [], {
    serviceName: "hl-embedded-host",
    env: {
      ...process.env,
      HL_DESKTOP_VERSION: options.version,
      HL_DESKTOP_PACKAGED: app.isPackaged ? "1" : "0",
      HL_DESKTOP_RESOURCES: process.resourcesPath ?? "",
      HL_DESKTOP_APP_PATH: app.getAppPath(),
      ...(options.devUiUrl ? { HL_DESKTOP_UI_URL: options.devUiUrl } : {}),
    },
  });

  let sequence = 0;
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const listeners = new Set<(event: HostEvent) => void>();
  let resolveReady: ((value: { port: number; bootstrapUrl: string }) => void) | null = null;
  let rejectReady: ((error: Error) => void) | null = null;
  let ready = false;
  const readyPromise = new Promise<{ port: number; bootstrapUrl: string }>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function post(message: HostMessage): void {
    child.postMessage(message);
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
      resolveReady?.({ port: message.port, bootstrapUrl: message.bootstrapUrl });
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
    const error = new Error(`内嵌 host 进程已退出（code ${code}）`);
    if (!ready) rejectReady?.(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    listeners.clear();
  });

  child.on("error", (type, location, report) => {
    const message = `内嵌 host 进程错误：${type} ${location}\n${report?.slice(0, 2000) ?? ""}`;
    if (!ready) rejectReady?.(new Error(message));
    process.stderr.write("[desktop] " + message + "\n");
  });

  return readyPromise.then(({ port, bootstrapUrl }) => ({
    port,
    bootstrapUrl,
    close: async () => {
      try {
        await rpc("close");
      } catch {
        // 进程可能已经退出，关闭失败不应阻塞退出流程
      }
      child.kill();
    },
    subscribeHostEvents(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    inboxView: () => rpc<InboxView>("inboxView"),
    workflowsView: () => rpc<WorkflowsView>("workflowsView"),
    scheduledTasksView: () => rpc<ScheduledTasksView>("scheduledTasksView"),
    setRemoteBaseUrl: (url: string) => rpc<void>("setRemoteBaseUrl", url),
  }));
}
