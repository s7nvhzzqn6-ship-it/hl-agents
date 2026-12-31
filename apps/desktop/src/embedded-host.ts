import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RunningWebServer } from "@hl/host";
import type { HostEvent, UpdateStatusView } from "@hl/contracts";
import type { PsResult } from "@hl/harness";
import { startEmbeddedHost } from "./host.ts";
import { createP2pPeerFactory } from "./p2p-peer-factory.ts";
import type { P2pMainEvent } from "./p2p-rpc.ts";

// 内置插件后端的打包产物目录（build.mjs 输出到 dist/plugins；打包后经 asarUnpack 位于 app.asar.unpacked）
const bundledPluginDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugins");
const unpackedPluginDir = bundledPluginDir.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
process.env.HL_BUILTIN_PLUGIN_DIR = existsSync(path.join(unpackedPluginDir, "smart-home-server.mjs"))
  ? unpackedPluginDir
  : bundledPluginDir;

const hostLogFile = process.env.HL_DESKTOP_HOST_LOG?.trim() ?? "";
function logHost(line: string): void {
  if (!hostLogFile) return;
  try {
    mkdirSync(path.dirname(hostLogFile), { recursive: true, mode: 0o700 });
    appendFileSync(hostLogFile, `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch {
    // 日志失败不影响 Host 运行
  }
}

// 嵌入式 Host 的异常必须落盘后再退出，否则 Electron 主进程只能看到退出码。
process.on("unhandledRejection", (reason) => {
  const text =
    reason instanceof Error
      ? reason.stack ?? `${reason.name}: ${reason.message}`
      : `非 Error 拒绝：${typeof reason === "object" ? JSON.stringify(reason) : String(reason)}`;
  console.error("[embedded-host] unhandledRejection:", text);
  logHost("[fatal] unhandledRejection: " + text);
  process.exit(1);
});
process.on("uncaughtException", (error) => {
  const text = error.stack ?? `${error.name}: ${error.message}`;
  console.error("[embedded-host] uncaughtException:", text);
  logHost("[fatal] uncaughtException: " + text);
  process.exit(1);
});
logHost(`boot pid=${process.pid} version=${process.env.HL_DESKTOP_VERSION ?? ""}`);
const memoryTimer = setInterval(() => {
  const usage = process.memoryUsage();
  logHost(
    `[memory] rssMb=${Math.round(usage.rss / 1048576)} heapUsedMb=${Math.round(usage.heapUsed / 1048576)} ` +
      `heapTotalMb=${Math.round(usage.heapTotal / 1048576)} externalMb=${Math.round(usage.external / 1048576)}`,
  );
}, 10 * 60 * 1000);
memoryTimer.unref?.();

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
          logHost("[rpc] close requested by desktop main");
          const closing = server;
          server = null;
          await closing?.close();
          logHost("[rpc] host closed");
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
      // Host server 默认开启 P2P，并由全局设置 runtime.p2pEnabled 控制；这里始终注入真实 WebRTC peer factory。
      p2pPeerFactory: p2pRpc.factory,
    });
    server.manager.subscribeHostEvents((event) => {
      parent!.postMessage({ type: "event", event });
    });
    logHost(`ready pid=${process.pid} port=${server.port}`);
    parent.postMessage({
      type: "ready",
      port: server.port,
    });
  } catch (error) {
    const text = error instanceof Error ? error.stack ?? error.message : String(error);
    logHost("[fatal] startup failed: " + text);
    parent.postMessage({
      type: "error",
      message: text,
    });
  }
})();
