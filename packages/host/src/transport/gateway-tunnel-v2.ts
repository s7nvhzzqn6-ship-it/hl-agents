/**
 * Host → Gateway 出站 Transport v2 隧道。
 *
 * 复用 {@link GatewayTunnel} 的重连/退避/心跳/401/撤销语义，但底层改用
 * `@hl/transport` 的二进制多路复用协议（通过 {@link HostTransportSession}
 * 挂载 `ws` WebSocket）。Gateway 返回 404 / 426 或不支持 v2 的关闭码时
 * 通过 `onUnsupported` 通知调用方回退到 legacy v1 隧道。
 */
import WebSocket from "ws";
import { FrameType, PROTOCOL_VERSION, encodeFrame } from "@hl/transport";
import type { GatewayTunnelStatus } from "../gateway-tunnel.ts";
import { HostTransportSession } from "./host-transport.ts";

type TunnelLogger = (event: Record<string, unknown>) => void;

/** Gateway 明确不支持 transport v2 时回调；调用方应启动 legacy GatewayTunnel。 */
export interface GatewayTunnelV2UnsupportedInfo {
  reason: string;
  status?: number;
  code?: number;
}

export interface GatewayTunnelV2Options {
  url: string;
  hostId: string;
  hostSecret: string;
  localPort: number;
  reconnectMs?: number;
  maxReconnectMs?: number;
  onStatus?: (status: GatewayTunnelStatus) => void;
  /** Host 凭证被 Gateway 吊销（握手 401）时回调；调用方应停止隧道并要求重新登录 */
  onAuthRejected?: () => void;
  /** Gateway 通知某用户会话已撤销（密码重置）；Host 应清掉本地 Gateway 会话缓存 */
  onSessionRevoked?: (userId: string) => void;
  /** Gateway 不支持 v2（HTTP 404/426 或显式不支持关闭码）时回调一次 */
  onUnsupported?: (info: GatewayTunnelV2UnsupportedInfo) => void;
  logger?: TunnelLogger;
}

export interface HostTransportCapabilitySummary {
  transport: {
    versions: number[];
    p2p: boolean;
  };
  channels?: string[];
}

/** 构造 Host 心跳里上报的传输能力摘要（不破坏既有心跳字段）。 */
export function buildHostTransportCapability(
  transportV2Enabled: boolean,
  p2pEnabled = false,
): HostTransportCapabilitySummary {
  return {
    transport: {
      versions: transportV2Enabled ? [1, 2] : [1],
      p2p: Boolean(p2pEnabled),
    },
    ...(transportV2Enabled ? { channels: ["http", "sse", "ws", "agent"] } : {}),
  };
}

/** 将 Gateway 基地址转换为 transport v2 隧道 WebSocket URL。 */
export function gatewayTunnelV2Url(base: string): string {
  const url = new URL(base.trim().replace(/\/+$/, ""));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/+$/, "") + "/api/host/tunnel";
  url.search = "";
  url.searchParams.set("transport", "v2");
  return url.toString();
}

const UNSUPPORTED_HTTP_STATUSES = new Set([404, 426, 501]);
const UNSUPPORTED_CLOSE_CODES = new Set([4004, 4404]);
const UNSUPPORTED_CLOSE_REASON = /unsupported|not[\s_-]*supported|transport[\s_-]*v2|\bv2\b/i;

export class GatewayTunnelV2 {
  private readonly url: string;
  private readonly hostId: string;
  private readonly hostSecret: string;
  private readonly localPort: number;
  private readonly reconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly onStatus?: (status: GatewayTunnelStatus) => void;
  private readonly onAuthRejected?: () => void;
  private readonly onSessionRevoked?: (userId: string) => void;
  private readonly onUnsupported?: (info: GatewayTunnelV2UnsupportedInfo) => void;
  private readonly logger?: TunnelLogger;

  private status: GatewayTunnelStatus = "stopped";
  private running = false;
  private ws: WebSocket | null = null;
  private session: HostTransportSession | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopPing: (() => void) | null = null;
  private attempt = 0;
  private unsupportedFlag = false;
  private unsupportedNotified = false;

  constructor(options: GatewayTunnelV2Options) {
    this.url = options.url.trim();
    this.hostId = options.hostId;
    this.hostSecret = options.hostSecret;
    this.localPort = options.localPort;
    this.reconnectMs = Math.max(100, options.reconnectMs ?? 1000);
    this.maxReconnectMs = Math.max(this.reconnectMs, options.maxReconnectMs ?? 30_000);
    this.onStatus = options.onStatus;
    this.onAuthRejected = options.onAuthRejected;
    this.onSessionRevoked = options.onSessionRevoked;
    this.onUnsupported = options.onUnsupported;
    this.logger = options.logger;
  }

  get state(): GatewayTunnelStatus {
    return this.status;
  }

  /** 当前连接是否已确认 Gateway 不支持 transport v2。 */
  get unsupported(): boolean {
    return this.unsupportedFlag;
  }

