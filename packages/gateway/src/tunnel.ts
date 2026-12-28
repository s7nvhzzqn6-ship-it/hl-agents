/**
 * Gateway ↔ Host 出站隧道：
 * - Host 主动用 WebSocket 连接 /api/host/tunnel（hostId + hostSecret 认证），不需要公网入站端口或每用户端口映射；
 * - Gateway 把用户的 HTTP / SSE / WebSocket 请求复用到对应 Host 的隧道上（流式请求/响应）；
 * - 隧道单连接多路复用，适合轻量 UI / API / 终端 / 远程桌面等交互流量，超限大文件需走直连。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpError } from "@hl/contracts";
import type { HostStore } from "./hosts.ts";

/** 单请求体上限（默认 64MB，环境变量可调；大附件/大文件仍建议直连电脑） */
const MAX_REQUEST_BODY_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.HL_GATEWAY_MAX_UPLOAD_BYTES || 64 * 1024 * 1024),
);
const RESPONSE_HEADER_TIMEOUT_MS = 120_000;
const RESPONSE_IDLE_TIMEOUT_MS = 30_000;
const MAX_CHUNK_BYTES = 256 * 1024;
const HOP_BY_HOP = ["connection", "upgrade", "keep-alive", "transfer-encoding", "content-length", "proxy-connection", "te", "trailer"];

interface PendingRequest {
  res: ServerResponse;
  hostId: string;
  userId?: string;
  headersSent: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingEntryWs {
  browser: WebSocket;
  hostId: string;
  userId?: string;
  ready: boolean;
  queue: Array<{ data: Buffer; binary: boolean }>;
  queueBytes: number;
}

export interface HostTunnelOptions {
  dailyTrafficLimitBytes?: number;
  userDailyTrafficLimitBytes?: number;
  maxPendingPerHost?: number;
  maxPendingPerUser?: number;
  maxPendingWsPerHost?: number;
  maxPendingWsPerUser?: number;
  maxResponseBufferBytes?: number;
  maxWsQueueBytes?: number;
}

function envPositiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? "");
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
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

