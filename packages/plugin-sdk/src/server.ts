import os from "node:os";
import path from "node:path";
import {
  PLUGIN_METHODS,
  PLUGIN_NOTIFICATIONS,
  PLUGIN_PROTOCOL_VERSION,
  PLUGIN_RPC_ERRORS,
  isRecord,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PluginInitializeResult,
  type PluginToolResult,
} from "./protocol.ts";

/** 缺少 dataDir 时回退到系统临时目录，绝不相对 cwd 写文件污染宿主工作目录 */
function resolveDataDir(value: unknown, pluginId: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw) return raw;
  return path.join(os.tmpdir(), "hl-plugin-data", pluginId || "unknown");
}

export interface PluginCallContext {
  pluginId: string;
  dataDir: string;
  config: Record<string, unknown>;
  /** 向宿主推送插件事件（最终进入 Host SSE 的 plugin.event） */
  emit(type: string, payload: unknown): void;
  /** 写 stderr 日志（宿主按插件收集到环形缓冲） */
  log(...args: unknown[]): void;
}

export type PluginToolHandler = (
  args: Record<string, unknown>,
  ctx: PluginCallContext,
) => PluginToolResult | Promise<PluginToolResult>;

export type PluginUiHandler = (params: unknown, ctx: PluginCallContext) => unknown | Promise<unknown>;

export interface PluginDefinition {
  tools?: Record<string, PluginToolHandler>;
  ui?: Record<string, PluginUiHandler>;
  onInitialize?: (ctx: PluginCallContext) => void | Promise<void>;
  onShutdown?: (ctx: PluginCallContext) => void | Promise<void>;
}

export interface PluginIo {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  error?: NodeJS.WritableStream;
  exit?: (code: number) => void;
}

export interface PluginServer {
  close(): void;
}