  /** 当前 transport v2 会话（连接成功后创建，关闭时释放）。 */
  get sessionInfo(): { attached: boolean; metrics: ReturnType<HostTransportSession["metricsSnapshot"]> } | null {
    const session = this.session;
    if (!session) return null;
    return { attached: session.isAttached, metrics: session.metricsSnapshot() };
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
      this.logger?.({ event: "gateway.tunnel.v2.invalid", reason: "missing url/hostId/hostSecret/localPort" });
      return;
    }
    this.running = true;
    this.attempt = 0;
    this.unsupportedFlag = false;
    this.unsupportedNotified = false;
    this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing?.();
    this.stopPing = null;
    const ws = this.ws;
    this.ws = null;
    this.disposeSession();
    try {
      ws?.close(1000, "client stopping");
    } catch {
      // ignore
    }
    this.setStatus("stopped");
  }

  private disposeSession(): void {
    const session = this.session;
    this.session = null;
    if (!session) return;
    try {
      session.close();
    } catch {
      // ignore
    }
  }

  private connect(): void {
    if (!this.running || this.unsupportedFlag) return;
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(gatewayTunnelV2Url(this.url), {
        headers: {
          "x-host-id": this.hostId,
          "x-host-secret": this.hostSecret,
        },
        handshakeTimeout: 10_000,
        maxPayload: 64 * 1024 * 1024,
      });
    } catch (error) {
      this.logger?.({ event: "gateway.tunnel.v2.connect.failed", error: String(error) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // 与 v1 一致：应用无流时 ping/pong 探测半开连接并主动重连
    let alive = true;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    const stopPing = (): void => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (this.stopPing === stopPing) this.stopPing = null;
    };
    this.stopPing = stopPing;

    ws.on("open", () => {
      if (this.ws !== ws || !this.running) return;
      this.attempt = 0;
      this.setStatus("connected");
      this.logger?.({ event: "gateway.tunnel.v2.connected", hostId: this.hostId });
      try {
        const session = new HostTransportSession({
          localPort: this.localPort,
          hostId: this.hostId,
          logger: this.logger,
        });
        this.session = session;
        session.attachWebSocket(ws, {
          textMessages: "ignore",
          onTextMessage: (text) => this.handleTextMessage(text),
        });
        this.sendHello(ws);
      } catch (error) {
        this.logger?.({
          event: "gateway.tunnel.v2.session.failed",
          hostId: this.hostId,
          error: String(error),
        });
        try {
          ws.close(1011, "transport session init failed");
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        return;
      }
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
      this.stopPing = stopPing;
    });

    ws.on("pong", () => {
      alive = true;
    });

    ws.on("close", (code, reason) => {
      stopPing();
      if (this.ws !== ws) return;
      this.ws = null;
      this.disposeSession();
      if (!this.running) return;
      const reasonText = reason?.toString("utf8") ?? "";
      if (this.isUnsupportedClose(code, reasonText)) {
        this.notifyUnsupported({ reason: reasonText || "unsupported", code });
        return;
      }
      this.logger?.({
        event: "gateway.tunnel.v2.disconnected",
        hostId: this.hostId,
        code,
        reason: reasonText,
      });
      this.scheduleReconnect();
    });

    ws.on("unexpected-response", (request, response) => {
      const status = response.statusCode ?? 0;
      this.logger?.({
        event: "gateway.tunnel.v2.unexpected_response",
        hostId: this.hostId,
        status,
      });
      response.resume();
      request.destroy();
      if (this.ws !== ws) return;
      this.ws = null;
      stopPing();
      this.disposeSession();
      if (status === 401) {
        this.logger?.({ event: "gateway.tunnel.v2.auth_rejected", hostId: this.hostId, status });
        this.stop();
        try {
          this.onAuthRejected?.();
        } catch {
          // ignore callback errors
        }
        return;
      }
      if (UNSUPPORTED_HTTP_STATUSES.has(status)) {
        this.notifyUnsupported({ reason: `http_${status}`, status });
        return;
      }
      if (this.running) this.scheduleReconnect();
    });

    ws.on("error", (error) => {
      this.logger?.({ event: "gateway.tunnel.v2.error", hostId: this.hostId, error: String(error) });
    });
  }

  private sendHello(ws: WebSocket): void {
    if (ws.readyState !== ws.OPEN) return;
    try {
      const payload = Buffer.from(
        JSON.stringify({
          hostId: this.hostId,
          transportVersion: 2,
          protocolVersion: PROTOCOL_VERSION,
        }),
        "utf8",
      );
      ws.send(
        encodeFrame({
          type: FrameType.HELLO,
          payload: new Uint8Array(payload),
        }),
        { binary: true },
        () => {
          // handshake frame sends are best-effort; transport errors surface via ws events
        },
      );
    } catch (error) {
      this.logger?.({
        event: "gateway.tunnel.v2.hello.failed",
        hostId: this.hostId,
        error: String(error),
      });
    }
  }

  private handleTextMessage(text: string): void {
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (
      frame.type === "session-revoked" &&
      typeof frame.userId === "string" &&
      frame.userId
    ) {
      this.logger?.({ event: "gateway.tunnel.v2.session_revoked", hostId: this.hostId, userId: frame.userId });
      try {
        this.onSessionRevoked?.(frame.userId);
      } catch {
        // ignore callback errors
      }
    }
  }

  private isUnsupportedClose(code: number, reason: string): boolean {
    if (UNSUPPORTED_CLOSE_CODES.has(code)) return true;
    return reason.length > 0 && UNSUPPORTED_CLOSE_REASON.test(reason);
  }

  private notifyUnsupported(info: GatewayTunnelV2UnsupportedInfo): void {
    this.unsupportedFlag = true;
    const payload = { hostId: this.hostId, ...info };
    this.logger?.({ event: "gateway.tunnel.v2.unsupported", ...payload });
    if (this.unsupportedNotified) {
      this.stop();
      return;
    }
    this.unsupportedNotified = true;
    this.stop();
    try {
      this.onUnsupported?.(info);
    } catch {
      // ignore callback errors
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.unsupportedFlag || this.reconnectTimer) return;
    const delay = Math.min(this.maxReconnectMs, this.reconnectMs * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