function rawHttpError(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

export class HostTunnelHub {
  private readonly hosts: HostStore;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly entryWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly sockets = new Map<string, WebSocket>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingWs = new Map<string, PendingEntryWs>();
  private readonly dailyLimitBytes: number;
  private readonly userDailyLimitBytes: number;
  private readonly maxPendingPerHost: number;
  private readonly maxPendingPerUser: number;
  private readonly maxPendingWsPerHost: number;
  private readonly maxPendingWsPerUser: number;
  private readonly maxResponseBufferBytes: number;
  private readonly maxWsQueueBytes: number;
  private readonly userUsage = new Map<string, { inboundBytes: number; outboundBytes: number }>();
  private trafficDay = "";
  private inboundBytes = 0;
  private outboundBytes = 0;
  private requestCount = 0;
  private wsMessageCount = 0;

  constructor(
    hosts: HostStore,
    logger?: (event: Record<string, unknown>) => void,
    options: HostTunnelOptions = {},
  ) {
    this.hosts = hosts;
    this.logger = logger;
    const envMb = Number(process.env.HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB || 10000);
    this.dailyLimitBytes = options.dailyTrafficLimitBytes !== undefined
      ? Math.max(0, options.dailyTrafficLimitBytes)
      : (Number.isFinite(envMb) && envMb > 0 ? Math.floor(envMb * 1024 * 1024) : 0);
    const userEnvMb = Number(process.env.HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB || 0);
    this.userDailyLimitBytes = options.userDailyTrafficLimitBytes !== undefined
      ? Math.max(0, options.userDailyTrafficLimitBytes)
      : (Number.isFinite(userEnvMb) && userEnvMb > 0 ? Math.floor(userEnvMb * 1024 * 1024) : 0);
    this.maxPendingPerHost = Math.max(1, options.maxPendingPerHost ?? envPositiveNumber("HL_GATEWAY_MAX_PENDING_PER_HOST", 128));
    this.maxPendingPerUser = Math.max(1, options.maxPendingPerUser ?? envPositiveNumber("HL_GATEWAY_MAX_PENDING_PER_USER", 64));
    this.maxPendingWsPerHost = Math.max(1, options.maxPendingWsPerHost ?? envPositiveNumber("HL_GATEWAY_MAX_PENDING_WS_PER_HOST", 64));
    this.maxPendingWsPerUser = Math.max(1, options.maxPendingWsPerUser ?? envPositiveNumber("HL_GATEWAY_MAX_PENDING_WS_PER_USER", 32));
    this.maxResponseBufferBytes = Math.max(
      64 * 1024,
      options.maxResponseBufferBytes ?? envPositiveNumber("HL_GATEWAY_MAX_RESPONSE_BUFFER_BYTES", 8 * 1024 * 1024),
    );
    this.maxWsQueueBytes = Math.max(
      64 * 1024,
      options.maxWsQueueBytes ?? envPositiveNumber("HL_GATEWAY_MAX_WS_QUEUE_BYTES", 8 * 1024 * 1024),
    );
  }

  private rollTrafficDay(): string {
    const day = new Date().toISOString().slice(0, 10);
    if (this.trafficDay !== day) {
      this.trafficDay = day;
      this.inboundBytes = 0;
      this.outboundBytes = 0;
      this.requestCount = 0;
      this.wsMessageCount = 0;
      this.userUsage.clear();
    }
    return day;
  }

  private addInbound(bytes: number, userId?: string): void {
    this.rollTrafficDay();
    const amount = Math.max(0, bytes);
    this.inboundBytes += amount;
    if (userId) {
      const current = this.userUsage.get(userId) ?? { inboundBytes: 0, outboundBytes: 0 };
      current.inboundBytes += amount;
      this.userUsage.set(userId, current);
    }
  }

  private addOutbound(bytes: number, userId?: string): void {
    this.rollTrafficDay();
    const amount = Math.max(0, bytes);
    this.outboundBytes += amount;
    if (userId) {
      const current = this.userUsage.get(userId) ?? { inboundBytes: 0, outboundBytes: 0 };
      current.outboundBytes += amount;
      this.userUsage.set(userId, current);
    }
  }

  private userExceeded(userId?: string): boolean {
    if (!userId || this.userDailyLimitBytes <= 0) return false;
    this.rollTrafficDay();
    const usage = this.userUsage.get(userId);
    if (!usage) return false;
    return usage.inboundBytes + usage.outboundBytes >= this.userDailyLimitBytes;
  }

  trafficSnapshot(): {
    day: string;
    inboundBytes: number;
    outboundBytes: number;
    totalBytes: number;
    requests: number;
    wsMessages: number;
    dailyLimitBytes: number;
    userDailyLimitBytes: number;
    exceeded: boolean;
    byUser: Record<string, { inboundBytes: number; outboundBytes: number; totalBytes: number }>;
    resetsAt: string;
  } {
    const day = this.rollTrafficDay();
    const totalBytes = this.inboundBytes + this.outboundBytes;
    const byUser: Record<string, { inboundBytes: number; outboundBytes: number; totalBytes: number }> = {};
    for (const [userId, usage] of this.userUsage) {
      byUser[userId] = { ...usage, totalBytes: usage.inboundBytes + usage.outboundBytes };
    }
    const now = new Date();
    const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    return {
      day,
      inboundBytes: this.inboundBytes,
      outboundBytes: this.outboundBytes,
      totalBytes,
      requests: this.requestCount,
      wsMessages: this.wsMessageCount,
      dailyLimitBytes: this.dailyLimitBytes,
      userDailyLimitBytes: this.userDailyLimitBytes,
      exceeded: this.dailyLimitBytes > 0 && totalBytes >= this.dailyLimitBytes,
      byUser,
      resetsAt,
    };
  }

  trafficExceeded(userId?: string): boolean {
    if (this.userExceeded(userId)) return true;
    return this.trafficSnapshot().exceeded;
  }

  /** 隧道运行态摘要（管理控制台指标用） */
  stats(): {
    connectedHosts: number;
    pendingRequests: number;
    pendingWebSockets: number;
    traffic: ReturnType<HostTunnelHub["trafficSnapshot"]>;
  } {
    let connectedHosts = 0;
    for (const hostId of this.sockets.keys()) {
      if (this.has(hostId)) connectedHosts += 1;
    }
    return {
      connectedHosts,
      pendingRequests: this.pending.size,
      pendingWebSockets: this.pendingWs.size,
      traffic: this.trafficSnapshot(),
    };
  }

  /** 该 Host 当前是否有可用隧道 */
  has(hostId: string): boolean {
    const socket = this.sockets.get(hostId);
    return Boolean(socket && socket.readyState === socket.OPEN);
  }

  /** 挂到 Gateway 主 HTTP 服务的 upgrade 事件上（Host 主动出站的控制隧道） */
  attach(server: Server): void {
    server.on("upgrade", (req, socket, head) => this.handleControlUpgrade(req, socket, head));
  }

  private handleControlUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      rawHttpError(socket, 400, "Bad Request");
      return;
    }
    if (pathname !== "/api/host/tunnel") {
      rawHttpError(socket, 404, "Not Found");
      return;
    }
    const rawHostId = req.headers["x-host-id"];
    const rawSecret = req.headers["x-host-secret"];
    const hostId = (Array.isArray(rawHostId) ? rawHostId[0] : rawHostId ?? "").trim();
    const secret = (Array.isArray(rawSecret) ? rawSecret[0] : rawSecret ?? "").trim();
    if (!hostId || !secret) {
      rawHttpError(socket, 401, "Unauthorized");
      return;
    }
    try {
      this.hosts.verifyHostSecret(hostId, secret);
    } catch (error) {
      if (error instanceof HttpError) rawHttpError(socket, error.status, "Unauthorized");
      else rawHttpError(socket, 401, "Unauthorized");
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

    // 隧道保活：定期 ping，连续无 pong 视为半开连接并终止，避免在线状态僵尸
    let alive = true;
    const pingTimer = setInterval(() => {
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
    ws.on("pong", () => {
      alive = true;
    });

    ws.on("message", (raw) => {
      let frame: Record<string, unknown>;
      try {
        const text = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8");
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object") return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleFrame(hostId, ws, frame);
    });
    ws.on("close", () => {
      clearInterval(pingTimer);
      if (this.sockets.get(hostId) === ws) {
        this.sockets.delete(hostId);
        this.logger?.({ event: "gateway.tunnel.closed", hostId });
        this.failPending(hostId, "电脑连接已断开");
        this.failPendingWs(hostId, "电脑连接已断开");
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
    const wsPending = this.pendingWs.get(id);
    if (wsPending && wsPending.hostId === hostId) {
      const type = frame.type;
      if (type === "ws-open-ok") {
        wsPending.ready = true;
        const queued = wsPending.queue.splice(0);
        wsPending.queueBytes = 0;
        for (const item of queued) this.sendWsMessage(ws, id, item.data, item.binary);
        return;
      }
      if (type === "ws-error") {
        this.pendingWs.delete(id);
        try {
          wsPending.browser.close(1011, "电脑端连接失败");
        } catch {
          wsPending.browser.terminate();
        }
        return;
      }
      if (type === "ws-message") {
        if (typeof frame.data !== "string" || wsPending.browser.readyState !== wsPending.browser.OPEN) return;
        try {
          const buffer = Buffer.from(frame.data, "base64");
          this.addOutbound(buffer.length, wsPending.userId);
          this.wsMessageCount += 1;
          if (this.trafficExceeded(wsPending.userId)) {
            this.sendWsClose(ws, id, 1008, "traffic limit reached");
            this.closeEntryWs(id, 1008, "traffic limit reached");
            return;
          }
          if (frame.binary === true) wsPending.browser.send(buffer, { binary: true });
          else wsPending.browser.send(buffer.toString("utf8"));
        } catch {
          // ignore
        }
        return;
      }
      if (type === "ws-close") {
        this.pendingWs.delete(id);
        try {
          wsPending.browser.close(typeof frame.code === "number" ? frame.code : 1000, typeof frame.reason === "string" ? frame.reason : undefined);
        } catch {
          wsPending.browser.terminate();
        }
        return;
      }
    }
    const pending = this.pending.get(id);
    if (!pending || pending.hostId !== hostId) return;
    const type = frame.type;
    if (type === "response") {
      clearTimeout(pending.timer);
      if (this.trafficExceeded(pending.userId)) {
        this.abortOne(id, ws, 429, "TRAFFIC_LIMIT_REACHED", "今日 Gateway 中转流量已达上限");
        return;
      }
      const status = typeof frame.status === "number" ? frame.status : 502;
      const rawHeaders = frame.headers && typeof frame.headers === "object" ? (frame.headers as Record<string, unknown>) : {};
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
        const buffer = Buffer.from(frame.data, "base64");
        this.addOutbound(buffer.length, pending.userId);
        if (this.trafficExceeded(pending.userId)) {
          this.abortOne(id, ws, 429, "TRAFFIC_LIMIT_REACHED", "今日 Gateway 中转流量已达上限");
          return;
        }
        pending.res.write(buffer);
        if (pending.res.writableLength > this.maxResponseBufferBytes) {
          this.abortOne(id, ws, 502, "HOST_RESPONSE_BACKPRESSURE", "响应传输过慢，已中止");
          return;
        }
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

  private sendWsClose(ws: WebSocket, id: string, code: number, reason: string): void {
    try {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "ws-close", id, code, reason: reason.slice(0, 100) }));
      }
    } catch {
      // ignore
    }
  }

  private closeEntryWs(id: string, code: number, reason: string): void {
    const pending = this.pendingWs.get(id);
    if (!pending) return;
    this.pendingWs.delete(id);
    try {
      pending.browser.close(code, reason.slice(0, 100));
    } catch {
      pending.browser.terminate();
    }
  }

  /** 中止单个待处理请求：未发响应头则返回错误 JSON，已开始响应则直接断开连接，并通知 Host 取消 */
  private abortOne(id: string, ws: WebSocket, status: number, code: string, message: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.finish(id);
    this.sendCancel(ws, id);
    if (!pending.headersSent) {
      sendJson(pending.res, status, { error: { code, message } });
      return;
    }
    try {
      pending.res.destroy();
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

  private failPendingWs(hostId: string, message: string): void {
    for (const [id, pending] of [...this.pendingWs]) {
      if (pending.hostId !== hostId) continue;
      this.pendingWs.delete(id);
      try {
        pending.browser.close(1011, message.slice(0, 100));
      } catch {
        pending.browser.terminate();
      }
    }
  }

  /**
   * 主动关闭指定 Host 上所有 2026 入口长连接（SSE/待响应 HTTP/浏览器 WebSocket）。
   * 配合会话撤销：旧页面下一次请求/重连会被 401 拒绝并回到登录页。
   */
  closeEntryConnections(
    hostIds: Iterable<string>,
    reason = "登录已失效，请重新登录",
    userId?: string,
  ): void {
    const hosts = new Set(hostIds);
    if (hosts.size === 0 && !userId) return;
    const matches = (hostId: string, ownerUserId?: string): boolean =>
      hosts.has(hostId) || Boolean(userId && ownerUserId === userId);
    for (const [id, pending] of [...this.pending]) {
      if (!matches(pending.hostId, pending.userId)) continue;
      this.finish(id);
      const ws = this.sockets.get(pending.hostId);
      if (ws) this.sendCancel(ws, id);
      try {
        if (!pending.res.writableEnded) {
          if (!pending.headersSent) {
            sendJson(pending.res, 401, {
              error: { code: "SESSION_REVOKED", message: reason },
            });
          } else {
            pending.res.end();
          }
        }
      } catch {
        try {
          pending.res.destroy();
        } catch {
          // ignore
        }
      }
    }
    for (const [id, pending] of [...this.pendingWs]) {
      if (!matches(pending.hostId, pending.userId)) continue;
      const browser = pending.browser;
      const control = this.sockets.get(pending.hostId);
      this.pendingWs.delete(id);
      try {
        if (control && control.readyState === control.OPEN) {
          control.send(JSON.stringify({ type: "ws-close", id, code: 4001, reason }));
        }
      } catch {
        // ignore
      }
      try {
        browser.close(4001, reason.slice(0, 100));
      } catch {
        browser.terminate();
      }
    }
  }

  /** 强制断开 Host 控制隧道（密码重置后凭证失效，Host 需重新登录绑定） */
  disconnectHosts(
    hostIds: Iterable<string>,
    options: { reason?: string; notice?: Record<string, unknown> } = {},
  ): void {
    const reason = options.reason ?? "credentials revoked";
    for (const hostId of new Set(hostIds)) {
      const ws = this.sockets.get(hostId);
      if (!ws) continue;
      if (options.notice) {
        try {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(options.notice));
        } catch {
          // ignore
        }
      }
      try {
        ws.close(4001, reason.slice(0, 100));
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  }

  /** 把浏览器 HTTP/SSE 请求流式转发给 Host 隧道；返回 true 表示已接管响应 */
  async forward(
    hostId: string,
    req: IncomingMessage,
    res: ServerResponse,
    userId?: string,
  ): Promise<boolean> {
    const ws = this.sockets.get(hostId);
    if (!ws || ws.readyState !== ws.OPEN) {
      sendJson(res, 503, { error: { code: "HOST_OFFLINE", message: "电脑不在线，需要电脑登录才能连接" } });
      return true;
    }
    if (res.writableEnded || res.destroyed) return true;
    if (this.trafficExceeded(userId)) {
      sendJson(res, 429, { error: { code: "TRAFFIC_LIMIT_REACHED", message: "今日 Gateway 中转流量已达上限，请明天再试" } });
      return true;
    }
    const pendingForHost = [...this.pending.values()].filter((entry) => entry.hostId === hostId).length;
    const pendingForUser = userId
      ? [...this.pending.values()].filter((entry) => entry.userId === userId).length
      : 0;
    if (pendingForHost >= this.maxPendingPerHost || pendingForUser >= this.maxPendingPerUser) {
      sendJson(res, 429, { error: { code: "TOO_MANY_REQUESTS", message: "当前请求过多，请稍后再试" } });
      return true;
    }
    this.rollTrafficDay();
    this.requestCount += 1;
    const id = randomUUID();
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP.includes(key)) continue;
      headers[key] = value;
    }
    const pending: PendingRequest = {
      res,
      hostId,
      userId,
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
    const resetTimer = (ms: number): void => {
      const current = this.pending.get(id);
      if (!current || current.headersSent) return;
      clearTimeout(current.timer);
      current.timer = setTimeout(() => {
        const latest = this.pending.get(id);
        if (!latest || latest.headersSent) return;
        this.failOne(id, 504, "电脑响应超时");
        this.sendCancel(ws, id);
      }, ms);
      current.timer.unref?.();
    };
    try {
      ws.send(JSON.stringify({
        type: "request",
        id,
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers,
      }));
    } catch {
      this.failOne(id, 502, "隧道发送失败");
      return true;
    }
    void (async () => {
      let total = 0;
      try {
        for await (const chunk of req) {
          if (!this.pending.has(id)) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.length;
          if (total > MAX_REQUEST_BODY_BYTES) {
            const limitMb = Math.round(MAX_REQUEST_BODY_BYTES / (1024 * 1024));
            this.finish(id);
            this.sendCancel(ws, id);
            sendJson(res, 413, {
              error: {
                code: "BODY_TOO_LARGE",
                message: `请求过大（上限 ${limitMb}MB）：超大附件/文件请直接连接电脑，不经过 Gateway`,
              },
            });
            return;
          }
          resetTimer(RESPONSE_HEADER_TIMEOUT_MS);
          for (let offset = 0; offset < buffer.length; offset += MAX_CHUNK_BYTES) {
            if (!this.pending.has(id)) return;
            if (ws.readyState !== ws.OPEN) throw new Error("tunnel closed");
            const slice = buffer.subarray(offset, Math.min(buffer.length, offset + MAX_CHUNK_BYTES));
            this.addInbound(slice.length, userId);
            if (this.trafficExceeded(userId)) {
              this.abortOne(id, ws, 429, "TRAFFIC_LIMIT_REACHED", "今日 Gateway 中转流量已达上限");
              return;
            }
            ws.send(JSON.stringify({ type: "request-chunk", id, data: slice.toString("base64") }));
          }
        }
        if (!this.pending.has(id)) return;
        resetTimer(RESPONSE_IDLE_TIMEOUT_MS);
        if (ws.readyState !== ws.OPEN) throw new Error("tunnel closed");
        ws.send(JSON.stringify({ type: "request-end", id }));
      } catch {
        if (this.pending.has(id)) this.failOne(id, 502, "请求流中断");
      }
    })();
    return true;
  }

  private sendWsMessage(ws: WebSocket, id: string, data: Buffer, binary: boolean): void {
    try {
      if (ws.readyState !== ws.OPEN) return;
      const pending = this.pendingWs.get(id);
      this.addInbound(data.length, pending?.userId);
      this.wsMessageCount += 1;
      if (this.trafficExceeded(pending?.userId)) {
        this.sendWsClose(ws, id, 1008, "traffic limit reached");
        this.closeEntryWs(id, 1008, "traffic limit reached");
        return;
      }
      ws.send(JSON.stringify({ type: "ws-message", id, data: data.toString("base64"), binary }));
    } catch {
      // ignore
    }
  }

  /** 浏览器 WebSocket 升级：认证/路由由 entry 层负责，这里完成与 Host 隧道的多路复用 */
  openWebSocket(
    hostId: string,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    userId?: string,
  ): void {
    const control = this.sockets.get(hostId);
    if (!control || control.readyState !== control.OPEN) {
      rawHttpError(socket, 503, "Host Offline");
      return;
    }
    if (this.trafficExceeded(userId)) {
      rawHttpError(socket, 429, "Traffic Limit Reached");
      return;
    }
    const wsForHost = [...this.pendingWs.values()].filter((entry) => entry.hostId === hostId).length;
    const wsForUser = userId
      ? [...this.pendingWs.values()].filter((entry) => entry.userId === userId).length
      : 0;
    if (wsForHost >= this.maxPendingWsPerHost || wsForUser >= this.maxPendingWsPerUser) {
      rawHttpError(socket, 429, "Too Many WebSockets");
      return;
    }
    this.entryWss.handleUpgrade(req, socket, head, (browser) => {
      const id = randomUUID();
      const pending: PendingEntryWs = { browser, hostId, userId, ready: false, queue: [], queueBytes: 0 };
      this.pendingWs.set(id, pending);
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP.includes(key) || key === "sec-websocket-key" || key === "sec-websocket-version" || key === "sec-websocket-extensions" || key === "sec-websocket-protocol") continue;
        headers[key] = value;
      }
      const rawProtocols = req.headers["sec-websocket-protocol"];
      const protocols = Array.isArray(rawProtocols) ? rawProtocols.join(",") : rawProtocols ?? "";
      try {
        control.send(JSON.stringify({
          type: "ws-open",
          id,
          path: req.url ?? "/",
          headers,
          ...(protocols ? { protocols } : {}),
        }));
      } catch {
        this.pendingWs.delete(id);
        browser.close(1011, "tunnel unavailable");
        return;
      }
      browser.on("message", (data, isBinary) => {
        const current = this.pendingWs.get(id);
        if (!current) return;
        const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (!current.ready) {
          // 限制排队量与总字节数，避免 Host 迟迟不建立连接时占满内存
          if (current.queue.length >= 256 || current.queueBytes + buffer.length > this.maxWsQueueBytes) {
            this.sendWsClose(control, id, 1009, "queue overflow");
            this.closeEntryWs(id, 1009, "queue overflow");
            return;
          }
          current.queue.push({ data: buffer, binary: Boolean(isBinary) });
          current.queueBytes += buffer.length;
          return;
        }
        this.sendWsMessage(control, id, buffer, Boolean(isBinary));
      });
      browser.on("close", (code, reason) => {
        this.pendingWs.delete(id);
        try {
          if (control.readyState === control.OPEN) {
            control.send(JSON.stringify({ type: "ws-close", id, code, reason: reason.toString() }));
          }
        } catch {
          // ignore
        }
      });
      browser.on("error", () => {
        this.pendingWs.delete(id);
        try {
          if (control.readyState === control.OPEN) {
            control.send(JSON.stringify({ type: "ws-close", id, code: 1011, reason: "browser error" }));
          }
        } catch {
          // ignore
        }
      });
    });
  }

  close(): void {
    this.failPendingAll("Gateway 正在关闭");
    for (const pending of this.pendingWs.values()) {
      try {
        pending.browser.terminate();
      } catch {
        // ignore
      }
    }
    this.pendingWs.clear();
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
      this.entryWss.close();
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
