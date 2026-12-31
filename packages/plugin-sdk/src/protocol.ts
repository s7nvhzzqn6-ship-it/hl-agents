/**
 * 插件宿主 ↔ 插件子进程协议（v1）。
 *
 * 传输：stdio NDJSON（每行一条 JSON-RPC 2.0 消息，UTF-8）。
 * stdout 只允许协议消息；日志一律走 stderr（SDK 会把 console.log 重定向到 stderr）。
 * 本文件零依赖，宿主与插件进程共用。
 */

export const PLUGIN_PROTOCOL_VERSION = 1;

export type PluginRuntimeStatus = "stopped" | "starting" | "ready" | "restarting" | "failed";

export interface PluginToolError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface PluginToolResult {
  ok: boolean;
  content: string;
  meta?: Record<string, unknown>;
  error?: PluginToolError;
}

export interface PluginEvent {
  type: string;
  payload: unknown;
}

export interface PluginInitializeParams {
  protocolVersion: number;
  pluginId: string;
  dataDir: string;
  config: Record<string, unknown>;
}

export interface PluginInitializeResult {
  protocolVersion: number;
  tools: string[];
  uiApi: string[];
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

export const PLUGIN_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

/** 宿主 → 插件的方法名 */
export const PLUGIN_METHODS = {
  initialize: "initialize",
  ping: "ping",
  toolCall: "tools/call",
  uiCall: "ui/call",
  shutdown: "shutdown",
} as const;

/** 插件 → 宿主的通知方法名 */
export const PLUGIN_NOTIFICATIONS = {
  event: "event",
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcResponse(message: unknown): message is JsonRpcResponse {
  return isRecord(message) && "id" in message && ("result" in message || "error" in message) && !("method" in message);
}

export function isJsonRpcRequest(message: unknown): message is JsonRpcRequest {
  return isRecord(message) && typeof message.method === "string" && "id" in message;
}

export function isJsonRpcNotification(message: unknown): message is JsonRpcNotification {
  return isRecord(message) && typeof message.method === "string" && !("id" in message);
}
