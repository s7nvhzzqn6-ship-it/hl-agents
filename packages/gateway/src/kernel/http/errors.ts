/**
 * Gateway HTTP 响应辅助：保持既有 `{ error: { code, message } }` 形状与 X-Request-Id 响应头。
 */
import type { ServerResponse } from "node:http";
import { HttpError } from "@hl/contracts";

export type ResponseHeaders = Record<string, string | string[]>;

export interface SendJsonOptions {
  headers?: ResponseHeaders;
  requestId?: string;
}

export interface SendErrorOptions extends SendJsonOptions {
  /** 非 HttpError 时的兜底错误码（默认 INTERNAL） */
  fallbackCode?: string;
  /** 非 HttpError 时的兜底消息（默认 "Gateway 内部错误"） */
  fallbackMessage?: string;
}

export interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}

function applyHeaders(
  res: ServerResponse,
  headers: ResponseHeaders | undefined,
  requestId: string | undefined,
): void {
  if (requestId) res.setHeader("X-Request-Id", requestId);
  if (!headers) return;
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value);
  }
}

function normalizeSendOptions(options: SendJsonOptions | ResponseHeaders): SendJsonOptions {
  if ("headers" in options || "requestId" in options) return options as SendJsonOptions;
  // 兼容旧式 sendJson(res, status, body, headers) 调用
  return { headers: options as ResponseHeaders };
}

/** 发送 JSON 响应（附带 no-store / nosniff，并可选设置 X-Request-Id）。 */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  optionsOrHeaders: SendJsonOptions | ResponseHeaders = {},
): void {
  const options = normalizeSendOptions(optionsOrHeaders);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(options.requestId ? { "X-Request-Id": options.requestId } : {}),
    ...(options.headers ?? {}),
  });
  res.end(payload);
}

/** 发送统一错误响应；HttpError 保留 status/code/message，未知错误隐藏内部细节。 */
export function sendError(
  res: ServerResponse,
  error: unknown,
  options: SendErrorOptions = {},
): void {
  let status = 500;
  let code = options.fallbackCode ?? "INTERNAL";
  let message = options.fallbackMessage ?? "Gateway 内部错误";
  if (error instanceof HttpError) {
    status = error.status;
    code = error.code;
    message = error.message;
  }
  const body: ErrorBody = { error: { code, message } };
  sendJson(res, status, body, { headers: options.headers, requestId: options.requestId });
}

export function sendNotFound(res: ServerResponse, requestId?: string): void {
  sendError(res, new HttpError(404, "NOT_FOUND", "接口不存在"), requestId ? { requestId } : {});
}

export function sendMethodNotAllowed(
  res: ServerResponse,
  allowed: readonly string[],
  requestId?: string,
): void {
  const headers: ResponseHeaders = { Allow: allowed.join(", ") };
  sendError(
    res,
    new HttpError(405, "METHOD_NOT_ALLOWED", "请求方法不被允许"),
    requestId ? { headers, requestId } : { headers },
  );
}

/** 让外部调用方也可以复用响应头写入逻辑（例如 SSE 或空响应）。 */
export function setResponseHeaders(
  res: ServerResponse,
  options: SendJsonOptions = {},
): void {
  applyHeaders(res, options.headers, options.requestId);
}
