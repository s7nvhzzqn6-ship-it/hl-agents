/**
 * Host → Gateway 出站 HTTP/WebSocket 隧道。
 * Gateway 通过这条隧道将 2026 用户入口的轻量 HTTP/SSE/WebSocket 请求转发给本机 Host，
 * 不需要每台电脑/每个用户开放入站端口或配置端口映射。
 */
import http from "node:http";
import WebSocket from "ws";

export type GatewayTunnelStatus = "stopped" | "connecting" | "connected" | "reconnecting";

type TunnelLogger = (event: Record<string, unknown>) => void;

export interface GatewayTunnelOptions {
  url: string;
  hostId: string;
  hostSecret: string;
  localPort: number;
  reconnectMs?: number;
  maxReconnectMs?: number;
  onStatus?: (status: GatewayTunnelStatus) => void;
  /** Host 凭证被 Gateway 吊销（WS 握手 401）时回调；调用方应停止隧道并要求重新登录 */
  onAuthRejected?: () => void;
  /** Gateway 通知某用户会话已撤销（密码重置）；Host 应清掉本地 Gateway 会话缓存 */
  onSessionRevoked?: (userId: string) => void;
  logger?: TunnelLogger;
}

const MAX_CHUNK_BYTES = 256 * 1024;

function tunnelUrlFromBase(base: string): string {
  const url = new URL(base.trim().replace(/\/+$/, ""));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/+$/, "") + "/api/host/tunnel";
  return url.toString();
}

function frameText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

export class GatewayTunnel {
  private readonly url: string;
  private readonly hostId: string;
  private readonly hostSecret: string;
  private readonly localPort: number;
  private readonly reconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly onStatus?: (status: GatewayTunnelStatus) => void;
  private readonly onAuthRejected?: () => void;
  private readonly onSessionRevoked?: (userId: string) => void;
  private readonly logger?: TunnelLogger;

  private status: GatewayTunnelStatus = "stopped";
  private running = false;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private readonly pendingHttp = new Map<string, http.ClientRequest>();
  private readonly pendingWs = new Map<string, WebSocket>();

  constructor(options: GatewayTunnelOptions) {
    this.url = options.url.trim();
    this.hostId = options.hostId;
    this.hostSecret = options.hostSecret;
    this.localPort = options.localPort;
    this.reconnectMs = Math.max(100, options.reconnectMs ?? 1000);
    this.maxReconnectMs = Math.max(this.reconnectMs, options.maxReconnectMs ?? 30_000);
    this.onStatus = options.onStatus;
    this.onAuthRejected = options.onAuthRejected;
    this.onSessionRevoked = options.onSessionRevoked;
    this.logger = options.logger;
  }

  get state(): GatewayTunnelStatus {
    return this.status;
  }

  private setStatus(next: GatewayTunnelStatus): void {
    if (this.status === next) return;
    this.status = next;
    try {
      this.onStatus?.(next);
    } catch {
      // ignore callback errors
    }
  }

  start(): void {
    if (this.running) return;
    if (!this.url || !this.hostId || !this.hostSecret || !this.localPort) {
      this.logger?.({ event: "gateway.tunnel.invalid", reason: "missing url/hostId/hostSecret/localPort" });
      return;
    }
    this.running = true;
    this.attempt = 0;
    this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.abortPending();
    try {
      ws?.close(1000, "client stopping");
    } catch {
      // ignore
    }
    this.setStatus("stopped");
  }

