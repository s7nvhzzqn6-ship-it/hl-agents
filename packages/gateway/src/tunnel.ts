/**
 * Gateway ↔ Host 出站隧道：
 * - Host 主动用 WebSocket 连接 /api/host/tunnel（hostId + hostSecret 认证），不需要公网入站端口或每用户 frp 端口；
 * - Gateway 把用户的轻量 HTTP / SSE 请求复用到对应 Host 的隧道上（小请求体、流式响应）；
 * - 不代理远程桌面/终端/语音等 WebSocket 重资源（入口层直接拒绝）。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpError } from "@hl/contracts";
import type { HostStore } from "./hosts.ts";

const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
const RESPONSE_HEADER_TIMEOUT_MS = 30_000;

interface PendingRequest {
  res: ServerResponse;
  hostId: string;
  headersSent: boolean;
  timer: ReturnType<typeof setTimeout>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

async function readRequestBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      const error = new Error("BODY_TOO_LARGE");
      (error as { code?: string }).code = "BODY_TOO_LARGE";
      throw error;
    }
    chunks.push(buffer);
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

export class HostTunnelHub {
  private readonly hosts: HostStore;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly sockets = new Map<string, WebSocket>();
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    hosts: HostStore,
    logger?: (event: Record<string, unknown>) => void,
  ) {
    this.hosts = hosts;
    this.logger = logger;
  }

  /** 该 Host 当前是否有可用隧道 */
  has(hostId: string): boolean {
    const socket = this.sockets.get(hostId);
    return Boolean(socket && socket.readyState === socket.OPEN);
  }

  /** 挂到 Gateway 主 HTTP 服务的 upgrade 事件上 */
  attach(server: Server): void {
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (code: number, reason: string): void => {
      try {
        socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        // ignore
      }
      socket.destroy();
    };
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      reject(400, "Bad Request");
      return;
    }
    if (pathname !== "/api/host/tunnel") {
      reject(404, "Not Found");
      return;
    }
    const rawHostId = req.headers["x-host-id"];
    const rawSecret = req.headers["x-host-secret"];
    const hostId = (Array.isArray(rawHostId) ? rawHostId[0] : rawHostId ?? "").trim();
    const secret = (Array.isArray(rawSecret) ? rawSecret[0] : rawSecret ?? "").trim();
    if (!hostId || !secret) {
      reject(401, "Unauthorized");
      return;
    }
    try {
      this.hosts.verifyHostSecret(hostId, secret);
    } catch (error) {
      if (error instanceof HttpError) reject(error.status, "Unauthorized");
      else reject(401, "Unauthorized");
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.register(hostId, ws));
  }

  private register(hostId: string, ws: WebSocket): void {
    const previous = this.sockets.get(hostId);
    if (previous && previous !== ws) {
      try {
        previous.close(4001, "replaced");
      } catch {
        // ignore
      }
    }
    this.sockets.set(hostId, ws);
    this.logger?.({ event: "gateway.tunnel.connected", hostId });
    void this.hosts.setPresence(hostId, true).catch(() => undefined);

    ws.on("message", (raw) => {
      let frame: Record<string, unknown>;
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw as ArrayBuffer).toString("utf8");
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object") return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleFrame(hostId, ws, frame);
    });
    ws.on("close", () => {
      if (this.sockets.get(hostId) === ws) {
        this.sockets.delete(hostId);
        this.logger?.({ event: "gateway.tunnel.closed", hostId });
        this.failPending(hostId, "电脑连接已断开");
        void this.hosts.setPresence(hostId, false).catch(() => undefined);
      }
    });
    ws.on("error", (error) => {
      this.logger?.({ event: "gateway.tunnel.error", hostId, error: String(error) });
    });
  }

  private handleFrame(hostId: string, ws: WebSocket, frame: Record<string, unknown>): void {
    const id = typeof frame.id === "string" ? frame.id : "";
    if (!id) return;
    const pending = this.pending.get(id);
    if (!pending || pending.hostId !== hostId) return;
    const type = frame.type;
    if (type === "response") {
      clearTimeout(pending.timer);
      const status = typeof frame.status === "number" ? frame.status : 502;
      const rawHeaders = frame.headers && typeof frame.headers === "object" ? frame.headers as Record<string, unknown> : {};
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (typeof value === "string") headers[key] = value;
        else if (Array.isArray(value)) headers[key] = value.filter((item): item is string => typeof item === "string");
      }
      if (pending.res.writableEnded || pending.res.destroyed) {
        this.finish(id);
        return;
      }
      try {
        pending.headersSent = true;
        pending.res.writeHead(status, headers);
        pending.res.flushHeaders();
      } catch {
        this.failOne(id, 502, "响应头写入失败");
      }
      return;
    }
    if (type === "chunk") {
      if (pending.res.writableEnded || pending.res.destroyed) {
        this.finish(id);
        this.sendCancel(ws, id);
        return;
      }
      if (typeof frame.data !== "string" || frame.data.length === 0) return;
      try {
        pending.res.write(Buffer.from(frame.data, "base64"));
      } catch {
        this.failOne(id, 502, "响应流中断");
      }
      return;
    }
    if (type === "end") {
      const res = pending.res;
      this.finish(id);
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // ignore
      }
      return;
    }
    if (type === "error") {
      const message = typeof frame.message === "string" ? frame.message.slice(0, 500) : "Host 请求失败";
      this.failOne(id, 502, message);
    }
  }

  private sendCancel(ws: WebSocket, id: string): void {
    try {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "cancel", id }));
    } catch {
      // ignore
    }
  }

  private finish(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
  }

  private failOne(id: string, status: number, message: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.finish(id);
    if (pending.headersSent) {
      try {
        if (!pending.res.writableEnded) pending.res.end();
      } catch {
        // ignore
      }
      return;
    }
    sendJson(pending.res, status, { error: { code: "HOST_REQUEST_FAILED", message } });
  }

  private failPending(hostId: string, message: string): void {
    for (const [id, pending] of [...this.pending]) {
      if (pending.hostId !== hostId) continue;
      this.finish(id);
      if (pending.headersSent) {
        try {
          if (!pending.res.writableEnded) pending.res.end();
        } catch {
          // ignore
        }
      } else {
        sendJson(pending.res, 502, { error: { code: "HOST_OFFLINE", message } });
      }
    }
  }

  /** 把浏览器请求转发给 Host 隧道；返回 true 表示已接管响应 */
  async forward(hostId: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const ws = this.sockets.get(hostId);
    if (!ws || ws.readyState !== ws.OPEN) {
      sendJson(res, 503, { error: { code: "HOST_OFFLINE", message: "电脑不在线，需要电脑登录才能连接" } });
      return true;
    }
    let body: Buffer;
    try {
      body = await readRequestBody(req, MAX_REQUEST_BODY_BYTES);
    } catch (error) {
      if ((error as { code?: string }).code === "BODY_TOO_LARGE") {
        sendJson(res, 413, {
          error: { code: "BODY_TOO_LARGE", message: "请求过大：大文件/附件请直接连接电脑，不经过 Gateway" },
        });
      } else {
        sendJson(res, 400, { error: { code: "INVALID_REQUEST", message: "请求读取失败" } });
      }
      return true;
    }
    if (res.writableEnded || res.destroyed) return true;
    const id = randomUUID();
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      // 逐跳头与长度由隧道两端重新计算
      if (["connection", "upgrade", "keep-alive", "transfer-encoding", "content-length", "proxy-connection", "te", "trailer"].includes(key)) continue;
      headers[key] = value;
    }
    if (body.length > 0) headers["content-length"] = String(body.length);
    const pending: PendingRequest = {
      res,
      hostId,
      headersSent: false,
      timer: setTimeout(() => {
        const current = this.pending.get(id);
        if (!current || current.headersSent) return;
        this.failOne(id, 504, "电脑响应超时");
        this.sendCancel(ws, id);
      }, RESPONSE_HEADER_TIMEOUT_MS),
    };
    pending.timer.unref?.();
    this.pending.set(id, pending);
    res.on("close", () => {
      if (!this.pending.has(id)) return;
      this.finish(id);
      this.sendCancel(ws, id);
    });
    const frame = JSON.stringify({
      type: "request",
      id,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers,
      ...(body.length > 0 ? { body: body.toString("base64") } : {}),
    });
    try {
      ws.send(frame, (error) => {
        if (error) this.failOne(id, 502, "隧道发送失败");
      });
    } catch {
      this.failOne(id, 502, "隧道发送失败");
    }
    return true;
  }

  close(): void {
    this.failPendingAll("Gateway 正在关闭");
    for (const ws of this.sockets.values()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    try {
      this.wss.close();
    } catch {
      // ignore
    }
  }

  private failPendingAll(message: string): void {
    for (const [id, pending] of [...this.pending]) {
      this.finish(id);
      if (pending.headersSent) {
        try {
          if (!pending.res.writableEnded) pending.res.end();
        } catch {
          // ignore
        }
      } else {
        sendJson(pending.res, 503, { error: { code: "GATEWAY_CLOSING", message } });
      }
    }
  }
}
