import type { RunningWebServer } from "@hl/host";
import type { HostEvent, UpdateStatusView } from "@hl/contracts";
import type { PsResult } from "@hl/harness";
import { startEmbeddedHost } from "./host.ts";
import { createP2pPeerFactory } from "./p2p-peer-factory.ts";
import type { P2pMainEvent } from "./p2p-rpc.ts";

/**
 * 内嵌 host 的 utilityProcess 入口。
 * host 的写盘、JSON 序列化与 Agent 计算都留在独立进程里，不再和窗口/IPC 抢主进程事件循环。
 * 与 Electron 主进程之间只走消息：管理调用由主进程代发，需要主进程能力的回调（更新、重启）转成 RPC。
 */

type RpcRequest = { type: "rpcRequest"; id: string; method: string; args?: unknown[] };
type RpcResult = { type: "rpcResult"; id: string; ok: boolean; value?: unknown; error?: string };
type NotifyMessage = { type: "notify"; method: string; args?: unknown[] };
type P2pEventMessage = { type: "p2pEvent"; event: P2pMainEvent };
type HostMessage =
  | RpcRequest
  | RpcResult
  | NotifyMessage
  | P2pEventMessage
  | { type: "event"; event: HostEvent }
  | { type: "ready"; port: number }
  | { type: "error"; message: string };

const parent = process.parentPort;
if (!parent) throw new Error("内嵌 host 只能运行在 Electron utilityProcess 中");

let sequence = 0;
const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

function callMain<T>(method: string, ...args: unknown[]): Promise<T> {
  const id = `u2m-${(sequence += 1)}`;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    parent!.postMessage({ type: "rpcRequest", id, method, args } satisfies RpcRequest);
  });
}

function reply(id: string, ok: boolean, value?: unknown, error?: string): void {
  parent!.postMessage({ type: "rpcResult", id, ok, value, error } satisfies RpcResult);
}

function notifyMain(method: string, ...args: unknown[]): void {
  parent!.postMessage({ type: "notify", method, args } satisfies NotifyMessage);
}

/** Desktop P2P peer factory：控制调用走 RPC，数据帧走单向通知，主进程事件回灌到 handle。 */
const p2pRpc = createP2pPeerFactory({ callMain, notifyMain });

let server: RunningWebServer | null = null;

parent.on("message", (received) => {
  const message = (
    received && typeof received === "object" && "data" in received ? received.data : received
  ) as HostMessage;
  if (message.type === "rpcResult") {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.ok) waiter.resolve(message.value);
    else waiter.reject(new Error(message.error ?? "主进程调用失败"));
    return;
  }
  if (message.type === "p2pEvent") {
    p2pRpc.handleMainEvent(message.event);
    return;
  }
  if (message.type !== "rpcRequest") return;
  void (async () => {
    try {
      switch (message.method) {
        case "inboxView":
          reply(message.id, true, await server?.manager.inboxView());
          break;
        case "workflowsView":
          reply(message.id, true, await server?.manager.workflowsView());
          break;
        case "scheduledTasksView":
          reply(message.id, true, await server?.manager.scheduledTasksView());
          break;
        case "close": {
          const closing = server;
          server = null;
          await closing?.close();
          // 回执交给主进程收到后再 kill，避免 process.exit 抢在消息发出前结束进程
          reply(message.id, true);
          break;
        }
        default:
          reply(message.id, false, undefined, `未知的 host 方法：${message.method}`);
      }
    } catch (error) {
      reply(
        message.id,
        false,
        undefined,
        error instanceof Error ? error.message : String(error),
      );
    }
  })();
});

const hostP2pEnv = (process.env.HL_HOST_P2P_ENABLED ?? process.env.HL_HOST_P2P ?? "")
  .trim()
  .toLowerCase();
const hostP2pEnabled = ["1", "true", "yes", "on"].includes(hostP2pEnv);

void (async () => {
  try {
    server = await startEmbeddedHost({
      devUiUrl: process.env.HL_DESKTOP_UI_URL || undefined,
      version: process.env.HL_DESKTOP_VERSION,
      browserControl: {
        invoke: (method, args) => callMain("browser.invoke", { method, args }),
      },
      computerInputControl: {
        invoke: (action, options) => callMain<PsResult>("computer.injectInput", { action, options }),
      },
      relaunch: () => {
        void callMain("relaunch").catch(() => undefined);
      },
      updater: {
        check: () => callMain<UpdateStatusView>("updater.check"),
        download: () => callMain<{ started: boolean; message?: string }>("updater.download"),
      },
      // Host server 同样检查该开关；这里仅在开关开启时注入真实 WebRTC peer factory。
      ...(hostP2pEnabled ? { p2pPeerFactory: p2pRpc.factory } : {}),
    });
    server.manager.subscribeHostEvents((event) => {
      parent!.postMessage({ type: "event", event });
    });
    parent.postMessage({
      type: "ready",
      port: server.port,
    });
  } catch (error) {
    parent.postMessage({
      type: "error",
      message: error instanceof Error ? error.stack ?? error.message : String(error),
    });
  }
})();
