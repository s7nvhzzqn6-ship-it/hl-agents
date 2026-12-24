/**
 * Host → Gateway 出站 HTTP 隧道（WebSocket）。
 * Gateway 通过这条隧道将 2026 用户入口的轻量 HTTP/SSE 请求转发给本机 Host，
 * 不需要每台电脑/每个用户开放入站端口或修改 frp 映射。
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
  logger?: TunnelLogger;
}

interface RequestFrame {
  type: "request";
  id: string;
  method?: string;
  path?: string;
  headers?: Record<string, unknown>;
  body?: string;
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
  private readonly logger?: TunnelLogger;

  private status: GatewayTunnelStatus = "stopped";
  private running = false;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private readonly pending = new Map<string, http.ClientRequest>();

  constructor(options: GatewayTunnelOptions) {
    this.url = options.url.trim();
    this.hostId = options.hostId;
    this.hostSecret = options.hostSecret;
    this.localPort = options.localPort;
    this.reconnectMs = Math.max(100, options.reconnectMs ?? 1000);
    this.maxReconnectMs = Math.max(this.reconnectMs, options.maxReconnectMs ?? 30_000);
    this.onStatus = options.onStatus;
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
    for (const req of this.pending.values()) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    this.pending.clear();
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
      });
    } catch (error) {
      this.logger?.({ event: "gateway.tunnel.connect.failed", error: String(error) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.setStatus("connected");
      this.logger?.({ event: "gateway.tunnel.connected", hostId: this.hostId });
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
      if (frame.type === "request") this.handleRequest(ws, frame as unknown as RequestFrame);
      else if (frame.type === "cancel" && typeof frame.id === "string") {
        const req = this.pending.get(frame.id);
        if (req) {
          this.pending.delete(frame.id);
          try {
            req.destroy();
          } catch {
            // ignore
          }
        }
      }
    });
    ws.on("close", () => {
      if (this.ws === ws) this.ws = null;
      this.abortPending();
      if (this.running) {
        this.logger?.({ event: "gateway.tunnel.disconnected", hostId: this.hostId });
        this.scheduleReconnect();
      }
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

  private handleRequest(ws: WebSocket, frame: RequestFrame): void {
    const id = frame.id;
    if (!id) return;
    const method = typeof frame.method === "string" && frame.method ? frame.method : "GET";
    const path = typeof frame.path === "string" && frame.path.startsWith("/") ? frame.path : "/";
    const headers: http.OutgoingHttpHeaders = {};
    if (frame.headers && typeof frame.headers === "object") {
      for (const [key, value] of Object.entries(frame.headers)) {
        const lower = key.toLowerCase();
        if (
          ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "proxy-connection", "content-length"].includes(lower)
        ) {
          continue;
        }
        if (typeof value === "string") headers[lower] = value;
        else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
          headers[lower] = value as string[];
        }
      }
    }
    headers.host = `127.0.0.1:${this.localPort}`;
    const body = typeof frame.body === "string" && frame.body ? Buffer.from(frame.body, "base64") : Buffer.alloc(0);
    if (body.length > 0) headers["content-length"] = String(body.length);

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.pending.delete(id);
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
    this.pending.set(id, req);
    req.on("error", (error) => {
      if (!finished) fail(error instanceof Error ? error.message : String(error));
    });
    if (body.length > 0) req.write(body);
    req.end();
  }
}