function writeLine(output: NodeJS.WritableStream, message: unknown): void {
  try {
    output.write(JSON.stringify(message) + "\n");
  } catch {
    // 输出流已关闭（宿主退出）：忽略
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 创建插件协议服务端（不直接依赖 process，便于单测用内存流）。
 * 处理 initialize / ping / tools/call / ui/call，并在 stdin 关闭时自行退出。
 */
export function createPluginServer(definition: PluginDefinition, io: PluginIo): PluginServer {
  const stderr = io.error ?? io.output;
  let ctx: PluginCallContext | null = null;
  let buffer = "";
  let closed = false;

  const log = (...args: unknown[]): void => {
    try {
      stderr.write(`[plugin] ${args.map((arg) => (typeof arg === "string" ? arg : safeStringify(arg))).join(" ")}\n`);
    } catch {
      // 忽略日志失败
    }
  };

  const emit = (type: string, payload: unknown): void => {
    if (typeof type !== "string" || !type) return;
    writeLine(io.output, { jsonrpc: "2.0", method: PLUGIN_NOTIFICATIONS.event, params: { type, payload } });
  };

  const respond = (id: JsonRpcRequest["id"], result: unknown): void => {
    writeLine(io.output, { jsonrpc: "2.0", id, result } satisfies JsonRpcResponse);
  };

  const respondError = (
    id: JsonRpcRequest["id"],
    code: number,
    message: string,
    data?: unknown,
  ): void => {
    const error: { code: number; message: string; data?: unknown } = { code, message };
    if (data !== undefined) error.data = data;
    writeLine(io.output, { jsonrpc: "2.0", id, error } satisfies JsonRpcResponse);
  };

  const errorData = (error: unknown): { code: string } | undefined => {
    if (typeof error !== "object" || error === null) return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && code.length > 0 ? { code } : undefined;
  };

  const ensureContext = (): PluginCallContext => {
    if (!ctx) {
      ctx = {
        pluginId: "unknown",
        dataDir: resolveDataDir("", "unknown"),
        config: {},
        emit,
        log,
      };
    }
    return ctx;
  };

  async function handleRequest(request: JsonRpcRequest): Promise<void> {
    const { id, method, params } = request;
    if (method === PLUGIN_METHODS.ping) {
      respond(id, { ok: true, ts: Date.now() });
      return;
    }
    if (method === PLUGIN_METHODS.shutdown) {
      // 先回复宿主，再触发优雅退出，确保响应先冲刷出去
      respond(id, { ok: true });
      setTimeout(() => shutdown(0), 0);
      return;
    }
    if (method === PLUGIN_METHODS.initialize) {
      const input = isRecord(params) ? params : {};
      const pluginId = typeof input.pluginId === "string" ? input.pluginId : "unknown";
      const dataDir = resolveDataDir(input.dataDir, pluginId);
      const config = isRecord(input.config) ? input.config : {};
      ctx = { pluginId, dataDir, config, emit, log };
      try {
        await definition.onInitialize?.(ctx);
      } catch (error) {
        respondError(id, PLUGIN_RPC_ERRORS.internal, "initialize failed: " + errorMessage(error));
        return;
      }
      const result: PluginInitializeResult = {
        protocolVersion: PLUGIN_PROTOCOL_VERSION,
        tools: Object.keys(definition.tools ?? {}),
        uiApi: Object.keys(definition.ui ?? {}),
      };
      respond(id, result);
      return;
    }
    if (method === PLUGIN_METHODS.toolCall) {
      const input = isRecord(params) ? params : {};
      const name = typeof input.name === "string" ? input.name : "";
      const args = isRecord(input.args) ? input.args : {};
      const handler = definition.tools?.[name];
      if (!handler) {
        respondError(id, PLUGIN_RPC_ERRORS.methodNotFound, `unknown tool: ${name}`);
        return;
      }
      try {
        const result = await handler(args, ensureContext());
        if (!isRecord(result) || typeof result.content !== "string") {
          respondError(id, PLUGIN_RPC_ERRORS.internal, `tool ${name} returned an invalid result`);
          return;
        }
        respond(id, result);
      } catch (error) {
        const message = errorMessage(error);
        const result: PluginToolResult = {
          ok: false,
          content: `tool ${name} failed: ${message}`,
          error: { code: "PLUGIN_TOOL_ERROR", message, retryable: false },
        };
        respond(id, result);
      }
      return;
    }
    if (method === PLUGIN_METHODS.uiCall) {
      const input = isRecord(params) ? params : {};
      const name = typeof input.method === "string" ? input.method : "";
      const handler = definition.ui?.[name];
      if (!handler) {
        respondError(id, PLUGIN_RPC_ERRORS.methodNotFound, `unknown ui method: ${name}`);
        return;
      }
      try {
        respond(id, await handler(input.params, ensureContext()));
      } catch (error) {
        respondError(id, PLUGIN_RPC_ERRORS.internal, errorMessage(error), errorData(error));
      }
      return;
    }
    respondError(id, PLUGIN_RPC_ERRORS.methodNotFound, `unknown method: ${method}`);
  }

  async function handleLine(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      log("ignored non-JSON line on protocol stdout");
      return;
    }
    if (!isRecord(message) || typeof message.method !== "string" || !("id" in message)) {
      // 插件不会收到宿主发来的响应/通知；忽略
      return;
    }
    await handleRequest(message as unknown as JsonRpcRequest);
  }

  let chain: Promise<void> = Promise.resolve();
  const onData = (chunk: string | Buffer): void => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      chain = chain.then(() => handleLine(line)).catch((error) => log("request handling failed:", error));
      index = buffer.indexOf("\n");
    }
  };

  function shutdown(code = 0): void {
    if (closed) return;
    closed = true;
    io.input.off("data", onData);
    const finish = (): void => {
      (io.exit ?? ((value: number) => process.exit(value)))(code);
    };
    Promise.resolve()
      .then(() => definition.onShutdown?.(ensureContext()))
      .catch((error) => log("shutdown failed:", error))
      .finally(() => {
        // 给 stdout 一点时间冲刷后再退出
        setTimeout(finish, 20);
      });
  }

  io.input.setEncoding?.("utf8");
  io.input.on("data", onData);
  io.input.on("end", () => shutdown(0));
  io.input.on("close", () => shutdown(0));
  io.input.resume?.();

  return { close: () => shutdown(0) };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 运行插件主循环：接管 stdin/stdout，把 console.* 重定向到 stderr，
 * 并处理 SIGTERM/SIGINT 优雅退出。
 */
export function runPlugin(definition: PluginDefinition): void {
  const writeStderr = (...args: unknown[]): void => {
    process.stderr.write(args.map((arg) => (typeof arg === "string" ? arg : safeStringify(arg))).join(" ") + "\n");
  };
  // 防止插件误用 console.log 污染协议 stdout
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;
  const server = createPluginServer(definition, {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
    exit: (code) => process.exit(code),
  });
  const stop = (): void => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref?.();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
