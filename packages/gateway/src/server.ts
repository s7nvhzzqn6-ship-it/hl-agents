/**
 * Gateway HTTP 服务：全局账号、好友/分组、纯文字私聊与主机注册。
 * 纯 Node http + JSON；不依赖 host 进程或任何外部数据库。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { User, UserRole } from "@hl/contracts";
import { HttpError, isGlobalAdminUser } from "@hl/contracts";
import { GatewayAccounts } from "./accounts.ts";
import { GatewayAuditLog, type AuditInput } from "./audit.ts";
import { DmStore } from "./dm.ts";
import { SharedRoomStore } from "./rooms.ts";
import { GatewayEvents, GatewayHostEvents } from "./events.ts";
import { GatewayPresence } from "./presence.ts";
import { HOST_HEARTBEAT_TIMEOUT_MS, HostStore } from "./hosts.ts";
import { SocialStore } from "./social.ts";
import { HostTunnelHub, type HostTunnelOptions } from "./tunnel.ts";
import { GatewayPushHub } from "./push.ts";
import { clientAddress, GatewayBackupManager, LoginRateLimiter, RateLimiter } from "./maintenance.ts";
import {
  DEFAULT_GATEWAY_CA_CERT,
  DEFAULT_GATEWAY_STUN_URLS,
  type GatewayConfig,
} from "./kernel/config.ts";
import { createAccessLogger, createRequestId } from "./kernel/observability.ts";
import {
  DEFAULT_TURN_TTL_SECONDS,
  IceConfigError,
  P2PSignalingError,
  P2PSignalingService,
  TransportTicketService,
  buildIceServers,
  createKeyPair,
  decodeTicket,
  exportPrivateKeyPem,
  type P2PParticipant,
  type P2PSessionView,
  type P2PSignalType,
} from "./modules/transport/index.ts";
import { TransportRelayHub } from "./modules/transport/relay-hub.ts";

const DEFAULT_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
const GATEWAY_ASSET_PREFIX = "/gateway-assets/";
const GATEWAY_ASSET_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};
const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function plainResponse(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(body);
}

/** 提供 Gateway 自有静态资源（独立 /gateway-assets/ 命名空间，避免与 Host /assets/* 冲突）。 */
async function serveGatewayAsset(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  publicDir: string,
): Promise<boolean> {
  if (!pathname.startsWith(GATEWAY_ASSET_PREFIX)) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    plainResponse(res, 405, "method not allowed\n", { Allow: "GET, HEAD" });
    return true;
  }
  let relative = "";
  try {
    relative = decodeURIComponent(pathname.slice(GATEWAY_ASSET_PREFIX.length));
  } catch {
    relative = "";
  }
  const segments = relative.split("/");
  if (
    !relative ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    plainResponse(res, 404, "not found\n");
    return true;
  }
  const root = path.resolve(publicDir, "gateway-assets");
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) {
    plainResponse(res, 404, "not found\n");
    return true;
  }
  const contentType = GATEWAY_ASSET_TYPES[path.extname(file).toLowerCase()];
  if (!contentType) {
    plainResponse(res, 404, "not found\n");
    return true;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) {
      plainResponse(res, 404, "not found\n");
      return true;
    }
    const etag = `W/"${info.size}-${Math.floor(info.mtimeMs)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
      res.end();
      return true;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "ETag": etag,
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  } catch {
    plainResponse(res, 404, "not found\n");
  }
  return true;
}

export interface GatewayOptions {
  /** 数据目录；也可通过 config.dataDir 提供 */
  dataDir?: string;
  /** 集中配置（来自 kernel/loadGatewayConfig）；作为各选项的缺省值，直接选项优先 */
  config?: GatewayConfig;
  /** Gateway 网页控制台静态目录，默认 packages/gateway/public */
  publicDir?: string;
  host?: string;
  port?: number;
  /** 用户入口监听端口（2026 Bot 入口经 Caddy 反代到这里）；不传则不启动 */
  entryPort?: number;
  entryHost?: string;
  /** 2026 用户入口公网地址（如 https://111.228.50.55:2026）；缺省读 HL_GATEWAY_ENTRY_PUBLIC_URL 或按 2025→2026 约定推导 */
  entryPublicUrl?: string;
  publicUrl?: string;
  secure?: boolean;
  /** 2026 入口每日中转流量上限（字节）；缺省读 HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB（默认 10000MB） */
  trafficLimitBytes?: number;
  /** 每用户每日中转流量上限（字节）；未设置时读 HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB（默认不单独限制） */
  userTrafficLimitBytes?: number;
  /** 隧道并发/缓冲限制（测试或特殊部署可覆盖） */
  tunnelLimits?: Omit<HostTunnelOptions, "dailyTrafficLimitBytes" | "userDailyTrafficLimitBytes">;
  /** 仅测试/脚本用：预先指定首个 owner（否则读 HL_GATEWAY_ADMIN_USER/PASSWORD 或 bootstrap token） */
  admin?: { username: string; password: string };
  /** Host 心跳有效期（毫秒）；默认 45s，兼容旧版 30s 心跳，同时让休眠/断网 Host 自动离线 */
  hostHeartbeatTimeoutMs?: number;
  /** 后台检查心跳过期的间隔（毫秒）；默认 5s */
  hostHeartbeatSweepMs?: number;
  /** 登录会话有效期（毫秒）；默认 30 天，测试可覆盖 */
  sessionTtlMs?: number;
  /** 会话滑动续期最小间隔（毫秒）；默认 12 小时，测试可设 0 */
  sessionRenewMinIntervalMs?: number;
  /** 服务版本号（健康检查与运行指标展示）；缺省读 HL_VERSION 或 0.0.0 */
  version?: string;
  /** Transport v2（二进制多路复用通道）开关；缺省读 HL_GATEWAY_TRANSPORT_V2 */
  transportV2?: boolean;
  /** WebRTC P2P 信令开关；缺省读 HL_GATEWAY_P2P_ENABLED（默认关闭） */
  p2pEnabled?: boolean;
  /** P2P ICE 配置覆盖（测试用）；缺省读 HL_GATEWAY_STUN_URLS / HL_GATEWAY_TURN_URLS */
  stunUrls?: readonly string[];
  turnUrls?: readonly string[];
  turnSecret?: string;
  p2pTurnTtlSeconds?: number;
  p2pSessionTtlMs?: number;
  p2pTicketTtlSeconds?: number;
  p2pSweepMs?: number;
  logger?: (event: Record<string, unknown>) => void;
}

export interface RunningGateway {
  port: number;
  url: string;
  /** 首次启动且未配置 owner 时存在；用它 POST /api/bootstrap 创建 owner */
  bootstrapToken?: string;
  accounts: GatewayAccounts;
  audit: GatewayAuditLog;
  social: SocialStore;
  dm: DmStore;
  rooms: SharedRoomStore;
  hosts: HostStore;
  events: GatewayEvents;
  hostEvents: GatewayHostEvents;
  /** Host 出站 HTTP 隧道（用户入口经此转发到用户当前在线的主电脑） */
  tunnel: HostTunnelHub;
  /** Transport v2 中继与 Host v2 多路复用管理 */
  transportHub?: TransportRelayHub;
  /** P2P signaling 服务（仅 HL_GATEWAY_P2P_ENABLED=1 时存在） */
  transportSignaling?: P2PSignalingService;
  /** Ed25519 ticket 签发服务（仅 P2P 启用时存在） */
  transportTickets?: TransportTicketService;
  transportV2?: boolean;
  p2pEnabled?: boolean;
  /** Gateway 统一 Web Push 订阅与投递 */
  push: GatewayPushHub;
  /** 数据快照备份管理 */
  backups: GatewayBackupManager;
  /** 用户入口（2026）实际监听端口/本地地址；未启用时不存在 */
  entryPort?: number;
  entryUrl?: string;
  /** 启动时使用的集中配置（若调用方传入） */
  config?: GatewayConfig;
  /** 实际运行版本号（健康检查/就绪检查） */
  version?: string;
  /** 服务是否已初始化且未进入关闭流程 */
  isReady?: () => boolean;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 512 * 1024;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "BODY_TOO_LARGE", "请求体过大");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "请求体不是合法 JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function sendNoContent(res: ServerResponse, status = 204): void {
  res.writeHead(status, { "Cache-Control": "no-store" });
  res.end();
}

function requireString(value: unknown, field: string, max = 4000): string {
  if (typeof value !== "string") throw new HttpError(422, "INVALID_INPUT", `${field} 必须是字符串`);
  if (value.length > max) throw new HttpError(422, "INVALID_INPUT", `${field} 过长`);
  return value;
}

function requireRole(value: unknown): UserRole {
  if (value !== "owner" && value !== "admin" && value !== "member" && value !== "viewer") {
    throw new HttpError(422, "INVALID_ROLE", "角色无效");
  }
  return value;
}

const ENV_FLAG_TRUE = new Set(["1", "true", "yes", "on"]);

function envFlag(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (ENV_FLAG_TRUE.has(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function envPositiveInt(name: string, fallback: number, min = 1): number {
  const value = Number(process.env[name] ?? "");
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

function parseEnvUrlList(name: string, fallback: readonly string[]): readonly string[] {
  const raw = process.env[name];
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function rejectUpgrade(socket: import("node:stream").Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

async function loadTicketService(dataDir: string): Promise<TransportTicketService> {
  const envValue = process.env.HL_GATEWAY_P2P_TICKET_KEY?.trim();
  if (envValue) {
    let pem = envValue;
    if (!pem.includes("-----BEGIN")) {
      try {
        pem = await readFile(envValue, "utf8");
      } catch {
        throw new HttpError(500, "P2P_KEY_INVALID", "HL_GATEWAY_P2P_TICKET_KEY 不是合法的 PEM 或文件路径");
      }
    }
    try {
      return new TransportTicketService({ privateKey: pem, kid: "k1" });
    } catch (error) {
      throw new HttpError(500, "P2P_KEY_INVALID", error instanceof Error ? error.message : "P2P ticket key invalid");
    }
  }
  const file = path.join(dataDir, "gateway-transport-ticket-key.pem");
  let pem: string | undefined;
  try {
    pem = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (pem !== undefined) {
    if (!pem.includes("-----BEGIN")) {
      throw new HttpError(500, "P2P_KEY_INVALID", "P2P ticket key file is not a PEM key");
    }
    try {
      return new TransportTicketService({ privateKey: pem, kid: "k1" });
    } catch (error) {
      throw new HttpError(500, "P2P_KEY_INVALID", error instanceof Error ? error.message : "P2P ticket key invalid");
    }
  }
  const pair = createKeyPair("k1");
  const generated = exportPrivateKeyPem(pair.privateKey);
  try {
    await writeFile(file, generated, { mode: 0o600, flag: "wx" });
    await chmod(file, 0o600).catch(() => undefined);
    return TransportTicketService.fromKeyPair(pair);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = await readFile(file, "utf8");
      try {
        return new TransportTicketService({ privateKey: existing, kid: "k1" });
      } catch (inner) {
        throw new HttpError(500, "P2P_KEY_INVALID", inner instanceof Error ? inner.message : "P2P ticket key invalid");
      }
    }
    throw error;
  }
}

function signalTypeFromBody(body: Record<string, unknown>): P2PSignalType | null {
  const raw = typeof body.kind === "string" ? body.kind : typeof body.type === "string" ? body.type : "";
  switch (raw) {
    case "offer":
      return "offer";
    case "answer":
      return "answer";
    case "ice":
    case "candidate":
      return "candidate";
    case "bye":
      return "bye";
    case "error":
      return "error";
    default:
      return null;
  }
}

function signalingHttpError(error: P2PSignalingError): HttpError {
  switch (error.code) {
    case "session_not_found":
      return new HttpError(404, "P2P_SESSION_NOT_FOUND", error.message);
    case "too_many_sessions":
      return new HttpError(429, "TOO_MANY_P2P_SESSIONS", error.message);
    case "invalid_input":
      return new HttpError(422, "INVALID_INPUT", error.message);
    case "invalid_state":
      return new HttpError(409, "INVALID_STATE", error.message);
    case "forbidden_participant":
      return new HttpError(403, "FORBIDDEN", error.message);
    case "invalid_signal_type":
      return new HttpError(422, "INVALID_SIGNAL_TYPE", error.message);
    case "invalid_payload":
      return new HttpError(422, "INVALID_PAYLOAD", error.message);
    case "payload_too_large":
      return new HttpError(413, "PAYLOAD_TOO_LARGE", error.message);
    case "signal_quota_exceeded":
      return new HttpError(429, "SIGNAL_QUOTA_EXCEEDED", error.message);
    case "invalid_sequence":
      return new HttpError(409, "INVALID_SEQUENCE", error.message);
    default:
      return new HttpError(400, "P2P_ERROR", error.message);
  }
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const config = options.config;
  const dataDir = options.dataDir ?? config?.dataDir;
  if (!dataDir) throw new Error("GatewayOptions requires dataDir or config.dataDir");
  const version = options.version ?? config?.version ?? process.env.HL_VERSION ?? "0.0.0";
  const port = options.port ?? config?.server.port ?? 0;
  const host = options.host ?? config?.server.host ?? "127.0.0.1";
  const publicUrl = options.publicUrl ?? config?.server.publicUrl;
  const entryPort =
    options.entryPort ?? (config?.server.entry.enabled ? config.server.entry.port : undefined);
  const entryHost = options.entryHost ?? config?.server.entry.host ?? "127.0.0.1";
  const entryPublicUrl = options.entryPublicUrl ?? config?.server.entry.publicUrl;
  const caCert = config?.server.caCert ?? process.env.HL_GATEWAY_CA_CERT ?? DEFAULT_GATEWAY_CA_CERT;
  const admin =
    options.admin ??
    (config?.auth.adminUsername && config.auth.adminPassword
      ? { username: config.auth.adminUsername, password: config.auth.adminPassword }
      : undefined);
  const transportV2 = options.transportV2 ?? config?.transport.v2 ?? envFlag("HL_GATEWAY_TRANSPORT_V2", false);
  const p2pEnabled = options.p2pEnabled ?? config?.p2p.enabled ?? envFlag("HL_GATEWAY_P2P_ENABLED", false);
  const stunUrls =
    options.stunUrls ?? config?.p2p.stunUrls ?? parseEnvUrlList("HL_GATEWAY_STUN_URLS", DEFAULT_GATEWAY_STUN_URLS);
  const turnUrls = options.turnUrls ?? config?.p2p.turnUrls ?? parseEnvUrlList("HL_GATEWAY_TURN_URLS", []);
  const turnSecret = options.turnSecret ?? config?.p2p.turnSecret ?? (process.env.HL_GATEWAY_TURN_SECRET || undefined);
  const p2pTurnTtlSeconds = Math.min(
    86_400,
    Math.max(1, options.p2pTurnTtlSeconds ?? envPositiveInt("HL_GATEWAY_TURN_TTL_SECONDS", DEFAULT_TURN_TTL_SECONDS)),
  );
  const p2pSessionTtlMs = Math.max(1_000, options.p2pSessionTtlMs ?? envPositiveInt("HL_GATEWAY_P2P_SESSION_TTL_MS", 60_000));
  const p2pTicketTtlSeconds = Math.max(
    1,
    options.p2pTicketTtlSeconds ?? envPositiveInt("HL_GATEWAY_P2P_TICKET_TTL_SECONDS", 60),
  );
  const p2pConnectTimeoutMs = config ? config.p2p.connectTimeoutMs : envPositiveInt("HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS", 4_000);
  const p2pSweepMs = Math.max(100, options.p2pSweepMs ?? 5_000);
  const p2pTurnOnly = envFlag("HL_GATEWAY_P2P_TURN_ONLY", false);
  const trafficLimitBytes =
    options.trafficLimitBytes ??
    (config ? config.limits.dailyTrafficLimitMb * 1024 * 1024 : undefined);
  const userTrafficLimitBytes =
    options.userTrafficLimitBytes ??
    (config ? config.limits.userDailyTrafficLimitMb * 1024 * 1024 : undefined);
  const accessLog = createAccessLogger(options.logger);
  const startedAtMs = Date.now();
  let initialized = false;
  let closing = false;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const accounts = new GatewayAccounts({
    dataDir,
    secure: options.secure ?? publicUrl?.startsWith("https://") ?? false,
    ...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
    ...(options.sessionRenewMinIntervalMs !== undefined ? { renewMinIntervalMs: options.sessionRenewMinIntervalMs } : {}),
    ...(admin ? { admin } : {}),
  });
  await accounts.init();
  const audit = new GatewayAuditLog(dataDir, options.logger);
  await audit.load();
  const social = new SocialStore(dataDir, accounts, options.logger);
  await social.load();
  const dm = new DmStore(dataDir, accounts, social, options.logger);
  await dm.load();
  const hosts = new HostStore(dataDir, accounts, options.logger);
  await hosts.load();
  // 在线状态层在事件总线之后装配：连接数变化回调里延迟引用（绑定后生效）
  let presence: GatewayPresence | undefined;
  const events = new GatewayEvents({ onChange: (userId) => presence?.evaluate(userId) });
  const hostEvents = new GatewayHostEvents({ onChange: (hostId) => presence?.evaluateHost(hostId) });
  const tunnel = new HostTunnelHub(
    hosts,
    options.logger,
    {
      ...options.tunnelLimits,
      ...(trafficLimitBytes !== undefined ? { dailyTrafficLimitBytes: trafficLimitBytes } : {}),
      ...(userTrafficLimitBytes !== undefined ? { userDailyTrafficLimitBytes: userTrafficLimitBytes } : {}),
    },
  );
  const transportHub = new TransportRelayHub({
    ...(options.logger ? { logger: options.logger } : {}),
    onHostOnline: (hostId) => {
      void hosts.setPresence(hostId, true).catch(() => undefined);
      presence?.evaluateHost(hostId);
    },
    onHostOffline: (hostId) => {
      if (!tunnel.has(hostId)) void hosts.setPresence(hostId, false).catch(() => undefined);
      presence?.evaluateHost(hostId);
    },
  });
  const hostHeartbeatTimeoutMs = Math.max(200, options.hostHeartbeatTimeoutMs ?? HOST_HEARTBEAT_TIMEOUT_MS);
  const hostHeartbeatSweepMs = Math.max(50, options.hostHeartbeatSweepMs ?? 5_000);
  presence = new GatewayPresence({ events, hostEvents, hosts, tunnel, social, hostHeartbeatTimeoutMs });
  social.setPresenceProvider({ isOnline: (userId) => presence!.isOnline(userId) });
  /** 真正可访问的 Host：隧道（v1 或 v2）在线且最近心跳未过期（控制台与入口共用同一判定） */
  const hostOnline = (hostId: string): boolean =>
    (tunnel.has(hostId) || transportHub.hasV2(hostId)) &&
    hosts.isHeartbeatFresh(hostId, Date.now(), hostHeartbeatTimeoutMs);
  const liveHost = <T extends { id: string; status: "online" | "offline" }>(host: T): T => ({
    ...host,
    status: hostOnline(host.id) ? "online" : "offline",
  });
  const ownerBots = (userId: string): Array<import("@hl/contracts").SharedMyBotOption & { homeHostId: string }> => {
    const home = hosts.homeHostId(userId);
    if (!home) return [];
    const host = hosts.listHosts(userId).find((entry) => entry.id === home);
    const online = hostOnline(home);
    return (host?.bots ?? []).map((bot) => ({
      botId: bot.id,
      name: bot.name,
      ...(bot.group ? { purpose: bot.group } : {}),
      online,
      alreadyInRoom: false,
      homeHostId: home,
    }));
  };
  const rooms = new SharedRoomStore({
    dataDir,
    accounts,
    social,
    hosts,
    events,
    hostEvents,
    isUserOnline: (userId) => presence?.isOnline(userId) ?? false,
    isHostOnline: hostOnline,
    myBots: ownerBots,
    logger: options.logger,
  });
  await rooms.load();
  rooms.redispatchPending();
  let transportSignaling: P2PSignalingService | undefined;
  let transportTickets: TransportTicketService | undefined;
  let p2pSweepTimer: ReturnType<typeof setInterval> | undefined;
  /** 统一 Host 生命周期清理：断开入口长连接、隧道与 Host 事件流 */
  const teardownHost = (hostId: string, reason: string, notice?: Record<string, unknown>): void => {
    tunnel.closeEntryConnections([hostId], "电脑已离线，请重新连接");
    tunnel.disconnectHosts([hostId], { reason, ...(notice ? { notice } : {}) });
    transportHub.disconnectHost(hostId, 4001, reason);
    transportSignaling?.revokeHost(hostId);
    hostEvents.closeHost(hostId);
    presence?.evaluateHost(hostId);
  };
  const expireStaleHosts = async (): Promise<void> => {
    const expired = await hosts.expireStaleHosts(Date.now(), hostHeartbeatTimeoutMs);
    for (const hostId of expired) {
      teardownHost(hostId, "heartbeat timeout");
      options.logger?.({ event: "gateway.host.heartbeat_timeout", hostId });
    }
  };
  await expireStaleHosts();
  const heartbeatSweep = setInterval(() => {
    void expireStaleHosts().catch(() => undefined);
  }, hostHeartbeatSweepMs);
  heartbeatSweep.unref?.();
  if (p2pEnabled) {
    transportTickets = await loadTicketService(dataDir);
    transportSignaling = new P2PSignalingService({
      tickets: transportTickets,
      sessionTtlMs: p2pSessionTtlMs,
      ticketTtlSeconds: p2pTicketTtlSeconds,
      onHostEvent: (event) => {
        if (event.type === "p2p.session.created") {
          hostEvents.publish(event.hostId, {
            type: "p2p.session",
            sessionId: event.sessionId,
            hostId: event.hostId,
            userId: event.userId,
            deviceId: event.deviceId,
            role: event.role,
            desktopControl: event.desktopControl,
            scopes: event.scopes,
            expiresAt: event.expiresAt,
          });
        } else if (event.type === "p2p.signal") {
          hostEvents.publish(event.hostId, {
            type: "p2p.signal",
            sessionId: event.sessionId,
            hostId: event.hostId,
            userId: event.userId,
            seq: event.seq,
            from: event.from,
            to: event.to,
            signalType: event.signalType,
            payload: event.payload,
            createdAt: event.createdAt,
          });
        } else {
          hostEvents.publish(event.hostId, {
            type: "p2p.session.state",
            sessionId: event.sessionId,
            hostId: event.hostId,
            userId: event.userId,
            previousState: event.previousState,
            state: event.state,
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
            at: event.at,
          });
        }
      },
    });
    p2pSweepTimer = setInterval(() => {
      try {
        transportSignaling?.sweep(Date.now());
      } catch {
        // ignore sweep failures
      }
    }, p2pSweepMs);
    p2pSweepTimer.unref?.();
  }
  const push = new GatewayPushHub(dataDir, options.logger);
  await push.init();
  const backups = new GatewayBackupManager(dataDir, {
    logger: options.logger,
    ...(config
      ? { keep: config.backup.keep, intervalMs: config.backup.intervalHours * 60 * 60 * 1000 }
      : {}),
  });
  await backups.init();
  const loginLimiter = new LoginRateLimiter();
  const friendRequestLimiter = new RateLimiter(30, 60 * 60_000, "FRIEND_REQUEST_RATE_LIMITED", "好友请求发送过于频繁，请稍后再试");
  const friendInviteLimiter = new RateLimiter(20, 60 * 60_000, "FRIEND_INVITE_RATE_LIMITED", "创建好友邀请过于频繁，请稍后再试");
  const dmSendLimiter = new RateLimiter(120, 60_000, "DM_RATE_LIMITED", "消息发送过于频繁，请稍后再试");
  const hostNotifyLimiter = new RateLimiter(60, 60_000, "HOST_NOTIFY_RATE_LIMITED", "通知发送过于频繁，请稍后再试");
  const hostRegisterLimiter = new RateLimiter(20, 60 * 60_000, "HOST_CREATE_RATE_LIMITED", "创建电脑次数过多，请稍后再试");
  const parsedMaxHosts = Number(process.env.HL_GATEWAY_MAX_HOSTS_PER_USER || 5);
  const maxHostsPerUser =
    config?.limits.maxHostsPerUser ??
    (Number.isFinite(parsedMaxHosts) && parsedMaxHosts > 0 ? Math.floor(parsedMaxHosts) : 5);
  const allowedOriginHosts = new Set<string>();
  if (publicUrl) {
    try { allowedOriginHosts.add(new URL(publicUrl).host); } catch { /* ignore */ }
  }
  const assertSameOrigin = (req: IncomingMessage): void => {
    const origin = req.headers.origin;
    if (!origin) return;
    try {
      const parsed = new URL(origin);
      const hosts: string[] = [];
      for (const raw of [req.headers.host, req.headers["x-forwarded-host"]]) {
        const value = Array.isArray(raw) ? raw[0] : raw;
        if (value) hosts.push(value.split(",")[0]!.trim());
      }
      for (const host of allowedOriginHosts) hosts.push(host);
      if (hosts.some((host) => host && host.toLowerCase() === parsed.host.toLowerCase())) return;
    } catch {
      // fall through
    }
    throw new HttpError(403, "CSRF_REJECTED", "请求来源不被允许");
  };
  const requestIsHttps = (req: IncomingMessage): boolean => {
    const forwarded = req.headers["x-forwarded-proto"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? "";
    if (first.split(",")[0]?.trim().toLowerCase() === "https") return true;
    return Boolean((req.socket as { encrypted?: boolean }).encrypted);
  };
  const entryHostCookie = (req: IncomingMessage, hostId: string): string =>
    `hl_entry_host=${encodeURIComponent(hostId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}${requestIsHttps(req) ? "; Secure" : ""}`;
  const clearEntryHostCookie = (req: IncomingMessage): string =>
    `hl_entry_host=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${requestIsHttps(req) ? "; Secure" : ""}`;
  /** admin 控制台「进入电脑」跳转用的 2026 入口公网基地址；服务监听后补全本地实际地址 */
  let entryPublicBase = (entryPublicUrl ?? process.env.HL_GATEWAY_ENTRY_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (!entryPublicBase && publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      // 文档约定的双端口部署：2025 管理后台 / 2026 用户入口
      if (parsed.port === "2025") {
        parsed.port = "2026";
        entryPublicBase = parsed.toString().replace(/\/+$/, "");
      }
    } catch {
      // ignore
    }
  }
  const attemptLogin = async (req: IncomingMessage, username: string, password: string) => {
    const key = clientAddress(req);
    loginLimiter.check(key);
    try {
      const result = await accounts.login(username, password);
      loginLimiter.success(key);
      await audit.record({
        action: "auth.login",
        actorUserId: result.user.id,
        actorName: result.user.name,
        targetType: "user",
        targetId: result.user.id,
        ip: key,
      });
      return result;
    } catch (error) {
      loginLimiter.fail(key);
      await audit.record({
        action: "auth.login_failed",
        actorName: username.slice(0, 64),
        targetType: "user",
        ip: key,
        detail: { reason: error instanceof HttpError ? error.code : "ERROR" },
      });
      throw error;
    }
  };
  const entryHtmlPath = path.join(options.publicDir ?? DEFAULT_PUBLIC_DIR, "entry.html");
  const entryHtml = entryPort !== undefined
    ? await readFile(entryHtmlPath, "utf8").catch(() => "<!doctype html><meta charset=utf-8><title>HL Agents</title><p>需要电脑登录才能连接</p>")
    : "";

  const requireUser = (req: IncomingMessage): User => accounts.requireUser(req.headers.cookie);
  const requireAdmin = (req: IncomingMessage): User => accounts.requireAdmin(req.headers.cookie);
  const recordAudit = (req: IncomingMessage, input: Omit<AuditInput, "ip">): Promise<void> =>
    audit.record({ ...input, ip: clientAddress(req) });

  /** 重置密码后的统一清退：撤销会话、关闭入口长连接并吊销该用户 Host 凭证 */
  const revokeUserAccess = async (userId: string): Promise<void> => {
    events.closeUser(userId);
    const hostIds = await hosts.revokeHostSecretsForUser(userId);
    for (const hostId of hostIds) {
      teardownHost(hostId, "credentials revoked", { type: "session-revoked", userId, reason: "密码已重置，请重新登录" });
    }
    transportHub.closeUserConnections(userId, 4001, "密码已重置，请重新登录");
    transportSignaling?.revokeUser(userId);
    tunnel.closeEntryConnections([], "密码已重置，请重新登录", userId);
  };

  /** Host 出站接口认证：x-host-id + x-host-secret */
  const verifyHostRequest = (req: IncomingMessage): { id: string; ownerUserId: string } => {
    const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
    const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
    return hosts.verifyHostSecret(hostId, secret);
  };

  /** 只有该用户的主电脑（home host）可以代表其主 Bot 读取社交数据或代发私聊 */
  const requireHomeHostOwner = (hostId: string, ownerUserId: string): User => {
    if (!hosts.isHomeHost(ownerUserId, hostId)) {
      throw new HttpError(403, "NOT_HOME_HOST", "只有用户的主电脑可以操作主 Bot 社交能力");
    }
    return accounts.requireUserById(ownerUserId);
  };

  /** 主 Bot 消息发送后的统一分发：用户事件、离线推送、对端主电脑转发（供多个 Host 接口复用） */
  const deliverBotMessage = async (
    ownerUserId: string,
    input: { botId: string; conversationId: string; content: string; clientMessageId?: string },
  ): Promise<{ message: Awaited<ReturnType<DmStore["sendBotMessage"]>>["message"]; conversation: ReturnType<DmStore["getConversation"]> }> => {
    const result = await dm.sendBotMessage(ownerUserId, input);
    const conversation = dm.getConversation(ownerUserId, result.conversation.id);
    const recipientIds = conversation.participants.map((p) => p.id);
    events.publishMany(recipientIds, {
      type: "dm.message",
      conversationId: conversation.id,
      message: result.message,
    });
    for (const participant of conversation.participants) {
      if (participant.id === ownerUserId) continue;
      if (events.subscriberCount(participant.id) === 0 && !dm.isMuted(participant.id, conversation.id)) {
        void push.notifyUsers([participant.id], {
          title: "hl · 新消息",
          body: String(result.message.content).slice(0, 120),
          url: `/?dm=${encodeURIComponent(ownerUserId)}`,
          tag: `dm-${conversation.id}`,
        }).catch(() => undefined);
      }
    }
    // 对方也在监听时，把新的 bot 消息同样转发给其主电脑（如对方也授予了权限）
    for (const participant of conversation.participants) {
      if (participant.id === ownerUserId) continue;
      const peerPolicy = dm.getBotPolicy(participant.id, conversation.id);
      const peerHome = hosts.homeHostId(participant.id);
      if (peerPolicy.mode !== "off" && peerHome) {
        hostEvents.publish(peerHome, {
          type: "dm.message",
          conversationId: conversation.id,
          ownerUserId: participant.id,
          peerUserId: ownerUserId,
          botMode: peerPolicy.mode,
          message: result.message,
          conversation: dm.getConversation(participant.id, conversation.id),
          recentMessages: dm.listMessages(participant.id, conversation.id, { limit: 20 }).messages,
        });
      }
    }
    return { message: result.message, conversation };
  };

  const requireP2P = (): P2PSignalingService => {
    if (!p2pEnabled || !transportSignaling) {
      throw new HttpError(409, "P2P_DISABLED", "P2P 传输未启用");
    }
    return transportSignaling;
  };
  const iceResponse = (userId: string) => {
    const now = Date.now();
    const expiresAt = new Date(now + p2pTurnTtlSeconds * 1000).toISOString();
    let iceServers;
    try {
      iceServers = buildIceServers({
        stunUrls: p2pTurnOnly ? [] : stunUrls,
        turnUrls,
        ...(turnSecret !== undefined ? { turnSecret } : {}),
        userId,
        ttlSeconds: p2pTurnTtlSeconds,
        now,
      });
    } catch (error) {
      if (error instanceof IceConfigError) {
        throw new HttpError(503, "P2P_MISCONFIGURED", error.message);
      }
      throw error;
    }
    return {
      iceServers,
      iceTransportPolicy: p2pTurnOnly ? ("relay" as const) : ("all" as const),
      ttlSeconds: p2pTurnTtlSeconds,
      expiresAt,
    };
  };
  const parseSignalBody = (
    body: Record<string, unknown>,
  ): { type: P2PSignalType; payload?: unknown; seq?: number } => {
    const type = signalTypeFromBody(body);
    if (!type) throw new HttpError(422, "INVALID_SIGNAL_TYPE", "kind 必须是 offer / answer / ice / bye / error");
    let seq: number | undefined;
    if (body.seq !== undefined) {
      if (typeof body.seq !== "number" || !Number.isInteger(body.seq) || body.seq <= 0) {
        throw new HttpError(422, "INVALID_SEQUENCE", "seq 必须是正整数");
      }
      seq = body.seq;
    }
    return {
      type,
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(seq !== undefined ? { seq } : {}),
    };
  };

  const handleP2PRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
    knownUser?: User,
  ): Promise<boolean> => {
    const isUserRoute = pathname.startsWith("/api/transport/p2p/");
    const isHostRoute = pathname.startsWith("/api/host/p2p/");
    if (!isUserRoute && !isHostRoute) return false;

    if (method === "GET" && pathname === "/api/transport/p2p/ice") {
      const signaling = requireP2P();
      const user = knownUser ?? requireUser(req);
      const sessionId = url.searchParams.get("sessionId");
      if (sessionId) {
        const session = signaling.getSession(sessionId);
        if (!session) throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
        if (session.userId !== user.id) throw new HttpError(403, "FORBIDDEN", "无权访问该会话");
      }
      sendJson(res, 200, iceResponse(user.id));
      return true;
    }

    if (method === "POST" && pathname === "/api/transport/p2p/sessions") {
      const signaling = requireP2P();
      const user = knownUser ?? requireUser(req);
      const body = await readJson(req);
      const hostId = requireString(body.hostId, "hostId", 128).trim();
      if (!hostId) throw new HttpError(422, "INVALID_INPUT", "hostId 不能为空");
      const hostView = hosts.listHosts(user.id).find((entry) => entry.id === hostId);
      if (!hostView) throw new HttpError(403, "FORBIDDEN", "无权访问该电脑");
      if (!hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "该电脑不在线，需要电脑登录才能连接");
      const deviceId =
        typeof body.deviceId === "string" && body.deviceId.trim()
          ? body.deviceId.trim().slice(0, 64)
          : "client";
      const globalAdmin = isGlobalAdminUser(user);
      const desktopControl = hostView.desktopControlUserId === user.id || globalAdmin;
      let created: ReturnType<P2PSignalingService["createSession"]>;
      try {
        created = signaling.createSession({
          userId: user.id,
          hostId,
          deviceId,
          role: hostView.role,
          desktopControl,
          globalAdmin,
          ...(body.scopes !== undefined ? { scopes: body.scopes as readonly string[] } : {}),
          ttlMs: p2pSessionTtlMs,
          ticketTtlSeconds: p2pTicketTtlSeconds,
        });
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      const sessionView = signaling.getSession(created.sessionId);
      const claims = decodeTicket(created.ticket)?.claims;
      const ice = iceResponse(user.id);
      sendJson(res, 201, {
        session: {
          id: created.sessionId,
          sessionId: created.sessionId,
          hostId,
          userId: user.id,
          deviceId,
          role: hostView.role,
          desktopControl,
          scopes: sessionView?.scopes ?? [],
          state: sessionView?.state ?? "created",
          expiresAt: new Date(created.expiresAt).toISOString(),
          expiresAtMs: created.expiresAt,
          signalUrl: `/api/transport/p2p/sessions/${created.sessionId}/signal`,
          iceUrl: `/api/transport/p2p/ice?sessionId=${created.sessionId}`,
        },
        ticket: created.ticket,
        expiresAt: new Date(created.expiresAt).toISOString(),
        expiresAtMs: created.expiresAt,
        ...(claims ? { ticketExpiresAt: new Date(claims.exp * 1000).toISOString() } : {}),
        iceServers: ice.iceServers,
        iceTransportPolicy: ice.iceTransportPolicy,
        connectTimeoutMs: p2pConnectTimeoutMs,
        fallback: {
          transport: "relay-v2",
          available: transportV2 && (transportHub.hasV2(hostId) || tunnel.has(hostId)),
        },
      });
      return true;
    }

    const clientSignalRoute = /^\/api\/transport\/p2p\/sessions\/([^/]+)\/signal$/.exec(pathname);
    if (clientSignalRoute) {
      const signaling = requireP2P();
      const user = knownUser ?? requireUser(req);
      const sessionId = decodeURIComponent(clientSignalRoute[1]!);
      const session = signaling.getSession(sessionId);
      if (!session) throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      if (session.userId !== user.id) throw new HttpError(403, "FORBIDDEN", "无权访问该会话");
      if (method === "GET") {
        const afterRaw = url.searchParams.get("after") ?? "0";
        const after = Number(afterRaw);
        if (!Number.isInteger(after) || after < 0) {
          throw new HttpError(422, "INVALID_INPUT", "after 必须是非负整数");
        }
        const participantRaw = url.searchParams.get("participant") ?? "client";
        if (participantRaw !== "client" && participantRaw !== "host") {
          throw new HttpError(422, "INVALID_INPUT", "participant 必须是 client 或 host");
        }
        try {
          const events = signaling.poll(sessionId, participantRaw as P2PParticipant, after);
          sendJson(res, 200, {
            sessionId,
            events,
            state: signaling.getSession(sessionId)?.state ?? session.state,
          });
        } catch (error) {
          if (error instanceof P2PSignalingError) throw signalingHttpError(error);
          throw error;
        }
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        const parsed = parseSignalBody(body);
        let record: ReturnType<P2PSignalingService["accept"]>;
        try {
          record = signaling.accept(sessionId, { from: "client", ...parsed });
        } catch (error) {
          if (error instanceof P2PSignalingError) throw signalingHttpError(error);
          throw error;
        }
        sendJson(res, 200, {
          ok: true,
          sessionId,
          signal: record,
          state: signaling.getSession(sessionId)?.state,
        });
        return true;
      }
    }

    const hostSignalRoute = /^\/api\/host\/p2p\/sessions\/([^/]+)\/signal$/.exec(pathname);
    if (method === "POST" && hostSignalRoute) {
      const signaling = requireP2P();
      const host = verifyHostRequest(req);
      const sessionId = decodeURIComponent(hostSignalRoute[1]!);
      const session = signaling.getSession(sessionId);
      if (!session || session.hostId !== host.id) {
        throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      }
      const body = await readJson(req);
      const parsed = parseSignalBody(body);
      let record: ReturnType<P2PSignalingService["accept"]>;
      try {
        record = signaling.accept(sessionId, { from: "host", ...parsed });
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      sendJson(res, 200, {
        ok: true,
        sessionId,
        signal: record,
        state: signaling.getSession(sessionId)?.state,
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/host/p2p/report") {
      const signaling = requireP2P();
      const host = verifyHostRequest(req);
      const body = await readJson(req);
      const sessionId = requireString(body.sessionId, "sessionId", 128);
      const session = signaling.getSession(sessionId);
      if (!session || session.hostId !== host.id) {
        throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      }
      const result = body.result ?? body.state;
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 128)
          : undefined;
      let view: P2PSessionView;
      try {
        if (result === "connected") {
          view = session.state === "connected" ? session : signaling.markConnected(sessionId);
        } else if (result === "failed") {
          view = session.state === "failed" ? session : signaling.markFailed(sessionId, reason ?? "failed");
        } else if (result === "fallback") {
          view = session.state === "fallback" ? session : signaling.reportFallback(sessionId, reason ?? "fallback");
        } else if (result === "closed" || result === "close") {
          view = session.state === "closed" ? session : signaling.close(sessionId, reason ?? "closed");
        } else {
          throw new HttpError(422, "INVALID_INPUT", "result 必须是 connected / failed / fallback / closed");
        }
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      sendJson(res, 200, { ok: true, sessionId, state: view.state, session: view });
      return true;
    }

    return false;
  };

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        sendNoContent(res);
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const method = req.method ?? "GET";
      const requestId = createRequestId();
      const startedAt = Date.now();
      res.setHeader("X-Request-Id", requestId);
      if (!pathname.startsWith("/gateway-assets/") && !pathname.startsWith("/assets/") && pathname !== "/favicon.ico") {
        res.once("finish", () => {
          accessLog({
            scope: "main",
            requestId,
            method,
            path: pathname,
            status: res.statusCode,
            durationMs: Date.now() - startedAt,
          });
        });
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(method)) assertSameOrigin(req);

      if (await serveGatewayAsset(req, res, pathname, options.publicDir ?? DEFAULT_PUBLIC_DIR)) return;

      // 2025 主服务同样滑动续期登录态（排除会重设/清除 Cookie 的认证接口）
      const skipRenew =
        pathname === "/api/auth/login" ||
        pathname === "/api/admin/login" ||
        pathname === "/api/auth/logout" ||
        pathname === "/api/auth/change-password" ||
        pathname === "/api/bootstrap" ||
        /^\/api\/auth\/users\/[^/]+\/reset-password$/.test(pathname);
      if (!skipRenew) {
        const renewed = await accounts.renewSession(req.headers.cookie).catch(() => null);
        if (renewed && !res.headersSent) res.setHeader("Set-Cookie", renewed);
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          version,
          service: "hl-gateway",
          needsBootstrap: accounts.bootstrapTokenValue !== null,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/ready") {
        const ready = initialized && !closing;
        sendJson(res, ready ? 200 : 503, {
          ok: ready,
          version,
          uptimeMs: Math.max(0, Date.now() - startedAtMs),
          checks: {
            storage: "ok",
            transport: { v2: transportV2 },
            p2p: p2pEnabled,
          },
        });
        return;
      }

      if (pathname.startsWith("/api/transport/p2p/") || pathname.startsWith("/api/host/p2p/")) {
        if (await handleP2PRequest(req, res, url, pathname, method)) return;
      }

      // CA 根证书下载：桌面端首次连接自签 HTTPS Gateway 时自动获取并校验（只返回公钥证书）
      if (method === "GET" && (pathname === "/api/ca.crt" || pathname === "/ca.crt")) {
        try {
          const pem = await readFile(caCert, "utf8");
          if (!pem.includes("BEGIN CERTIFICATE")) throw new Error("invalid pem");
          res.writeHead(200, {
            "Content-Type": "application/x-pem-file",
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(pem);
        } catch {
          plainResponse(res, 404, "CA certificate not configured\n");
        }
        return;
      }

      // Gateway 网页控制台（登录 / 用户管理 / 主机 / 好友 / 私聊）
      if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/admin")) {
        try {
          const html = await readFile(path.join(options.publicDir ?? DEFAULT_PUBLIC_DIR, "index.html"));
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            "Content-Security-Policy": PAGE_CSP,
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
          });
          res.end(html);
        } catch {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Gateway web console not found\n");
        }
        return;
      }

      // ---- 账号认证 ----
      if (method === "POST" && pathname === "/api/bootstrap") {
        const body = await readJson(req);
        const token = requireString(body.token, "token", 128);
        const username = requireString(body.username, "username", 64);
        const password = requireString(body.password, "password", 256);
        await accounts.bootstrapOwner(token, username, password);
        const login = await accounts.login(username, password);
        sendJson(res, 200, { user: login.user, expiresAt: login.expiresAt }, { "Set-Cookie": login.cookie });
        return;
      }

      // 后台管理入口：只允许名为 admin 的管理员账号登录；普通用户仍走 /api/auth/login（Bot 界面/好友）
      if (method === "POST" && pathname === "/api/admin/login") {
        const body = await readJson(req);
        const username = requireString(body.username, "username", 64).trim();
        const password = requireString(body.password, "password", 256);
        if (username.toLowerCase() !== "admin") {
          const key = clientAddress(req);
          loginLimiter.check(key);
          loginLimiter.fail(key);
          throw new HttpError(403, "ADMIN_ONLY", "只有 admin 可以登录管理后台");
        }
        const result = await attemptLogin(req, username, password);
        if (result.user.name.toLowerCase() !== "admin" || (result.user.role !== "owner" && result.user.role !== "admin")) {
          await accounts.logout(result.cookie);
          throw new HttpError(403, "ADMIN_ONLY", "只有 admin 可以登录管理后台");
        }
        sendJson(res, 200, { user: result.user, expiresAt: result.expiresAt }, { "Set-Cookie": result.cookie });
        return;
      }
      if (method === "POST" && pathname === "/api/auth/login") {
        const body = await readJson(req);
        const result = await attemptLogin(
          req,
          requireString(body.username, "username", 64),
          requireString(body.password, "password", 256),
        );
        sendJson(res, 200, { user: result.user, expiresAt: result.expiresAt }, { "Set-Cookie": result.cookie });
        return;
      }
      if (method === "POST" && pathname === "/api/auth/change-password") {
        const user = requireUser(req);
        const body = await readJson(req);
        const oldPassword = requireString(body.oldPassword, "oldPassword", 256);
        const newPassword = requireString(body.newPassword, "newPassword", 256);
        if (newPassword.length < 6) throw new HttpError(422, "WEAK_PASSWORD", "密码至少 6 位");
        const ok = await accounts.users.changePassword(user.id, oldPassword, newPassword);
        if (!ok) throw new HttpError(401, "INVALID_CREDENTIALS", "原密码错误");
        await accounts.sessions.revokeAllForUser(user.id);
        await recordAudit(req, {
          action: "auth.change_password",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "user",
          targetId: user.id,
        });
        sendJson(res, 200, { ok: true }, { "Set-Cookie": accounts.logoutCookie() });
        return;
      }
      if (method === "POST" && pathname === "/api/auth/logout") {
        let actor: User | null = null;
        try {
          actor = accounts.requireUser(req.headers.cookie);
        } catch {
          actor = null;
        }
        await accounts.logout(req.headers.cookie);
        if (actor) {
          await recordAudit(req, {
            action: "auth.logout",
            actorUserId: actor.id,
            actorName: actor.name,
            targetType: "user",
            targetId: actor.id,
          });
        }
        sendJson(res, 200, { ok: true }, { "Set-Cookie": accounts.logoutCookie() });
        return;
      }
      if (method === "GET" && pathname === "/api/auth/me") {
        const user = requireUser(req);
        sendJson(res, 200, { user, privacy: social.privacyOf(user.id) });
        return;
      }
      if (method === "GET" && pathname === "/api/me/sessions") {
        const user = requireUser(req);
        const currentId = accounts.currentSessionId(req.headers.cookie);
        const sessions = accounts.sessions.listForUser(user.id).map((session) => ({
          id: session.id,
          expiresAt: session.expiresAt,
          current: session.id === currentId,
        }));
        sendJson(res, 200, { sessions });
        return;
      }
      const mySessionMatch = /^\/api\/me\/sessions\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && mySessionMatch) {
        const user = requireUser(req);
        const sessionId = decodeURIComponent(mySessionMatch[1]!);
        if (sessionId === accounts.currentSessionId(req.headers.cookie)) {
          throw new HttpError(409, "CURRENT_SESSION", "当前设备会话请使用退出登录");
        }
        const owned = accounts.sessions.listForUser(user.id).some((session) => session.id === sessionId);
        if (!owned) throw new HttpError(404, "SESSION_NOT_FOUND", "会话不存在或已过期");
        await accounts.sessions.revoke(sessionId);
        await recordAudit(req, {
          action: "auth.session_revoked",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "session",
          targetId: sessionId,
        });
        // 该用户的长连接无法区分会话，统一断开后由有效设备自动重连；被撤销设备将无法再认证
        events.closeUser(user.id);
        transportHub.closeUserConnections(user.id, 4001, "会话已撤销，请重新登录");
        transportSignaling?.revokeUser(user.id);
        tunnel.closeEntryConnections([], "会话已撤销，请重新登录", user.id);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && pathname === "/api/auth/users") {
        requireAdmin(req);
        sendJson(res, 200, { users: accounts.users.list() });
        return;
      }
      if (method === "POST" && pathname === "/api/auth/users") {
        const actor = requireAdmin(req);
        const body = await readJson(req);
        const username = typeof body.username === "string" ? body.username : requireString(body.name, "username", 64);
        const user = await accounts.createUser(
          username,
          requireString(body.password, "password", 256),
          requireRole(body.role ?? "member"),
        );
        await recordAudit(req, {
          action: "user.create",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "user",
          targetId: user.id,
          detail: { username: user.name, role: user.role },
        });
        sendJson(res, 201, { user });
        return;
      }
      const resetMatch = /^\/api\/auth\/users\/([^/]+)\/reset-password$/.exec(pathname);
      if (method === "POST" && resetMatch) {
        const actor = requireAdmin(req);
        const body = await readJson(req);
        const targetId = decodeURIComponent(resetMatch[1]!);
        await accounts.resetPassword(targetId, requireString(body.password, "password", 256));
        await revokeUserAccess(targetId);
        await recordAudit(req, {
          action: "user.password_reset",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "user",
          targetId,
        });
        sendJson(res, 200, { ok: true });
        return;
      }
      const userMatch = /^\/api\/auth\/users\/([^/]+)$/.exec(pathname);
      if (userMatch) {
        const targetId = decodeURIComponent(userMatch[1]!);
        if (method === "PATCH") {
          const actor = requireAdmin(req);
          const body = await readJson(req);
          if (body.role !== undefined) {
            await accounts.setRole(targetId, requireRole(body.role));
            await recordAudit(req, {
              action: "user.role_change",
              actorUserId: actor.id,
              actorName: actor.name,
              targetType: "user",
              targetId,
              detail: { role: String(body.role) },
            });
          }
          if (body.password !== undefined) {
            await accounts.resetPassword(targetId, requireString(body.password, "password", 256));
            await revokeUserAccess(targetId);
            await recordAudit(req, {
              action: "user.password_reset",
              actorUserId: actor.id,
              actorName: actor.name,
              targetType: "user",
              targetId,
            });
          }
          sendJson(res, 200, { user: accounts.user(targetId) });
          return;
        }
        if (method === "DELETE") {
          const actor = requireAdmin(req);
          const target = accounts.user(targetId);
          if (!target) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
          if (target.role === "owner") throw new HttpError(409, "CANNOT_DELETE", "不能删除 owner 账号");
          events.closeUser(targetId);
          events.clearReplay(targetId);
          const hostCleanup = await hosts.cleanupUser(targetId);
          await Promise.all([
            social.cleanupUser(targetId),
            dm.cleanupUser(targetId),
            push.cleanupUser(targetId),
          ]);
          await accounts.deleteUser(targetId);
          transportHub.closeUserConnections(targetId, 4001, "账号已删除");
          transportSignaling?.revokeUser(targetId);
          tunnel.closeEntryConnections(hostCleanup.touchedHostIds, "账号已删除", targetId);
          for (const hostId of hostCleanup.deletedHostIds) {
            teardownHost(hostId, "host owner deleted");
          }
          for (const hostId of hostCleanup.touchedHostIds) presence?.evaluateHost(hostId);
          // 主电脑被删除的其他用户：home 映射已清理，需要逐个重算在线态并广播离线
          for (const affectedUserId of hostCleanup.affectedUserIds) presence?.evaluate(affectedUserId);
          await recordAudit(req, {
            action: "user.delete",
            actorUserId: actor.id,
            actorName: actor.name,
            targetType: "user",
            targetId,
            detail: { username: target.name },
          });
          sendNoContent(res);
          return;
        }
      }

      // ---- 隐私与用户搜索 ----
      if (method === "GET" && pathname === "/api/me/privacy") {
        const user = requireUser(req);
        sendJson(res, 200, { privacy: social.privacyOf(user.id) });
        return;
      }
      if (method === "GET" && pathname === "/api/push/status") {
        const user = requireUser(req);
        sendJson(res, 200, { ok: true, ...push.status(user.id) });
        return;
      }
      if (method === "PATCH" && pathname === "/api/me/privacy") {
        const user = requireUser(req);
        const body = await readJson(req);
        const privacy = await social.updatePrivacy(user.id, {
          ...(body.searchableByHandle !== undefined
            ? { searchableByHandle: body.searchableByHandle as boolean }
            : {}),
          ...(body.requestPolicy !== undefined
            ? { requestPolicy: body.requestPolicy as never }
            : {}),
          ...(body.showOnline !== undefined ? { showOnline: body.showOnline as boolean } : {}),
        });
        // 隐私切换立即重算对外可见在线态并通知好友（关闭后好友端圆点同步熄灭）
        presence.evaluate(user.id);
        sendJson(res, 200, { privacy });
        return;
      }
      if (method === "GET" && pathname === "/api/users/search") {
        const user = requireUser(req);
        const found = social.searchByHandle(user.id, url.searchParams.get("handle") ?? "");
        if (!found) throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
        sendJson(res, 200, { user: found });
        return;
      }
      if (method === "POST" && pathname === "/api/friend-invites") {
        const user = requireUser(req);
        friendInviteLimiter.consume(user.id);
        const body = await readJson(req);
        const invite = await social.createFriendInvite(user.id, {
          ...(typeof body.expiresInMs === "number" ? { expiresInMs: body.expiresInMs } : {}),
          ...(typeof body.maxUses === "number" ? { maxUses: body.maxUses } : {}),
        });
        sendJson(res, 201, { invite });
        return;
      }
      if (method === "GET" && pathname === "/api/friend-invites") {
        const user = requireUser(req);
        sendJson(res, 200, { invites: social.listFriendInvites(user.id) });
        return;
      }
      const friendInviteAccept = /^\/api\/friend-invites\/([^/]+)\/accept$/.exec(pathname);
      if (method === "POST" && friendInviteAccept) {
        const user = requireUser(req);
        const friend = await social.acceptFriendInvite(user.id, decodeURIComponent(friendInviteAccept[1]!));
        const ownerId = friend.user.id;
        events.publish(ownerId, {
          type: "friend.accepted",
          friend: social.listFriends(ownerId).find((entry) => entry.user.id === user.id) ?? friend,
        });
        sendJson(res, 200, { friend });
        return;
      }
      const friendInviteMatch = /^\/api\/friend-invites\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && friendInviteMatch) {
        const user = requireUser(req);
        const invite = await social.revokeFriendInvite(user.id, decodeURIComponent(friendInviteMatch[1]!));
        sendJson(res, 200, { invite });
        return;
      }

      // ---- 好友相关 ----
      if (method === "GET" && pathname === "/api/friends") {
        const user = requireUser(req);
        sendJson(res, 200, {
          friends: social.listFriends(user.id),
          groups: social.listGroups(user.id),
        });
        return;
      }
      if (method === "GET" && pathname === "/api/friends/requests") {
        const user = requireUser(req);
        sendJson(res, 200, social.listRequests(user.id));
        return;
      }
      if (method === "POST" && pathname === "/api/friends/requests") {
        const user = requireUser(req);
        friendRequestLimiter.consume(user.id);
        const body = await readJson(req);
        const result = await social.sendRequest(user.id, {
          ...(typeof body.userId === "string" ? { userId: body.userId } : {}),
          ...(typeof body.handle === "string" ? { handle: body.handle } : {}),
          ...(typeof body.message === "string" ? { message: body.message } : {}),
        });
        if (result.autoAccepted) {
          // 对方之前已经发过请求：直接成为好友，双方各自收到 accepted 事件
          const targetId = result.autoAccepted.user.id;
          events.publish(targetId, {
            type: "friend.accepted",
            friend:
              social.listFriends(targetId).find((entry) => entry.user.id === user.id) ??
              result.autoAccepted,
          });
          const myContact = social.listFriends(user.id).find((entry) => entry.user.id === targetId);
          if (myContact) events.publish(user.id, { type: "friend.accepted", friend: myContact });
        } else {
          events.publish(result.request.to.id, {
            type: "friend.request",
            request: result.request,
          });
        }
        sendJson(res, 201, result);
        return;
      }
      const requestAction = /^\/api\/friends\/requests\/([^/]+)\/(accept|reject|cancel)$/.exec(pathname);
      if (method === "POST" && requestAction) {
        const user = requireUser(req);
        const requestId = decodeURIComponent(requestAction[1]!);
        const action = requestAction[2]!;
        if (action === "accept") {
          const friend = await social.acceptRequest(user.id, requestId);
          events.publish(friend.user.id, {
            type: "friend.accepted",
            friend: social.listFriends(friend.user.id).find((f) => f.user.id === user.id) ?? friend,
          });
          sendJson(res, 200, { friend });
          return;
        }
        const request =
          action === "reject"
            ? await social.rejectRequest(user.id, requestId)
            : await social.cancelRequest(user.id, requestId);
        sendJson(res, 200, { request });
        return;
      }
      if (method === "GET" && pathname === "/api/friends/blocks") {
        const user = requireUser(req);
        sendJson(res, 200, { blocks: social.listBlocks(user.id) });
        return;
      }
      if (method === "POST" && pathname === "/api/friends/blocks") {
        const user = requireUser(req);
        const body = await readJson(req);
        const targetId = requireString(body.userId, "userId", 128);
        await social.blockUser(user.id, targetId);
        events.publish(targetId, { type: "friend.blocked", userId: user.id });
        sendJson(res, 200, { ok: true });
        return;
      }
      const blockMatch = /^\/api\/friends\/blocks\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && blockMatch) {
        const user = requireUser(req);
        await social.unblockUser(user.id, decodeURIComponent(blockMatch[1]!));
        sendJson(res, 200, { ok: true });
        return;
      }
      const friendMatch = /^\/api\/friends\/([^/]+)$/.exec(pathname);
      if (method === "PATCH" && friendMatch) {
        const user = requireUser(req);
        const friendId = decodeURIComponent(friendMatch[1]!);
        const body = await readJson(req);
        const friend = await social.updateContact(user.id, friendId, {
          ...(body.remark !== undefined ? { remark: body.remark === null ? null : String(body.remark) } : {}),
          ...(body.groupId !== undefined ? { groupId: body.groupId === null ? null : String(body.groupId) } : {}),
          ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
          ...(body.order !== undefined
            ? { order: body.order === null ? null : Number(body.order) }
            : {}),
        });
        sendJson(res, 200, { friend });
        return;
      }
      if (method === "DELETE" && friendMatch) {
        const user = requireUser(req);
        const friendId = decodeURIComponent(friendMatch[1]!);
        await social.removeFriend(user.id, friendId);
        events.publish(friendId, { type: "friend.removed", userId: user.id });
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- 好友分组 ----
      if (method === "GET" && pathname === "/api/friend-groups") {
        const user = requireUser(req);
        sendJson(res, 200, { groups: social.listGroups(user.id) });
        return;
      }
      if (method === "POST" && pathname === "/api/friend-groups") {
        const user = requireUser(req);
        const body = await readJson(req);
        const group = await social.createGroup(user.id, requireString(body.name, "name", 64));
        sendJson(res, 201, { group });
        return;
      }
      if (method === "POST" && pathname === "/api/friend-groups/reorder") {
        const user = requireUser(req);
        const body = await readJson(req);
        if (!Array.isArray(body.groupIds) || !body.groupIds.every((id) => typeof id === "string")) {
          throw new HttpError(422, "INVALID_GROUP_ORDER", "groupIds 必须是字符串数组");
        }
        const groups = await social.reorderGroups(user.id, body.groupIds);
        sendJson(res, 200, { groups });
        return;
      }
      const groupMatch = /^\/api\/friend-groups\/([^/]+)$/.exec(pathname);
      if (groupMatch) {
        const userId = requireUser(req).id;
        const groupId = decodeURIComponent(groupMatch[1]!);
        if (method === "PATCH") {
          const body = await readJson(req);
          const group = await social.renameGroup(userId, groupId, requireString(body.name, "name", 64));
          sendJson(res, 200, { group });
          return;
        }
        if (method === "DELETE") {
          await social.deleteGroup(userId, groupId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // ---- 私聊 ----
      if (method === "POST" && pathname === "/api/dm/conversations") {
        const user = requireUser(req);
        const body = await readJson(req);
        const conversation = await dm.openConversation(user.id, requireString(body.userId, "userId", 128));
        sendJson(res, 200, { conversation });
        return;
      }
      if (method === "GET" && pathname === "/api/dm/conversations") {
        const user = requireUser(req);
        const includeArchived = url.searchParams.get("includeArchived") === "1" || url.searchParams.get("includeArchived") === "true";
        sendJson(res, 200, { conversations: dm.listConversations(user.id, { includeArchived }) });
        return;
      }
      const dmPrefs = /^\/api\/dm\/conversations\/([^/]+)\/prefs$/.exec(pathname);
      if (method === "PATCH" && dmPrefs) {
        const user = requireUser(req);
        const conversationId = decodeURIComponent(dmPrefs[1]!);
        const body = await readJson(req);
        const conversation = await dm.updateConversationPrefs(user.id, conversationId, {
          ...(typeof body.muted === "boolean" ? { muted: body.muted } : {}),
          ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
        });
        sendJson(res, 200, { conversation });
        return;
      }
      const dmConversationMatch = /^\/api\/dm\/conversations\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && dmConversationMatch) {
        const user = requireUser(req);
        const conversationId = decodeURIComponent(dmConversationMatch[1]!);
        await dm.deleteConversationForUser(user.id, conversationId);
        sendJson(res, 200, { ok: true });
        return;
      }
      const dmMessages = /^\/api\/dm\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (dmMessages) {
        const user = requireUser(req);
        const conversationId = decodeURIComponent(dmMessages[1]!);
        if (method === "GET") {
          const limit = Number(url.searchParams.get("limit") ?? 50);
          const beforeRaw = url.searchParams.get("before");
          const before = beforeRaw && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined;
          const result = dm.listMessages(user.id, conversationId, {
            limit: Number.isFinite(limit) ? limit : 50,
            ...(before !== undefined ? { before } : {}),
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === "POST") {
          dmSendLimiter.consume(user.id);
          const body = await readJson(req);
          const result = await dm.sendMessage(user.id, conversationId, {
            content: requireString(body.content, "content", 4000),
            ...(typeof body.clientMessageId === "string" ? { clientMessageId: body.clientMessageId } : {}),
          });
          const conversation = dm.getConversation(user.id, conversationId);
          const recipientId = conversation.participants.find((p) => p.id !== user.id)?.id;
          if (recipientId) {
            events.publish(recipientId, {
              type: "dm.message",
              conversationId,
              message: result.message,
            });
            if (events.subscriberCount(recipientId) === 0 && !dm.isMuted(recipientId, conversationId)) {
              void push.notifyUsers([recipientId], {
                title: "hl · 新消息",
                body: `${user.name}: ${String(result.message.content).slice(0, 120)}`,
                url: `/?dm=${encodeURIComponent(user.id)}`,
                tag: `dm-${conversationId}`,
              }).catch(() => undefined);
            }
            // 主 Bot 监听通道：只投递到接收方的主电脑，且仅当该会话已授予非 off 权限
            const policy = dm.getBotPolicy(recipientId, conversationId);
            const homeHostId = hosts.homeHostId(recipientId);
            if (policy.mode !== "off" && homeHostId) {
              hostEvents.publish(homeHostId, {
                type: "dm.message",
                conversationId,
                ownerUserId: recipientId,
                peerUserId: user.id,
                botMode: policy.mode,
                message: result.message,
                conversation: dm.getConversation(recipientId, conversationId),
                recentMessages: dm.listMessages(recipientId, conversationId, { limit: 20 }).messages,
              });
            }
          }
          events.publish(user.id, {
            type: "dm.message",
            conversationId,
            message: result.message,
          });
          sendJson(res, 201, result);
          return;
        }
      }
      const dmRead = /^\/api\/dm\/conversations\/([^/]+)\/read$/.exec(pathname);
      if (method === "POST" && dmRead) {
        const user = requireUser(req);
        const conversationId = decodeURIComponent(dmRead[1]!);
        const body = await readJson(req);
        const conversation = await dm.markRead(user.id, conversationId, {
          ...(typeof body.messageId === "string" ? { messageId: body.messageId } : {}),
        });
        const otherId = conversation.participants.find((p) => p.id !== user.id)?.id;
        if (otherId) {
          events.publish(otherId, {
            type: "dm.read",
            conversationId,
            userId: user.id,
            readAt: Date.now(),
          });
        }
        sendJson(res, 200, { conversation });
        return;
      }

      // ---- 主机与成员 ----
      if (method === "GET" && pathname === "/api/admin/hosts") {
        requireAdmin(req);
        sendJson(res, 200, { hosts: hosts.adminList().map(liveHost) });
        return;
      }
      const adminHostEnter = /^\/api\/admin\/hosts\/([^/]+)\/enter$/.exec(pathname);
      if (method === "GET" && adminHostEnter) {
        const actor = requireAdmin(req);
        if (!isGlobalAdminUser(actor)) {
          throw new HttpError(403, "ADMIN_ONLY", "只有全局 admin 管理员可以进入其他电脑");
        }
        const hostId = decodeURIComponent(adminHostEnter[1]!);
        const host = hosts.adminList().map(liveHost).find((item) => item.id === hostId);
        if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
        if (!hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "电脑当前离线，无法进入");
        if (!entryPublicBase) throw new HttpError(503, "ENTRY_NOT_CONFIGURED", "用户入口地址未配置，无法进入电脑");
        await recordAudit(req, {
          action: "host.admin_enter",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "host",
          targetId: hostId,
          detail: { name: host.name, ownerUserId: host.ownerUserId },
        });
        res.writeHead(302, {
          Location: entryPublicBase + "/",
          "Set-Cookie": entryHostCookie(req, hostId),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        });
        res.end();
        return;
      }
      if (method === "GET" && pathname === "/api/admin/traffic") {
        requireAdmin(req);
        sendJson(res, 200, { traffic: tunnel.trafficSnapshot() });
        return;
      }
      if (method === "GET" && pathname === "/api/admin/backups") {
        requireAdmin(req);
        sendJson(res, 200, { backups: await backups.list() });
        return;
      }
      if (method === "POST" && pathname === "/api/admin/backup") {
        const actor = requireAdmin(req);
        const backup = await backups.backup("manual");
        await recordAudit(req, {
          action: "admin.backup_create",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "backup",
          targetId: backup.id,
          detail: { reason: backup.reason },
        });
        sendJson(res, 201, { backup });
        return;
      }
      if (method === "GET" && pathname === "/api/admin/audit") {
        requireAdmin(req);
        const limitRaw = Number(url.searchParams.get("limit") ?? 100);
        sendJson(res, 200, {
          entries: audit.list({
            limit: Number.isFinite(limitRaw) ? limitRaw : 100,
            ...(url.searchParams.get("action") ? { action: url.searchParams.get("action")! } : {}),
            ...(url.searchParams.get("actorUserId") ? { actorUserId: url.searchParams.get("actorUserId")! } : {}),
            ...(url.searchParams.get("targetId") ? { targetId: url.searchParams.get("targetId")! } : {}),
          }),
        });
        return;
      }
      if (method === "GET" && pathname === "/api/admin/metrics") {
        requireAdmin(req);
        const allHosts = hosts.adminList().map(liveHost);
        const memory = process.memoryUsage();
        sendJson(res, 200, {
          ok: true,
          service: "hl-gateway",
          version,
          uptimeSeconds: Math.floor(process.uptime()),
          node: process.version,
          memory: {
            rssBytes: memory.rss,
            heapUsedBytes: memory.heapUsed,
            heapTotalBytes: memory.heapTotal,
            externalBytes: memory.external,
          },
          hosts: {
            total: allHosts.length,
            online: allHosts.filter((host) => host.status === "online").length,
          },
          connections: {
            userSse: events.subscriberCount(),
            userSseByUser: events.subscriberCounts(),
            hostSse: hostEvents.connectionCount(),
          },
          tunnel: tunnel.stats(),
          transport: {
            v2: transportV2,
            p2p: {
              enabled: p2pEnabled,
              signaling: transportSignaling ? transportSignaling.snapshot() : null,
            },
            relay: transportHub.stats(),
          },
          auditEntries: audit.count(),
          backups: (await backups.list()).length,
          timestamp: Date.now(),
        });
        return;
      }
      if (method === "GET" && pathname === "/api/hosts") {
        const user = requireUser(req);
        sendJson(res, 200, { hosts: hosts.listHosts(user.id).map(liveHost), homeHostId: hosts.homeHostId(user.id) });
        return;
      }
      if (method === "POST" && pathname === "/api/hosts") {
        const user = requireUser(req);
        hostRegisterLimiter.consume(user.id);
        if (hosts.ownedHostCount(user.id) >= maxHostsPerUser) {
          throw new HttpError(409, "HOST_LIMIT_REACHED", `每个账号最多可注册 ${maxHostsPerUser} 台电脑`);
        }
        const body = await readJson(req);
        const result = await hosts.registerHost(user.id, {
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          name: requireString(body.name, "name", 80),
          ...(typeof body.platform === "string" ? { platform: body.platform } : {}),
          ...(typeof body.version === "string" ? { version: body.version } : {}),
          ...(typeof body.endpoint === "string" ? { endpoint: body.endpoint } : {}),
          ...(body.makeHome === true ? { makeHome: true } : {}),
        });
        await recordAudit(req, {
          action: "host.register",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: result.host.id,
          detail: { name: result.host.name, platform: result.host.platform },
        });
        sendJson(res, 201, result);
        return;
      }
      if (method === "POST" && pathname === "/api/host/heartbeat") {
        const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
        const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}));
        await hosts.heartbeat(hostId, secret, body.bots, body.endpoint);
        const host = hosts.hostSelf(hostId);
        sendJson(res, 200, { ok: true, host: host ? liveHost(host) : host });
        return;
      }
      if (method === "POST" && pathname === "/api/host/notify") {
        const host = verifyHostRequest(req);
        hostNotifyLimiter.consume(host.id);
        const body = await readJson(req);
        const title = requireString(body.title, "title", 120);
        const text = requireString(body.body, "body", 400);
        const members = new Set(hosts.memberUserIds(host.id));
        const requested = Array.isArray(body.userIds)
          ? body.userIds.filter((item): item is string => typeof item === "string" && item.length > 0)
          : typeof body.ownerUserId === "string" && body.ownerUserId
            ? [body.ownerUserId]
            : [];
        const userIds = [...new Set(requested)].slice(0, 20);
        if (userIds.some((userId) => !members.has(userId))) {
          throw new HttpError(403, "FORBIDDEN", "只能通知该电脑的成员");
        }
        const result = await push.notifyUsers(userIds, {
          title,
          body: text,
          ...(typeof body.url === "string" && body.url.startsWith("/") ? { url: body.url.slice(0, 500) } : {}),
          ...(typeof body.tag === "string" && body.tag ? { tag: body.tag.slice(0, 120) } : {}),
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === "GET" && pathname === "/api/host/self") {
        const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
        const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
        hosts.verifyHostSecret(hostId, secret);
        const host = hosts.hostSelf(hostId);
        if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
        sendJson(res, 200, { host: liveHost(host) });
        return;
      }
      if (method === "GET" && pathname === "/api/me/bots") {
        const user = requireUser(req);
        sendJson(res, 200, { hosts: hosts.botsForUser(user.id).map(liveHost) });
        return;
      }
      const hostInviteRevoke = /^\/api\/host-invites\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && hostInviteRevoke) {
        const user = requireUser(req);
        const inviteId = decodeURIComponent(hostInviteRevoke[1]!);
        const invite = await hosts.revokeInvite(user.id, inviteId);
        await recordAudit(req, {
          action: "host.invite_revoke",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host_invite",
          targetId: inviteId,
          detail: { hostId: invite.hostId },
        });
        sendJson(res, 200, { invite });
        return;
      }
      const hostInviteAccept = /^\/api\/host-invites\/([^/]+)\/accept$/.exec(pathname);
      if (method === "POST" && hostInviteAccept) {
        const user = requireUser(req);
        const inviteId = decodeURIComponent(hostInviteAccept[1]!);
        const host = await hosts.acceptInvite(user.id, inviteId);
        await recordAudit(req, {
          action: "host.invite_accept",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: host.id,
          detail: { role: host.role },
        });
        sendJson(res, 200, { host });
        return;
      }
      const hostHome = /^\/api\/hosts\/([^/]+)\/home$/.exec(pathname);
      if (method === "POST" && hostHome) {
        const user = requireUser(req);
        const hostId = decodeURIComponent(hostHome[1]!);
        const host = await hosts.setHomeHost(user.id, hostId);
        presence.evaluate(user.id);
        await recordAudit(req, {
          action: "host.set_home",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
        });
        sendJson(res, 200, { host: liveHost(host), homeHostId: hostId });
        return;
      }
      const hostRotate = /^\/api\/hosts\/([^/]+)\/rotate-secret$/.exec(pathname);
      if (method === "POST" && hostRotate) {
        const user = requireUser(req);
        const hostId = decodeURIComponent(hostRotate[1]!);
        const result = await hosts.rotateHostSecret(user.id, hostId);
        teardownHost(hostId, "host secret rotated");
        await recordAudit(req, {
          action: "host.rotate_secret",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
        });
        sendJson(res, 200, { host: liveHost(result.host), hostSecret: result.hostSecret });
        return;
      }
      const hostMatch = /^\/api\/hosts\/([^/]+)$/.exec(pathname);
      if (hostMatch) {
        const hostId = decodeURIComponent(hostMatch[1]!);
        if (method === "GET") {
          const user = requireUser(req);
          sendJson(res, 200, { host: liveHost(hosts.getHostView(user.id, hostId)) });
          return;
        }
        if (method === "PATCH") {
          const user = requireUser(req);
          const body = await readJson(req);
          const host = await hosts.updateHost(user.id, hostId, {
            ...(typeof body.name === "string" ? { name: body.name } : {}),
            ...(typeof body.endpoint === "string" ? { endpoint: body.endpoint } : {}),
            ...(typeof body.version === "string" ? { version: body.version } : {}),
            ...(body.status === "online" || body.status === "offline" ? { status: body.status } : {}),
          });
          await recordAudit(req, {
            action: "host.update",
            actorUserId: user.id,
            actorName: user.name,
            targetType: "host",
            targetId: hostId,
          });
          sendJson(res, 200, { host: liveHost(host) });
          return;
        }
        if (method === "DELETE") {
          const user = requireUser(req);
          const removedId = await hosts.removeHost(user.id, hostId);
          teardownHost(removedId, "host removed");
          await recordAudit(req, {
            action: "host.remove",
            actorUserId: user.id,
            actorName: user.name,
            targetType: "host",
            targetId: hostId,
          });
          sendJson(res, 200, { ok: true });
          return;
        }
      }
      const hostInvites = /^\/api\/hosts\/([^/]+)\/invites$/.exec(pathname);
      if (hostInvites && (method === "GET" || method === "POST")) {
        const user = requireUser(req);
        const hostId = decodeURIComponent(hostInvites[1]!);
        if (method === "GET") {
          sendJson(res, 200, { invites: await hosts.listInvites(user.id, hostId) });
          return;
        }
        const body = await readJson(req);
        const invite = await hosts.invite(user.id, hostId, {
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(typeof body.expiresInMs === "number" ? { expiresInMs: body.expiresInMs } : {}),
        });
        await recordAudit(req, {
          action: "host.invite_create",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host_invite",
          targetId: invite.id,
          detail: { hostId, role: invite.role },
        });
        sendJson(res, 201, { invite });
        return;
      }
      const hostMember = /^\/api\/hosts\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
      if (hostMember) {
        const user = requireUser(req);
        const hostId = decodeURIComponent(hostMember[1]!);
        const targetId = decodeURIComponent(hostMember[2]!);
        if (method === "PATCH") {
          const body = await readJson(req);
          const host = await hosts.updateMemberRole(user.id, hostId, targetId, body.role);
          await recordAudit(req, {
            action: "host.member_role",
            actorUserId: user.id,
            actorName: user.name,
            targetType: "host",
            targetId: hostId,
            detail: { userId: targetId, role: String(body.role) },
          });
          sendJson(res, 200, { host });
          return;
        }
        if (method === "DELETE") {
          await hosts.removeMember(user.id, hostId, targetId);
          await recordAudit(req, {
            action: "host.member_remove",
            actorUserId: user.id,
            actorName: user.name,
            targetType: "host",
            targetId: hostId,
            detail: { userId: targetId },
          });
          sendJson(res, 200, { ok: true });
          return;
        }
      }
      const hostDesktop = /^\/api\/hosts\/([^/]+)\/desktop-control$/.exec(pathname);
      if (method === "POST" && hostDesktop) {
        const user = requireUser(req);
        const hostId = decodeURIComponent(hostDesktop[1]!);
        const body = await readJson(req);
        const targetId = requireString(body.userId, "userId", 128);
        const host = await hosts.setDesktopControlUser(user.id, hostId, targetId);
        await recordAudit(req, {
          action: "host.desktop_control",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
          detail: { userId: targetId },
        });
        sendJson(res, 200, { host });
        return;
      }

      const dmBotPolicy = /^\/api\/dm\/conversations\/([^/]+)\/bot-policy$/.exec(pathname);
      if (method === "PATCH" && dmBotPolicy) {
        const user = requireUser(req);
        const conversationId = decodeURIComponent(dmBotPolicy[1]!);
        const body = await readJson(req);
        const conversation = await dm.updateBotPolicy(user.id, conversationId, {
          ...(typeof body.mode === "string" ? { mode: body.mode as never } : {}),
          ...(typeof body.allowBotReplies === "boolean"
            ? { allowBotReplies: body.allowBotReplies }
            : {}),
          ...(typeof body.botCooldownMs === "number" ? { botCooldownMs: body.botCooldownMs } : {}),
          ...(typeof body.botDailyLimit === "number" ? { botDailyLimit: body.botDailyLimit } : {}),
        });
        sendJson(res, 200, { conversation });
        return;
      }

      // ---- 共享群聊（多人 + 主人邀请自己的 Bot） ----
      if (pathname === "/api/rooms" && method === "GET") {
        const user = requireUser(req);
        sendJson(res, 200, { rooms: rooms.listSummaries(user.id) });
        return;
      }
      if (pathname === "/api/rooms" && method === "POST") {
        const user = requireUser(req);
        const body = await readJson(req);
        const input = body as unknown as import("@hl/contracts").SharedRoomCreateInput;
        const room = rooms.createRoom(user.id, {
          name: String(input.name ?? ""),
          ...(Array.isArray(input.botIds) ? { botIds: input.botIds.map(String) } : {}),
          ...(input.replyMode ? { replyMode: input.replyMode } : {}),
          ...(typeof input.defaultBotId === "string" ? { defaultBotId: input.defaultBotId } : {}),
        });
        const askSet = new Set(Array.isArray(input.askBotForInvitees) ? input.askBotForInvitees.map(String) : []);
        for (const targetUserId of Array.isArray(input.memberUserIds) ? input.memberUserIds.map(String) : []) {
          try {
            rooms.inviteUsers(user.id, room.id, [targetUserId], askSet.has(targetUserId));
          } catch {
            // 非好友/拉黑等单个邀请失败不阻塞建群；调用方可在邀请中心重试
          }
        }
        sendJson(res, 201, { room: rooms.viewRoom(user.id, room.id), invitesSent: true });
        return;
      }
      if (pathname === "/api/rooms/invites" && method === "GET") {
        const user = requireUser(req);
        sendJson(res, 200, rooms.listInvites(user.id));
        return;
      }
      if (pathname === "/api/rooms/my-bots" && method === "GET") {
        const user = requireUser(req);
        const roomId = url.searchParams.get("roomId") || undefined;
        sendJson(res, 200, { bots: rooms.myBots(user.id, roomId) });
        return;
      }
      {
        const inviteAccept = /^\/api\/rooms\/invites\/([^/]+)\/(accept|decline|revoke)$/.exec(pathname);
        if (inviteAccept && method === "POST") {
          const user = requireUser(req);
          const id = decodeURIComponent(inviteAccept[1]!);
          const action = inviteAccept[2];
          if (action === "accept") {
            const result = rooms.acceptInvite(user.id, id);
            if ("room" in result && "botRequest" in result && result.botRequest) {
              sendJson(res, 200, { room: result.room, botRequest: result.botRequest });
            } else {
              sendJson(res, 200, { room: result });
            }
          } else if (action === "decline") {
            rooms.declineInvite(user.id, id);
            sendJson(res, 200, { ok: true });
          } else {
            rooms.revokeInvite(user.id, id);
            sendJson(res, 200, { ok: true });
          }
          return;
        }
      }
      {
        const approvalMatch = /^\/api\/rooms\/approvals\/([^/]+)$/.exec(pathname);
        if (approvalMatch && method === "POST") {
          const user = requireUser(req);
          const body = await readJson(req);
          rooms.resolveApproval(user.id, decodeURIComponent(approvalMatch[1]!), body.approved === true);
          sendJson(res, 200, { ok: true });
          return;
        }
      }
      {
        const roomRoute = /^\/api\/rooms\/([^/]+)(?:\/(.*))?$/.exec(pathname);
        if (roomRoute) {
          const user = requireUser(req);
          const roomId = decodeURIComponent(roomRoute[1]!);
          const rest = roomRoute[2] ?? "";
          if (!rest && method === "GET") {
            sendJson(res, 200, { room: rooms.viewRoom(user.id, roomId) });
            return;
          }
          if (!rest && method === "PATCH") {
            const body = await readJson(req);
            const room = rooms.updateRoom(user.id, roomId, body as unknown as import("@hl/contracts").SharedRoomUpdateInput);
            sendJson(res, 200, { room });
            return;
          }
          if (rest === "dissolve" && method === "POST") {
            rooms.dissolveRoom(user.id, roomId);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (rest === "leave" && method === "POST") {
            rooms.leaveRoom(user.id, roomId);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (rest === "transfer" && method === "POST") {
            const body = await readJson(req);
            const invite = rooms.requestTransfer(user.id, roomId, requireString(body.targetUserId, "targetUserId", 128));
            sendJson(res, 200, { ok: true, invite });
            return;
          }
          if (rest === "timeline" && method === "GET") {
            const beforeRaw = url.searchParams.get("beforeSeq");
            const before = beforeRaw !== null && beforeRaw !== "" ? Number(beforeRaw) : undefined;
            const limitRaw = url.searchParams.get("limit");
            sendJson(res, 200, rooms.timeline(user.id, roomId, before !== undefined && Number.isFinite(before) ? before : undefined, limitRaw ? Number(limitRaw) : 30));
            return;
          }
          if (rest === "posts" && method === "POST") {
            const body = await readJson(req);
            const result = rooms.postMessage(user.id, roomId, { clientPostId: body.clientPostId as string | undefined, text: body.text as string | undefined });
            sendJson(res, result.reused ? 200 : 201, result);
            return;
          }
          if (rest === "read" && method === "POST") {
            const body = await readJson(req);
            sendJson(res, 200, { room: rooms.read(user.id, roomId, Number(body.throughSeq ?? 0)) });
            return;
          }
          if (rest === "import-timeline" && method === "POST") {
            const body = await readJson(req);
            const room = rooms.importTimeline(user.id, roomId, { items: body.items });
            sendJson(res, 200, { room });
            return;
          }
          if (rest === "invite-users" && method === "POST") {
            const body = await readJson(req);
            const targets = Array.isArray(body.userIds) ? body.userIds.map(String) : [];
            const created = rooms.inviteUsers(user.id, roomId, targets, body.askBot === true, typeof body.note === "string" ? body.note : undefined);
            sendJson(res, 200, { invites: created });
            return;
          }
          if (rest === "request-bot" && method === "POST") {
            const body = await readJson(req);
            const invite = rooms.requestBotInvite(user.id, roomId, requireString(body.targetUserId, "targetUserId", 128), typeof body.note === "string" ? body.note : undefined);
            sendJson(res, 200, { invite });
            return;
          }
          if (rest === "my-bots" && method === "POST") {
            const body = await readJson(req);
            const room = rooms.inviteOwnBot(user.id, roomId, requireString(body.botId, "botId", 128), {
              ...(typeof body.nickname === "string" ? { nickname: body.nickname } : {}),
              ...(body.respondTo === "mention_only" || body.respondTo === "room_rules" ? { respondTo: body.respondTo } : {}),
              ...(typeof body.allowBotHandoff === "boolean" ? { allowBotHandoff: body.allowBotHandoff } : {}),
              ...(body.capabilityProfile === "safe" || body.capabilityProfile === "full" ? { capabilityProfile: body.capabilityProfile } : {}),
            });
            sendJson(res, 200, { room });
            return;
          }
          const botMemberRoute = /^bots\/([^/]+)$/.exec(rest);
          if (botMemberRoute) {
            const botMemberId = decodeURIComponent(botMemberRoute[1]!);
            if (method === "PATCH") {
              const body = await readJson(req);
              const room = rooms.updateBotSettings(user.id, roomId, botMemberId, {
                ...(typeof body.nickname === "string" ? { nickname: body.nickname } : {}),
                ...(body.respondTo === "mention_only" || body.respondTo === "room_rules" ? { respondTo: body.respondTo } : {}),
                ...(typeof body.allowBotHandoff === "boolean" ? { allowBotHandoff: body.allowBotHandoff } : {}),
                ...(body.capabilityProfile === "safe" || body.capabilityProfile === "full" ? { capabilityProfile: body.capabilityProfile } : {}),
              });
              sendJson(res, 200, { room });
              return;
            }
            if (method === "DELETE") {
              rooms.removeBot(user.id, roomId, botMemberId);
              sendJson(res, 200, { ok: true });
              return;
            }
          }
          const memberRoute = /^members\/([^/]+)$/.exec(rest);
          if (memberRoute && method === "DELETE") {
            rooms.removeUser(user.id, roomId, decodeURIComponent(memberRoute[1]!));
            sendJson(res, 200, { ok: true });
            return;
          }
          const turnRoute = /^turns\/([^/]+)\/(stop|retry)$/.exec(rest);
          if (turnRoute && method === "POST") {
            const turnId = decodeURIComponent(turnRoute[1]!);
            const room = turnRoute[2] === "stop" ? rooms.stopTurn(user.id, roomId, turnId) : rooms.retryTurn(user.id, roomId, turnId);
            sendJson(res, 200, { room });
            return;
          }
        }
      }

      // ---- 主电脑 Host 出站事件通道（私聊监听 / Bot 回复） ----
      if (method === "GET" && pathname === "/api/host/events") {
        const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
        const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
        const host = hosts.verifyHostSecret(hostId, secret);
        await hosts.heartbeat(host.id, secret);
        hostEvents.subscribe(host.id, res);
        rooms.redispatchPending();
        return;
      }
      {
        const reportMatch = /^\/api\/host\/room-turns\/([^/]+)\/report$/.exec(pathname);
        if (reportMatch && method === "POST") {
          const host = verifyHostRequest(req);
          const body = await readJson(req);
          const report = body.report as import("@hl/contracts").SharedRoomHostTurnReport | undefined;
          if (!report || typeof report !== "object") throw new HttpError(422, "INVALID_INPUT", "缺少回合上报");
          rooms.reportFromHost(host.id, host.ownerUserId, { ...report, turnId: decodeURIComponent(reportMatch[1]!) });
          sendJson(res, 200, { ok: true });
          return;
        }
      }
      if (pathname === "/api/host/room-approvals" && method === "POST") {
        const host = verifyHostRequest(req);
        const body = await readJson(req);
        const approved = await rooms.createApprovalFromHost(host.id, host.ownerUserId, {
          roomId: requireString(body.roomId, "roomId", 128),
          turnId: requireString(body.turnId, "turnId", 128),
          botId: requireString(body.botId, "botId", 128),
          tool: requireString(body.tool, "tool", 128),
          risk: requireString(body.risk, "risk", 64),
          input: typeof body.input === "string" ? body.input : JSON.stringify(body.input ?? {}),
        });
        sendJson(res, 200, { approved });
        return;
      }
      if (method === "POST" && pathname === "/api/host/dm/messages") {
        const host = verifyHostRequest(req);
        const body = await readJson(req);
        const ownerUserId = requireString(body.ownerUserId, "ownerUserId", 128);
        requireHomeHostOwner(host.id, ownerUserId);
        const result = await deliverBotMessage(ownerUserId, {
          botId: requireString(body.botId, "botId", 128),
          conversationId: requireString(body.conversationId, "conversationId", 128),
          content: requireString(body.content, "content", 4000),
          ...(typeof body.clientMessageId === "string" ? { clientMessageId: body.clientMessageId } : {}),
        });
        sendJson(res, 201, result);
        return;
      }

      // ---- 主 Bot 社交能力（主电脑 Host 凭证调用：好友在线状态 / 以主 Bot 身份发私聊） ----
      if (method === "GET" && pathname === "/api/host/social/overview") {
        const host = verifyHostRequest(req);
        const rawOwner = url.searchParams.get("ownerUserId")?.trim();
        const ownerUserId = rawOwner || host.ownerUserId;
        if (ownerUserId.length > 128) throw new HttpError(422, "INVALID_INPUT", "ownerUserId 过长");
        const owner = requireHomeHostOwner(host.id, ownerUserId);
        const groups = social.listGroups(owner.id);
        const groupNames = new Map(groups.map((group) => [group.id, group.name]));
        const friends = social.listFriends(owner.id).map((friend) => {
          const conversation = dm.findConversationBetween(owner.id, friend.user.id);
          const policy = conversation?.botPolicy;
          const groupName = friend.groupId ? groupNames.get(friend.groupId) : undefined;
          return {
            ...friend,
            ...(groupName ? { groupName } : {}),
            ...(conversation ? { conversationId: conversation.id } : {}),
            ...(policy ? { botMode: policy.mode, peerAllowsBotReplies: policy.peerAllowsBotReplies } : {}),
            canBotMessage: Boolean(policy && policy.mode === "reply" && policy.peerAllowsBotReplies),
          };
        });
        sendJson(res, 200, { self: owner, friends, groups });
        return;
      }
      if (method === "POST" && pathname === "/api/host/social/dm") {
        const host = verifyHostRequest(req);
        const body = await readJson(req);
        const ownerUserId =
          typeof body.ownerUserId === "string" && body.ownerUserId.trim()
            ? requireString(body.ownerUserId, "ownerUserId", 128)
            : host.ownerUserId;
        const owner = requireHomeHostOwner(host.id, ownerUserId);
        const friendUserId = requireString(body.friendUserId, "friendUserId", 128);
        const friend = social.listFriends(owner.id).find((entry) => entry.user.id === friendUserId);
        if (!friend) throw new HttpError(403, "NOT_FRIENDS", "对方不是你的好友，无法发送私聊");
        const conversation = dm.findConversationBetween(owner.id, friendUserId);
        if (!conversation) {
          throw new HttpError(
            403,
            "BOT_REPLY_NOT_AUTHORIZED",
            "该会话尚未授权主 Bot 发送消息，请先在私聊界面把该好友的主 Bot 权限设为自动回复",
          );
        }
        const result = await deliverBotMessage(owner.id, {
          botId: requireString(body.botId, "botId", 128),
          conversationId: conversation.id,
          content: requireString(body.content, "content", 4000),
          ...(typeof body.clientMessageId === "string" ? { clientMessageId: body.clientMessageId } : {}),
        });
        sendJson(res, 201, { ...result, friend });
        return;
      }
      if (method === "POST" && pathname === "/api/host/dm/drafts") {
        const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
        const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
        const host = hosts.verifyHostSecret(hostId, secret);
        const body = await readJson(req);
        const ownerUserId = requireString(body.ownerUserId, "ownerUserId", 128);
        if (!hosts.isHomeHost(ownerUserId, host.id)) {
          throw new HttpError(403, "NOT_HOME_HOST", "只有用户的主电脑可以生成主 Bot 私聊草稿");
        }
        const conversationId = requireString(body.conversationId, "conversationId", 128);
        const policy = dm.getBotPolicy(ownerUserId, conversationId);
        if (policy.mode !== "draft") {
          throw new HttpError(403, "BOT_DRAFT_NOT_AUTHORIZED", "当前会话未开启主 Bot 草稿模式");
        }
        const content = requireString(body.content, "content", 4000);
        const botId = requireString(body.botId, "botId", 128);
        events.publish(ownerUserId, {
          type: "dm.bot_draft",
          conversationId,
          ownerUserId,
          message: {
            id: "draft-" + Math.random().toString(36).slice(2) + Date.now().toString(36),
            conversationId,
            senderType: "bot",
            senderBotId: botId,
            onBehalfOfUserId: ownerUserId,
            content,
            createdAt: Date.now(),
          },
        });
        const draftConversation = dm.getConversation(ownerUserId, conversationId);
        const draftPeer = draftConversation.participants.find((participant) => participant.id !== ownerUserId);
        if (events.subscriberCount(ownerUserId) === 0 && !dm.isMuted(ownerUserId, conversationId)) {
          void push.notifyUsers([ownerUserId], {
            title: "hl · 主 Bot 草稿",
            body: content.slice(0, 120),
            url: draftPeer ? `/?dm=${encodeURIComponent(draftPeer.id)}` : "/",
            tag: `draft-${conversationId}`,
          }).catch(() => undefined);
        }
        sendJson(res, 201, { ok: true });
        return;
      }

      // ---- 用户事件 SSE ----
      if (method === "GET" && pathname === "/api/events") {
        const user = requireUser(req);
        const header = req.headers["last-event-id"];
        const lastEventId =
          (Array.isArray(header) ? header[0] : header) ??
          url.searchParams.get("lastEventId") ??
          undefined;
        events.subscribe(user.id, res, lastEventId);
        return;
      }

      throw new HttpError(404, "NOT_FOUND", "接口不存在");
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      options.logger?.({ event: "gateway.request.error", error: String(error) });
      sendJson(res, 500, { error: { code: "INTERNAL", message: "Gateway 内部错误" } });
    }
  });

  const isV2Upgrade = (req: IncomingMessage, url: URL): boolean => {
    const transport = url.searchParams.get("transport");
    if (transport === "v2" || transport === "2") return true;
    const raw = req.headers["sec-websocket-protocol"];
    const protocols = Array.isArray(raw) ? raw.join(",") : raw ?? "";
    return protocols
      .split(",")
      .map((item) => item.trim())
      .includes("hl-transport-v2");
  };
  let legacyTunnelUpgrade: ((req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void) | undefined;
  const tunnelAttachTarget = {
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "upgrade") {
        legacyTunnelUpgrade = listener as unknown as (
          req: IncomingMessage,
          socket: import("node:stream").Duplex,
          head: Buffer,
        ) => void;
      }
      return tunnelAttachTarget;
    },
  };
  tunnel.attach(tunnelAttachTarget as unknown as Server);

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (pathname === "/api/host/tunnel" && isV2Upgrade(req, url)) {
      if (!transportV2) {
        rejectUpgrade(socket, 503, "Transport V2 Disabled");
        return;
      }
      const rawHostId = req.headers["x-host-id"];
      const rawSecret = req.headers["x-host-secret"];
      const hostId = (Array.isArray(rawHostId) ? rawHostId[0] : rawHostId ?? "").trim();
      const secret = (Array.isArray(rawSecret) ? rawSecret[0] : rawSecret ?? "").trim();
      if (!hostId || !secret) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      try {
        hosts.verifyHostSecret(hostId, secret);
      } catch (error) {
        rejectUpgrade(socket, error instanceof HttpError ? error.status : 401, "Unauthorized");
        return;
      }
      transportHub.handleHostUpgrade(req, socket, head, hostId);
      return;
    }
    if (pathname === "/api/transport/relay" && isV2Upgrade(req, url)) {
      if (!transportV2) {
        rejectUpgrade(socket, 503, "Transport V2 Disabled");
        return;
      }
      let user: User;
      try {
        user = accounts.requireUser(req.headers.cookie);
      } catch {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      if (tunnel.trafficExceeded(user.id)) {
        rejectUpgrade(socket, 429, "Traffic Limit Reached");
        return;
      }
      const routing = entryRoutingFor(user.id, req.headers.cookie, isGlobalAdminUser(user));
      if (!routing.selectedHostId || !hostOnline(routing.selectedHostId)) {
        rejectUpgrade(socket, 503, "Host Offline");
        return;
      }
      const hostId = routing.selectedHostId;
      if (!transportHub.hasV2(hostId)) {
        rejectUpgrade(socket, 503, "Host Offline");
        return;
      }
      transportHub.handleClientUpgrade(hostId, req, socket, head, {
        userId: user.id,
        trafficExceeded: () => tunnel.trafficExceeded(user.id),
      });
      return;
    }
    if (legacyTunnelUpgrade) {
      legacyTunnelUpgrade(req, socket, head);
      return;
    }
    rejectUpgrade(socket, 404, "Not Found");
  });

  // ---- 用户入口（2026）：Gateway 账号登录 → 检查用户可用电脑在线 → 经出站隧道反代到所选 Host ----
  const entryCookie = (header: string | undefined, name: string): string => {
    if (!header) return "";
    const prefix = name + "=";
    const part = header.split(";").map((item) => item.trim()).find((item) => item.startsWith(prefix));
    return part ? part.slice(prefix.length) : "";
  };
  const entryReject = (socket: import("node:stream").Duplex, status: number, reason: string): void => {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // ignore
    }
    socket.destroy();
  };
  const entryRoutingFor = (
    userId: string,
    cookieHeader: string | undefined,
    globalAdmin = false,
  ): {
    hosts: Array<{ id: string; name: string; role: string; isHome: boolean; online: boolean }>;
    homeHostId: string | null;
    selectedHostId: string | null;
    onlineHosts: number;
  } => {
    const homeId = hosts.homeHostId(userId);
    const views = globalAdmin
      ? hosts.adminList().map((host) => {
          const member = host.members.find((item) => item.userId === userId);
          return {
            id: host.id,
            name: host.name,
            role: member?.role ?? "admin",
            isHome: homeId === host.id,
          };
        })
      : hosts.listHosts(userId).map((view) => ({
          id: view.id,
          name: view.name,
          role: view.role,
          isHome: view.isHome,
        }));
    const onlineIds = new Set(views.filter((view) => hostOnline(view.id)).map((view) => view.id));
    const cookieHost = entryCookie(cookieHeader, "hl_entry_host");
    const cookieIsMember = Boolean(cookieHost && views.some((view) => view.id === cookieHost));
    let selected = "";
    if (cookieIsMember) {
      // 用户/桌面端已经明确选中某台电脑：它离线时绝不能静默回退到主电脑或另一台在线电脑，
      // 否则后续 API、SSE 与创建 Bot 会落到错误的电脑上。
      if (onlineIds.has(cookieHost)) selected = cookieHost;
    } else if (homeId && onlineIds.has(homeId)) {
      selected = homeId;
    } else if (onlineIds.size === 1) {
      selected = [...onlineIds][0]!;
    }
    return {
      hosts: views.map((view) => ({
        id: view.id,
        name: view.name,
        role: view.role,
        isHome: view.id === homeId,
        online: onlineIds.has(view.id),
      })),
      homeHostId: homeId ?? null,
      selectedHostId: selected || null,
      onlineHosts: onlineIds.size,
    };
  };
  const portalState = (user: User, cookieHeader: string | undefined) => {
    const routing = entryRoutingFor(user.id, cookieHeader, isGlobalAdminUser(user));
    const selected = routing.selectedHostId
      ? routing.hosts.find((host) => host.id === routing.selectedHostId)
      : undefined;
    return {
      user,
      hosts: routing.hosts,
      homeHostId: routing.homeHostId,
      selectedHostId: routing.selectedHostId,
      host: selected ? { id: selected.id, name: selected.name, online: true } : null,
      online: Boolean(routing.selectedHostId),
      trafficLimited: tunnel.trafficExceeded(user.id),
    };
  };
  // 入口层滑动续期：手机 PWA 常用时自动顺延 30 天，returning 用户无需定期重新登录。
  const renewEntrySession = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const renewed = await accounts.renewSession(req.headers.cookie);
      if (renewed) res.setHeader("Set-Cookie", renewed);
    } catch {
      // 续期失败不影响当前请求
    }
  };

  let entryServer: ReturnType<typeof createServer> | undefined;
  if (entryPort !== undefined) {
    entryServer = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const rawPathname = url.pathname;
        const pathname = rawPathname.replace(/\/+$/, "") || "/";
        const method = req.method ?? "GET";
        const requestId = createRequestId();
        const startedAt = Date.now();
        res.setHeader("X-Request-Id", requestId);
        if (!pathname.startsWith("/gateway-assets/") && !pathname.startsWith("/assets/") && pathname !== "/favicon.ico") {
          res.once("finish", () => {
            accessLog({
              scope: "entry",
              requestId,
              method,
              path: pathname,
              status: res.statusCode,
              durationMs: Date.now() - startedAt,
            });
          });
        }
        if (!["GET", "HEAD", "OPTIONS"].includes(method)) assertSameOrigin(req);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        if (await serveGatewayAsset(req, res, pathname, options.publicDir ?? DEFAULT_PUBLIC_DIR)) return;
        // 用户入口（2026）同样提供根证书下载：iOS 导入描述文件、桌面端首次信任时使用。
        if ((method === "GET" || method === "HEAD") && (pathname === "/ca.crt" || pathname === "/api/ca.crt")) {
          try {
            const pem = await readFile(caCert, "utf8");
            if (!pem.includes("BEGIN CERTIFICATE")) throw new Error("invalid pem");
            res.writeHead(200, {
              "Content-Type": "application/x-pem-file",
              "Cache-Control": "public, max-age=3600",
              "X-Content-Type-Options": "nosniff",
            });
            res.end(method === "HEAD" ? undefined : pem);
          } catch {
            plainResponse(res, 404, "CA certificate not configured\n");
          }
          return;
        }
        const serveEntry = (): void => {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            "Content-Security-Policy": PAGE_CSP,
            "X-Frame-Options": "DENY",
          });
          res.end(entryHtml);
        };

        if (method === "GET" && pathname === "/portal-api/state") {
          let user: User;
          try {
            user = accounts.requireUser(req.headers.cookie);
          } catch {
            sendJson(res, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
            return;
          }
          await renewEntrySession(req, res);
          sendJson(res, 200, portalState(user, req.headers.cookie));
          return;
        }
        if (method === "POST" && pathname === "/portal-api/login") {
          const body = await readJson(req);
          const result = await attemptLogin(
            req,
            requireString(body.username, "username", 64),
            requireString(body.password, "password", 256),
          );
          sendJson(res, 200, portalState(result.user, undefined), {
            "Set-Cookie": [result.cookie, clearEntryHostCookie(req)],
          });
          return;
        }
        if (method === "POST" && pathname === "/portal-api/select-host") {
          const user = accounts.requireUser(req.headers.cookie);
          await renewEntrySession(req, res);
          const body = await readJson(req);
          const hostId = requireString(body.hostId, "hostId", 128).trim();
          const view = hosts.listHosts(user.id).find((entry) => entry.id === hostId);
          if (!view) throw new HttpError(403, "FORBIDDEN", "无权访问该电脑");
          if (!hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "该电脑不在线，需要电脑登录才能连接");
          sendJson(res, 200, portalState(user, `hl_entry_host=${encodeURIComponent(hostId)}`), {
            "Set-Cookie": entryHostCookie(req, hostId),
          });
          return;
        }
        if (method === "POST" && pathname === "/portal-api/logout") {
          await accounts.logout(req.headers.cookie);
          sendJson(res, 200, { ok: true }, {
            "Set-Cookie": [accounts.logoutCookie(), clearEntryHostCookie(req)],
          });
          return;
        }
        if (pathname.startsWith("/portal-api/")) {
          throw new HttpError(404, "NOT_FOUND", "接口不存在");
        }
        if (pathname.startsWith("/api/push/")) {
          let pushUser: User;
          try {
            pushUser = accounts.requireUser(req.headers.cookie);
          } catch {
            sendJson(res, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
            return;
          }
          await renewEntrySession(req, res);
          if (method === "GET" && pathname === "/api/push/status") {
            sendJson(res, 200, { ok: true, ...push.status(pushUser.id) });
            return;
          }
          if (method === "POST" && pathname === "/api/push/subscribe") {
            const body = await readJson(req);
            if (!body.subscription || typeof body.subscription !== "object") {
              throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "subscription object is required");
            }
            try {
              const status = await push.subscribe(
                pushUser.id,
                body.subscription,
                typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
              );
              sendJson(res, 200, { ok: true, ...status });
            } catch (error) {
              if (error instanceof Error && error.message === "INVALID_PUSH_SUBSCRIPTION") {
                throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "invalid push subscription");
              }
              throw error;
            }
            return;
          }
          if (method === "POST" && pathname === "/api/push/unsubscribe") {
            const body = await readJson(req);
            const endpoint = requireString(body.endpoint, "endpoint", 4096).trim();
            sendJson(res, 200, { ok: true, ...(await push.unsubscribe(pushUser.id, endpoint)) });
            return;
          }
          if (method === "POST" && pathname === "/api/push/test") {
            const result = await push.test(pushUser.id);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          throw new HttpError(404, "NOT_FOUND", "接口不存在");
        }

        let user: User | null = null;
        try {
          user = accounts.requireUser(req.headers.cookie);
        } catch {
          user = null;
        }
        const accept = String(req.headers.accept ?? "");
        const isPageRequest =
          method === "GET" &&
          (pathname === "/" ||
            pathname === "/index.html" ||
            pathname === "/portal" ||
            (accept.includes("text/html") && !pathname.startsWith("/api/") && !pathname.startsWith("/assets/") && pathname !== "/favicon.ico"));
        if (!user) {
          if (isPageRequest) {
            serveEntry();
            return;
          }
          sendJson(res, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        if (pathname !== "/api/auth/logout") await renewEntrySession(req, res);
        if (pathname.startsWith("/api/transport/p2p/")) {
          if (await handleP2PRequest(req, res, url, pathname, method, user)) return;
        }
        // /portal 永远展示入口页（切换电脑 / 切换账号 / 查看在线电脑）
        if (pathname === "/portal") {
          serveEntry();
          return;
        }
        if (tunnel.trafficExceeded(user.id)) {
          if (isPageRequest) {
            serveEntry();
            return;
          }
          sendJson(res, 429, {
            error: { code: "TRAFFIC_LIMIT_REACHED", message: "今日 Gateway 流量已达上限，请明天再试或直接连接电脑" },
          });
          return;
        }
        const routing = entryRoutingFor(user.id, req.headers.cookie, isGlobalAdminUser(user));
        if (!routing.selectedHostId) {
          if (isPageRequest) {
            serveEntry();
            return;
          }
          if (routing.onlineHosts > 0) {
            sendJson(res, 409, { error: { code: "NEED_HOST_SELECTION", message: "请先选择要连接的电脑" } });
            return;
          }
          sendJson(res, 503, { error: { code: "NEED_COMPUTER_LOGIN", message: "需要电脑登录才能连接" } });
          return;
        }
        await tunnel.forward(routing.selectedHostId, req, res, user.id);
      } catch (error) {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof HttpError) {
          sendJson(res, error.status, { error: { code: error.code, message: error.message } });
          return;
        }
        options.logger?.({ event: "gateway.entry.error", error: String(error) });
        sendJson(res, 500, { error: { code: "INTERNAL", message: "Gateway 内部错误" } });
      }
    });
    entryServer.on("upgrade", (req, socket, head) => {
      try {
        let url: URL;
        try {
          url = new URL(req.url ?? "/", "http://localhost");
        } catch {
          entryReject(socket, 400, "Bad Request");
          return;
        }
        const pathname = url.pathname.replace(/\/+$/, "") || "/";
        const wantsV2Relay = pathname === "/api/transport/relay" && isV2Upgrade(req, url);
        if (wantsV2Relay && !transportV2) {
          entryReject(socket, 503, "Transport V2 Disabled");
          return;
        }
        let user: User;
        try {
          user = accounts.requireUser(req.headers.cookie);
        } catch {
          entryReject(socket, 401, "Unauthorized");
          return;
        }
        if (tunnel.trafficExceeded(user.id)) {
          entryReject(socket, 429, "Traffic Limit Reached");
          return;
        }
        const routing = entryRoutingFor(user.id, req.headers.cookie, isGlobalAdminUser(user));
        if (!routing.selectedHostId || !hostOnline(routing.selectedHostId)) {
          entryReject(socket, 503, "Host Offline");
          return;
        }
        const hostId = routing.selectedHostId;
        if (wantsV2Relay && transportHub.hasV2(hostId)) {
          transportHub.handleClientUpgrade(hostId, req, socket, head, {
            userId: user.id,
            trafficExceeded: () => tunnel.trafficExceeded(user.id),
          });
          return;
        }
        tunnel.openWebSocket(hostId, req, socket, head, user.id);
      } catch {
        entryReject(socket, 400, "Bad Request");
      }
    });
  }

  const listen = (target: ReturnType<typeof createServer>, port: number, host: string): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: unknown): void => reject(error);
      target.once("error", onError);
      target.listen(port, host, () => {
        target.off("error", onError);
        const address = target.address();
        if (!address || typeof address === "string") {
          reject(new Error("Gateway address unavailable"));
          return;
        }
        resolve(address.port);
      });
    });
  const actualPort = await listen(server, port, host);
  const entryActualPort = entryServer
    ? await listen(entryServer, entryPort ?? 0, entryHost)
    : undefined;
  initialized = true;
  const hostForUrl = host && host !== "0.0.0.0" && host !== "::" ? host : "127.0.0.1";
  const url = (publicUrl ?? `http://${hostForUrl}:${actualPort}`).replace(/\/$/, "");
  const entryHostForUrl = entryHost && entryHost !== "0.0.0.0" && entryHost !== "::" ? entryHost : "127.0.0.1";
  if (!entryPublicBase && entryActualPort !== undefined && !publicUrl) {
    entryPublicBase = `http://${entryHostForUrl}:${entryActualPort}`;
  }

  return {
    port: actualPort,
    url,
    ...(accounts.bootstrapTokenValue ? { bootstrapToken: accounts.bootstrapTokenValue } : {}),
    accounts,
    audit,
    social,
    dm,
    rooms,
    hosts,
    events,
    hostEvents,
    tunnel,
    transportHub,
    ...(transportSignaling ? { transportSignaling } : {}),
    ...(transportTickets ? { transportTickets } : {}),
    transportV2,
    p2pEnabled,
    push,
    backups,
    ...(entryActualPort !== undefined
      ? { entryPort: entryActualPort, entryUrl: `http://${entryHostForUrl}:${entryActualPort}` }
      : {}),
    ...(config ? { config } : {}),
    version,
    isReady: () => initialized && !closing,
    close: async () => {
      closing = true;
      rooms.shutdown();
      clearInterval(heartbeatSweep);
      if (p2pSweepTimer) clearInterval(p2pSweepTimer);
      if (transportSignaling) {
        for (const session of transportSignaling.listSessions({ activeOnly: true })) {
          try {
            transportSignaling.close(session.sessionId, "gateway closing");
          } catch {
            // already terminal
          }
        }
      }
      backups.close();
      events.closeAll();
      hostEvents.closeAll();
      transportHub.close();
      tunnel.close();
      if (entryServer) {
        const closingEntry = new Promise<void>((resolve) => entryServer.close(() => resolve()));
        (entryServer as { closeAllConnections?: () => void }).closeAllConnections?.();
        await closingEntry;
      }
      const closingMain = new Promise<void>((resolve) => server.close(() => resolve()));
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      await closingMain;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await Promise.allSettled([
        accounts.flush(),
        audit.flush(),
        social.flush(),
        dm.flush(),
        rooms.flush(),
        hosts.flush(),
        push.flush(),
      ]);
    },
  };
}
