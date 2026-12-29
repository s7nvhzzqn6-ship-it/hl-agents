/**
 * Host → Gateway 出站连接：
 * - 使用 hostId + hostSecret 订阅 /api/host/events SSE（不暴露入站端口）
 * - 周期性 POST /api/host/heartbeat（默认约 10 秒一次）上报在线状态
 * - 断线自动指数退避重连
 *
 * 只负责传输与认证；事件交给 onEvent（后续接主 Bot 私聊助手会话）。
 */
import type { GatewayHostEvent } from "@hl/contracts";

export type GatewayLinkStatus = "stopped" | "connecting" | "connected" | "reconnecting";

export interface GatewayLinkOptions {
  url: string;
  hostId: string;
  hostSecret: string;
  /**
   * Host 隧道协议版本：1（默认，legacy JSON 隧道）或 2（二进制多路复用，
   * 失败/不支持时自动回退 v1）。也可用 HL_HOST_TRANSPORT_V2=1 开启。
   */
  transportVersion?: 1 | 2;
  /** transport v2 握手等待窗口（毫秒），超时后回退 v1；默认 2500 */
  transportV2FallbackMs?: number;
  heartbeatMs?: number;
  reconnectMs?: number;
  maxReconnectMs?: number;
  onEvent?: (event: GatewayHostEvent) => void;
  onStatus?: (status: GatewayLinkStatus) => void;
  /** Host 凭证被 Gateway 吊销（401）时回调；调用方应停止链接并要求用户重新登录 */
  onAuthRejected?: () => void;
  /** 每次心跳附带的数据（如本机 Bot 摘要，供 Gateway 日常门户展示） */
  heartbeatBody?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** 心跳响应里 Gateway 返回的 Host 自检信息（desktopControlUserId 等） */
  onHostInfo?: (host: Record<string, unknown>) => void;
  logger?: (event: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
}

export class GatewayLink {
  private readonly baseUrl: string;
  private readonly hostId: string;
  private readonly hostSecret: string;
  private readonly heartbeatMs: number;
  private readonly reconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly onEvent?: (event: GatewayHostEvent) => void;
  private readonly onStatus?: (status: GatewayLinkStatus) => void;
  private readonly onAuthRejected?: () => void;
  private readonly heartbeatBody?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  private readonly onHostInfo?: (host: Record<string, unknown>) => void;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly fetchImpl: typeof fetch;

  private status: GatewayLinkStatus = "stopped";
  private running = false;
  private abort: AbortController | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectWake: (() => void) | null = null;
  private attempt = 0;

  constructor(options: GatewayLinkOptions) {
    this.baseUrl = options.url.trim().replace(/\/$/, "");
    this.hostId = options.hostId;
    this.hostSecret = options.hostSecret;
    this.heartbeatMs = Math.max(2000, options.heartbeatMs ?? 10_000);
    this.reconnectMs = Math.max(100, options.reconnectMs ?? 1000);
    this.maxReconnectMs = Math.max(this.reconnectMs, options.maxReconnectMs ?? 30_000);
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus;
    this.onAuthRejected = options.onAuthRejected;
    this.heartbeatBody = options.heartbeatBody;
    this.onHostInfo = options.onHostInfo;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get state(): GatewayLinkStatus {
    return this.status;
  }

  private setStatus(next: GatewayLinkStatus): void {
    if (this.status === next) return;
    this.status = next;
    try {
      this.onStatus?.(next);
    } catch {
      // 回调异常不影响连接
    }
  }

  start(): void {
    if (this.running) return;
    if (!this.baseUrl || !this.hostId || !this.hostSecret) {
      this.logger?.({ event: "gateway.link.invalid", reason: "missing url/hostId/hostSecret" });
      return;
    }
    this.running = true;
    this.attempt = 0;
    this.setStatus("connecting");
    void this.sendHeartbeat();
    void this.run();
  }

  stop(): void {
    this.running = false;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectWake?.();
    this.reconnectWake = null;
    this.abort?.abort();
    this.abort = null;
    this.setStatus("stopped");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "x-host-id": this.hostId,
      "x-host-secret": this.hostSecret,
      ...extra,
    };
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      let payload: Record<string, unknown> = {};
      try {
        payload = (await this.heartbeatBody?.()) ?? {};
      } catch {
        payload = {};
      }
      const res = await this.fetchImpl(this.baseUrl + "/api/host/heartbeat", {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text().catch(() => "");
      if (res.status === 401) {
        this.handleUnauthorized();
        return;
      }
      if (!res.ok) {
        this.logger?.({ event: "gateway.link.heartbeat.failed", status: res.status, hostId: this.hostId });
      } else if (this.onHostInfo && text) {
        try {
          const payload = JSON.parse(text) as { host?: unknown };
          if (payload?.host && typeof payload.host === "object") {
            this.onHostInfo(payload.host as Record<string, unknown>);
          }
        } catch {
          // 忽略响应解析错误
        }
      }
    } catch {
      // Gateway 暂时不可达：SSE 重连会继续尝试
    }
  }

  private handleUnauthorized(): void {
    if (!this.running) return;
    this.logger?.({ event: "gateway.link.unauthorized", status: 401, hostId: this.hostId });
    this.stop();
    try {
      this.onAuthRejected?.();
    } catch {
      // callback errors must not break link shutdown
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.running) void this.sendHeartbeat();
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.reconnectWake = resolve;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.reconnectWake = null;
        resolve();
      }, ms);
      this.reconnectTimer.unref?.();
    });
  }

  private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (this.running) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.handleBlock(block);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // 已取消/断开
      }
    }
  }

  private handleBlock(block: string): void {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (data.length === 0) return;
    let payload: unknown;
    try {
      payload = JSON.parse(data.join("\n"));
    } catch {
      this.logger?.({ event: "gateway.link.bad_event", eventName: event });
      return;
    }
    if (!payload || typeof payload !== "object" || typeof (payload as { type?: unknown }).type !== "string") {
      return;
    }
    try {
      this.onEvent?.(payload as GatewayHostEvent);
    } catch (error) {
      this.logger?.({ event: "gateway.link.handler_error", error: String(error) });
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      const controller = new AbortController();
      this.abort = controller;
      try {
        const res = await this.fetchImpl(this.baseUrl + "/api/host/events", {
          method: "GET",
          headers: this.headers({ accept: "text/event-stream" }),
          signal: controller.signal,
        });
        if (res.status === 401) {
          await res.text().catch(() => "");
          this.handleUnauthorized();
          return;
        }
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          throw new Error(`gateway event stream failed: ${res.status} ${text.slice(0, 120)}`);
        }
        this.attempt = 0;
        this.setStatus("connected");
        this.startHeartbeat();
        // 建连后立即补一次心跳，避免重连后等待整个心跳周期
        void this.sendHeartbeat();
        await this.consume(res.body);
      } catch (error) {
        if (this.running && !(error instanceof Error && error.name === "AbortError")) {
          this.logger?.({ event: "gateway.link.disconnected", error: String(error) });
        }
      } finally {
        this.stopHeartbeat();
        this.abort = null;
      }
      if (!this.running) break;
      this.setStatus("reconnecting");
      const delay = Math.min(this.maxReconnectMs, this.reconnectMs * 2 ** Math.min(this.attempt, 5));
      this.attempt += 1;
      await this.sleep(delay);
    }
    if (this.status !== "stopped") this.setStatus("stopped");
  }
}