  private abortPending(): void {
    for (const req of this.pendingHttp.values()) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    this.pendingHttp.clear();
    for (const socket of this.pendingWs.values()) {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
    this.pendingWs.clear();
  }

  private connect(): void {
    if (!this.running) return;
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(tunnelUrlFromBase(this.url), {
        headers: {
          "x-host-id": this.hostId,
          "x-host-secret": this.hostSecret,
        },
        handshakeTimeout: 10_000,
        maxPayload: 64 * 1024 * 1024,
      });
    } catch (error) {
      this.logger?.({ event: "gateway.tunnel.connect.failed", error: String(error) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // 隧道保活：Caddy/网络空闲或 Gateway 重启可能留下半开连接，无应用流时 ping/pong 探测并主动重连
    let alive = true;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    const stopPing = (): void => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    };
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.setStatus("connected");
      this.logger?.({ event: "gateway.tunnel.connected", hostId: this.hostId });
      alive = true;
      stopPing();
      pingTimer = setInterval(() => {
        if (this.ws !== ws) return;
        if (!alive) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        alive = false;
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }, 20_000);
      pingTimer.unref?.();
    });
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let frame: Record<string, unknown>;
      try {
        const parsed = JSON.parse(frameText(raw)) as unknown;
        if (!parsed || typeof parsed !== "object") return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (
        frame.type === "session-revoked" &&
        typeof frame.userId === "string" &&
        frame.userId
      ) {
        this.logger?.({ event: "gateway.tunnel.session_revoked", hostId: this.hostId, userId: frame.userId });
        try {
          this.onSessionRevoked?.(frame.userId);
        } catch {
          // ignore callback errors
        }
        return;
      }
      const id = typeof frame.id === "string" ? frame.id : "";
      if (!id) return;
      switch (frame.type) {
        case "request":
          this.handleHttpRequest(ws, id, frame);
          break;
        case "request-chunk": {
          const req = this.pendingHttp.get(id);
          if (req && typeof frame.data === "string" && frame.data) {
            try {
              req.write(Buffer.from(frame.data, "base64"));
            } catch {
              // ignore write after destroy
            }
          }
          break;
        }
        case "request-end":
          this.pendingHttp.get(id)?.end();
          break;
        case "cancel": {
          const req = this.pendingHttp.get(id);
          if (req) {
            this.pendingHttp.delete(id);
            try {
              req.destroy();
            } catch {
              // ignore
            }
          }
          break;
        }
        case "ws-open":
          this.handleWsOpen(ws, id, frame);
          break;
        case "ws-message": {
          const socket = this.pendingWs.get(id);
          if (socket && socket.readyState === 1 && typeof frame.data === "string") {
            try {
              const buffer = Buffer.from(frame.data, "base64");
              if (frame.binary === true) socket.send(buffer, { binary: true });
              else socket.send(buffer.toString("utf8"));
            } catch {
              // ignore
            }
          }
          break;
        }
        case "ws-close": {
          const socket = this.pendingWs.get(id);
          if (socket) {
            this.pendingWs.delete(id);
            try {
              socket.close(typeof frame.code === "number" ? frame.code : 1000, typeof frame.reason === "string" ? frame.reason : undefined);
            } catch {
              socket.terminate();
            }
          }
          break;
        }
        default:
          break;
      }
    });
    ws.on("close", () => {
      stopPing();
      if (this.ws === ws) this.ws = null;
      this.abortPending();
      if (this.running) {
        this.logger?.({ event: "gateway.tunnel.disconnected", hostId: this.hostId });
        this.scheduleReconnect();
      }
    });
    ws.on("unexpected-response", (request, response) => {
      const status = response.statusCode ?? 0;
      this.logger?.({
        event: "gateway.tunnel.unexpected_response",
        hostId: this.hostId,
        status,
      });
      response.resume();
      if (status === 401) {
        this.stop();
        try {
          this.onAuthRejected?.();
        } catch {
          // ignore callback errors
        }
      }
      request.destroy();
    });
    ws.on("error", (error) => {
      this.logger?.({ event: "gateway.tunnel.error", hostId: this.hostId, error: String(error) });
    });
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = Math.min(this.maxReconnectMs, this.reconnectMs * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private send(ws: WebSocket, frame: Record<string, unknown>): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private sanitizeHeaders(raw: unknown): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {};
    if (!raw || typeof raw !== "object") return headers;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (
        ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "proxy-connection", "content-length", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"].includes(lower)
      ) {
        continue;
      }
      if (typeof value === "string") headers[lower] = value;
      else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        headers[lower] = value as string[];
      }
    }
    headers.host = `127.0.0.1:${this.localPort}`;
    return headers;
  }

  private handleHttpRequest(ws: WebSocket, id: string, frame: Record<string, unknown>): void {
    const method = typeof frame.method === "string" && frame.method ? frame.method : "GET";
    const path = typeof frame.path === "string" && frame.path.startsWith("/") ? frame.path : "/";
    const headers = this.sanitizeHeaders(frame.headers);
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.pendingHttp.delete(id);
    };
    const fail = (message: string): void => {
      if (finished) return;
      finish();
      this.send(ws, { type: "error", id, message: message.slice(0, 500) });
    };
    let req: http.ClientRequest;
    try {
      req = http.request(
        {
          host: "127.0.0.1",
          port: this.localPort,
          method,
          path,
          headers,
        },
        (res) => {
          const responseHeaders: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (["connection", "keep-alive", "transfer-encoding", "upgrade", "trailer", "proxy-connection"].includes(key)) continue;
            responseHeaders[key] = value;
          }
          if (!this.send(ws, {
            type: "response",
            id,
            status: res.statusCode ?? 502,
            headers: responseHeaders,
          })) {
            try {
              res.destroy();
            } catch {
              // ignore
            }
            finish();
            return;
          }
          res.on("data", (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            for (let offset = 0; offset < buffer.length; offset += MAX_CHUNK_BYTES) {
              const slice = buffer.subarray(offset, Math.min(buffer.length, offset + MAX_CHUNK_BYTES));
              if (!this.send(ws, { type: "chunk", id, data: slice.toString("base64") })) {
                try {
                  res.destroy();
                } catch {
                  // ignore
                }
                return;
              }
            }
          });
          res.on("end", () => {
            if (finished) return;
            finish();
            this.send(ws, { type: "end", id });
          });
          res.on("error", (error) => {
            if (!finished) fail(error instanceof Error ? error.message : String(error));
          });
          res.on("aborted", () => {
            if (!finished) fail("Host response aborted");
          });
        },
      );
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return;
    }
    this.pendingHttp.set(id, req);
    req.on("error", (error) => {
      if (!finished) fail(error instanceof Error ? error.message : String(error));
    });
    const legacyBody = typeof frame.body === "string" && frame.body ? Buffer.from(frame.body, "base64") : null;
    if (legacyBody) {
      req.write(legacyBody);
      req.end();
    }
  }

  private handleWsOpen(ws: WebSocket, id: string, frame: Record<string, unknown>): void {
    const path = typeof frame.path === "string" && frame.path.startsWith("/") ? frame.path : "/";
    const headers = this.sanitizeHeaders(frame.headers);
    const origin = headers.origin;
    if (typeof origin === "string") headers.origin = origin;
    const protocols =
      typeof frame.protocols === "string" && frame.protocols
        ? frame.protocols.split(",").map((item) => item.trim()).filter(Boolean)
        : Array.isArray(frame.protocols)
          ? frame.protocols.filter((item): item is string => typeof item === "string")
          : [];
    let socket: WebSocket;
    const options = { headers, handshakeTimeout: 10_000, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false };
    try {
      const target = `ws://127.0.0.1:${this.localPort}${path}`;
      socket = protocols.length > 0 ? new WebSocket(target, protocols, options) : new WebSocket(target, options);
    } catch (error) {
      this.send(ws, { type: "ws-error", id, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.pendingWs.set(id, socket);
    socket.on("open", () => {
      this.send(ws, { type: "ws-open-ok", id });
    });
    socket.on("message", (data, isBinary) => {
      const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      this.send(ws, { type: "ws-message", id, data: buffer.toString("base64"), binary: Boolean(isBinary) });
    });
    socket.on("close", (code, reason) => {
      if (this.pendingWs.get(id) === socket) this.pendingWs.delete(id);
      this.send(ws, { type: "ws-close", id, code, reason: reason.toString() });
    });
    socket.on("error", (error) => {
      this.send(ws, { type: "ws-error", id, message: error instanceof Error ? error.message : String(error) });
    });
  }
}
