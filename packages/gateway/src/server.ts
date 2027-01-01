/**
 * Gateway HTTP 服务：全局账号、好友/分组、纯文字私聊与主机注册。
 * 纯 Node http + JSON；不依赖 host 进程或任何外部数据库。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { User } from "@hl/contracts";
import { HttpError, isGlobalAdminUser } from "@hl/contracts";
import { GatewayAccounts } from "./accounts.ts";
import { GatewayAuditLog, type AuditInput } from "./audit.ts";
import { DmStore } from "./dm.ts";
import { DmImageStore } from "./dm-images.ts";
import { SharedRoomStore } from "./rooms.ts";
import { MAX_SHARED_ROOM_FILE_BYTES, SharedRoomFileStore } from "./room-files.ts";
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
  type GatewayStorageMode,
} from "./kernel/config.ts";
import { createAccessLogger, createRequestId } from "./kernel/observability.ts";
import {
  gatewayPushAuditMigrations,
  importLegacyAuditJsonIfNeeded,
  importLegacyAuthJsonIfNeeded,
  importLegacyDmJsonIfNeeded,
  importLegacyHostsJsonIfNeeded,
  importLegacyPushJsonIfNeeded,
  importLegacyRoomsJsonIfNeeded,
  importLegacySocialJsonIfNeeded,
  MigrationRunner,
  SqliteDatabase,
} from "./storage/index.ts";
import {
  DEFAULT_TURN_TTL_SECONDS,
  P2PSignalingService,
  TransportTicketService,
  buildIceServers,
  createKeyPair,
  exportPrivateKeyPem,
} from "./modules/transport/index.ts";
import { createTransportP2PRoutes } from "./modules/transport/routes.ts";
import {
  handleGatewayAccountsRequest,
  shouldSkipAccountsSessionRenew,
  type GatewayAccountsRouteContext,
} from "./modules/accounts/routes.ts";
import {
  handleGatewayDmRequest,
  type GatewayDmRouteContext,
} from "./modules/dm/routes.ts";
import {
  handleGatewaySocialRequest,
  type GatewaySocialRouteContext,
} from "./modules/social/routes.ts";
import {
  handleGatewayHostsRequest,
  type GatewayHostsRouteContext,
} from "./modules/hosts/routes.ts";
import {
  handleGatewayAdminRequest,
  type GatewayAdminRouteContext,
} from "./modules/admin/routes.ts";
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
  /** 存储模式；缺省取 config.storage.mode 或 HL_GATEWAY_STORAGE，默认 json */
  storageMode?: GatewayStorageMode;
  /** SQLite 数据库文件路径（仅 storageMode=sqlite 时使用）；默认 <dataDir>/gateway.sqlite */
  sqlitePath?: string;
  /** 直接传入已打开的 SQLite 数据库；提供时不再打开新连接（仍由 Gateway 在 close 时关闭） */
  database?: SqliteDatabase;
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
  /** P2P signaling 服务（始终初始化，实际启用由页面总开关/环境变量控制） */
  transportSignaling?: P2PSignalingService;
  /** Ed25519 ticket 签发服务（始终初始化，实际启用由页面总开关/环境变量控制） */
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
  /** 实际使用的存储模式（默认 json） */
  storageMode?: GatewayStorageMode;
  /** SQLite 数据库（仅 sqlite 存储模式存在；close 后关闭） */
  database?: SqliteDatabase;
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

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, "BODY_TOO_LARGE", "请求体过大");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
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

function resolveStorageMode(options: GatewayOptions, config: GatewayConfig | undefined): GatewayStorageMode {
  if (options.database) return "sqlite";
  if (options.storageMode !== undefined) {
    if (options.storageMode === "json" || options.storageMode === "sqlite") return options.storageMode;
    throw new Error(`Invalid storageMode: ${String(options.storageMode)}`);
  }
  if (config) return config.storage.mode;
  const raw = process.env.HL_GATEWAY_STORAGE?.trim().toLowerCase();
  if (!raw) return "json";
  if (raw === "json" || raw === "sqlite") return raw;
  throw new Error(`Invalid HL_GATEWAY_STORAGE: ${process.env.HL_GATEWAY_STORAGE}, expected one of json, sqlite`);
}

function rejectUpgrade(socket: import("node:stream").Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

const TRANSPORT_SETTINGS_FILE = "gateway-transport-settings.json";

interface GatewayTransportSettingsFile {
  enabled: boolean;
  updatedAt?: string;
}

async function loadTransportSettings(dataDir: string): Promise<GatewayTransportSettingsFile | null> {
  const file = path.join(dataDir, TRANSPORT_SETTINGS_FILE);
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { enabled?: unknown }).enabled === "boolean"
    ) {
      return { enabled: (parsed as { enabled: boolean }).enabled };
    }
  } catch {
    // 缺失或损坏时按未配置处理，继续使用启动参数/环境变量默认值
  }
  return null;
}

async function saveTransportSettings(dataDir: string, enabled: boolean): Promise<void> {
  const file = path.join(dataDir, TRANSPORT_SETTINGS_FILE);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const payload: GatewayTransportSettingsFile = { enabled, updatedAt: new Date().toISOString() };
  await writeFile(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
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

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const config = options.config;
  const dataDir = options.dataDir ?? config?.dataDir;
  if (!dataDir) throw new Error("GatewayOptions requires dataDir or config.dataDir");
  const storageMode = resolveStorageMode(options, config);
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
  const savedTransportSettings = await loadTransportSettings(dataDir);
  const fallbackTransportV2 = options.transportV2 ?? config?.transport.v2 ?? envFlag("HL_GATEWAY_TRANSPORT_V2", false);
  const fallbackP2pEnabled = options.p2pEnabled ?? config?.p2p.enabled ?? envFlag("HL_GATEWAY_P2P_ENABLED", false);
  // 页面总开关（持久化到 dataDir）优先于环境变量/启动参数：一个开关同时控制 Transport v2 与 P2P。
  let transportV2 = savedTransportSettings ? savedTransportSettings.enabled : fallbackTransportV2;
  let p2pEnabled = savedTransportSettings ? savedTransportSettings.enabled : fallbackP2pEnabled;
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
  const parsedMaxHosts = Number(process.env.HL_GATEWAY_MAX_HOSTS_PER_USER || 5);
  const maxHostsPerUser =
    config?.limits.maxHostsPerUser ??
    (Number.isFinite(parsedMaxHosts) && parsedMaxHosts > 0 ? Math.floor(parsedMaxHosts) : 5);
  const accessLog = createAccessLogger(options.logger);
  const startedAtMs = Date.now();
  let initialized = false;
  let closing = false;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  let database: SqliteDatabase | undefined;
  if (storageMode === "sqlite") {
    database = options.database ?? new SqliteDatabase(options.sqlitePath ?? path.join(dataDir, "gateway.sqlite"));
    try {
      // 全量运行时迁移 1..7：账号会话 / Host / DM / Social / Rooms / Push+Audit。
      new MigrationRunner(database, gatewayPushAuditMigrations).migrate();
    } catch (error) {
      if (!options.database) database.close();
      throw error;
    }
  }
  const logLegacyImportError = (kind: string, error: unknown): void => {
    options.logger?.({
      event: `gateway.storage.legacy_${kind}_import_failed`,
      error: error instanceof Error ? error.message : String(error),
    });
  };
  if (database) {
    try {
      const imported = importLegacyAuthJsonIfNeeded({ dataDir, db: database });
      if (imported && (imported.users > 0 || imported.sessions > 0 || imported.skipped > 0)) {
        options.logger?.({
          event: "gateway.storage.legacy_auth_imported",
          users: imported.users,
          sessions: imported.sessions,
          skipped: imported.skipped,
        });
      }
    } catch (error) {
      logLegacyImportError("auth", error);
    }
  }
  const accounts = new GatewayAccounts({
    dataDir,
    ...(database ? { database } : {}),
    secure: options.secure ?? publicUrl?.startsWith("https://") ?? false,
    ...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
    ...(options.sessionRenewMinIntervalMs !== undefined ? { renewMinIntervalMs: options.sessionRenewMinIntervalMs } : {}),
    ...(admin ? { admin } : {}),
  });
  await accounts.init();
  if (database) {
    try {
      const importedHosts = importLegacyHostsJsonIfNeeded({ dataDir, db: database });
      if (
        importedHosts &&
        (importedHosts.hosts > 0 ||
          importedHosts.members > 0 ||
          importedHosts.invites > 0 ||
          importedHosts.homes > 0 ||
          importedHosts.skipped > 0)
      ) {
        options.logger?.({
          event: "gateway.storage.legacy_hosts_imported",
          ...importedHosts,
        });
      }
    } catch (error) {
      logLegacyImportError("hosts", error);
    }
    try {
      const importedSocial = importLegacySocialJsonIfNeeded({ dataDir, db: database });
      if (
        importedSocial &&
        (importedSocial.friendships > 0 ||
          importedSocial.requests > 0 ||
          importedSocial.blocks > 0 ||
          importedSocial.groups > 0 ||
          importedSocial.contacts > 0 ||
          importedSocial.friendInvites > 0 ||
          importedSocial.privacy > 0 ||
          importedSocial.skipped > 0)
      ) {
        options.logger?.({
          event: "gateway.storage.legacy_social_imported",
          ...importedSocial,
        });
      }
    } catch (error) {
      logLegacyImportError("social", error);
    }
    try {
      const importedDm = importLegacyDmJsonIfNeeded({ dataDir, db: database });
      if (
        importedDm &&
        (importedDm.conversations > 0 ||
          importedDm.messages > 0 ||
          importedDm.reads > 0 ||
          importedDm.skipped > 0)
      ) {
        options.logger?.({
          event: "gateway.storage.legacy_dm_imported",
          ...importedDm,
        });
      }
    } catch (error) {
      logLegacyImportError("dm", error);
    }
    try {
      const importedRooms = importLegacyRoomsJsonIfNeeded({ dataDir, db: database });
      if (
        importedRooms &&
        (importedRooms.rooms > 0 ||
          importedRooms.members > 0 ||
          importedRooms.bots > 0 ||
          importedRooms.invites > 0 ||
          importedRooms.messages > 0 ||
          importedRooms.turns > 0 ||
          importedRooms.skipped > 0)
      ) {
        options.logger?.({
          event: "gateway.storage.legacy_rooms_imported",
          ...importedRooms,
        });
      }
    } catch (error) {
      logLegacyImportError("rooms", error);
    }
    try {
      const importedAudit = importLegacyAuditJsonIfNeeded({ dataDir, db: database });
      if (importedAudit && (importedAudit.entries > 0 || importedAudit.skipped > 0)) {
        options.logger?.({
          event: "gateway.storage.legacy_audit_imported",
          ...importedAudit,
        });
      }
    } catch (error) {
      logLegacyImportError("audit", error);
    }
    try {
      const importedPush = importLegacyPushJsonIfNeeded({ dataDir, db: database });
      if (
        importedPush &&
        (importedPush.vapid > 0 || importedPush.subscriptions > 0 || importedPush.skipped > 0)
      ) {
        options.logger?.({
          event: "gateway.storage.legacy_push_imported",
          ...importedPush,
        });
      }
    } catch (error) {
      logLegacyImportError("push", error);
    }
  }
  const audit = new GatewayAuditLog(dataDir, {
    ...(options.logger ? { logger: options.logger } : {}),
    ...(database ? { database } : {}),
  });
  await audit.load();
  const social = database
    ? new SocialStore(dataDir, accounts, options.logger, { database })
    : new SocialStore(dataDir, accounts, options.logger);
  await social.load();
  const dm = database
    ? new DmStore(dataDir, accounts, social, options.logger, { database })
    : new DmStore(dataDir, accounts, social, options.logger);
  await dm.load();
  const dmImages = new DmImageStore(dataDir);
  const hosts = database
    ? new HostStore(dataDir, accounts, options.logger, { database, maxHostsPerUser })
    : new HostStore(dataDir, accounts, options.logger);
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
  const push = new GatewayPushHub(dataDir, {
    ...(options.logger ? { logger: options.logger } : {}),
    ...(database ? { database } : {}),
  });
  await push.init();
  const rooms = new SharedRoomStore({
    dataDir,
    ...(database ? { database } : {}),
    accounts,
    social,
    hosts,
    events,
    hostEvents,
    push,
    isUserOnline: (userId) => presence?.isOnline(userId) ?? false,
    isHostOnline: hostOnline,
    myBots: ownerBots,
    logger: options.logger,
  });
  await rooms.load();
  rooms.redispatchPending();
  const roomFiles = new SharedRoomFileStore(dataDir);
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
  // P2P 信令/密钥始终初始化：页面开关可在运行中即时开启，无需重启 Gateway。
  transportTickets = await loadTicketService(dataDir);
  transportSignaling = new P2PSignalingService({
    tickets: transportTickets,
    sessionTtlMs: p2pSessionTtlMs,
    ticketTtlSeconds: p2pTicketTtlSeconds,
    onHostEvent: (event) => {
      if (event.type === "p2p.session.created") {
        // Host needs the same STUN/TURN configuration as the client; otherwise its
        // RTCPeerConnection only gathers host candidates and cross-NAT P2P can
        // never connect (LAN works, remote networks always fall back to Relay).
        let iceServers: ReturnType<typeof buildIceServers> | undefined;
        try {
          iceServers = buildIceServers({
            stunUrls: p2pTurnOnly ? [] : stunUrls,
            turnUrls,
            ...(turnSecret !== undefined ? { turnSecret } : {}),
            userId: event.userId,
            ttlSeconds: p2pTurnTtlSeconds,
            now: Date.now(),
          });
        } catch (error) {
          options.logger?.({
            event: "gateway.p2p.host_ice.error",
            sessionId: event.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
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
          ...(iceServers ? { iceServers } : {}),
          iceTransportPolicy: p2pTurnOnly ? "relay" : "all",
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

  const accountsRouteContext: GatewayAccountsRouteContext = {
    accounts: {
      users: {
        list: () => accounts.users.list(),
        changePassword: (userId, oldPassword, newPassword) =>
          accounts.users.changePassword(userId, oldPassword, newPassword),
      },
      sessions: {
        listForUser: (userId) => accounts.sessions.listForUser(userId),
        revoke: (sessionId) => accounts.sessions.revoke(sessionId),
        revokeAllForUser: (userId) => accounts.sessions.revokeAllForUser(userId),
      },
      bootstrapOwner: (token, username, password) => accounts.bootstrapOwner(token, username, password),
      login: (username, password) => accounts.login(username, password),
      logout: (cookieHeader) => accounts.logout(cookieHeader),
      logoutCookie: () => accounts.logoutCookie(),
      createUser: (username, password, role) => accounts.createUser(username, password, role),
      requireUser: (cookieHeader) => accounts.requireUser(cookieHeader),
      requireAdmin: (cookieHeader) => accounts.requireAdmin(cookieHeader),
      currentSessionId: (cookieHeader) => accounts.currentSessionId(cookieHeader),
      resetPassword: (userId, password) => accounts.resetPassword(userId, password),
      setRole: (userId, role) => accounts.setRole(userId, role),
      deleteUser: (userId) => accounts.deleteUser(userId),
      user: (id) => accounts.user(id),
      renewSession: (cookieHeader) => accounts.renewSession(cookieHeader),
    },
    social: {
      privacyOf: (userId) => social.privacyOf(userId),
      updatePrivacy: (userId, patch) => social.updatePrivacy(userId, patch),
    },
    push: {
      status: (userId) => push.status(userId),
      subscribe: (userId, raw, userAgent) => push.subscribe(userId, raw, userAgent),
      unsubscribe: (userId, endpoint) => push.unsubscribe(userId, endpoint),
      test: (userId) => push.test(userId),
    },
    presence: {
      evaluate: (userId) => presence?.evaluate(userId),
    },
    loginRateLimit: {
      key: (req) => clientAddress(req),
      check: (key) => loginLimiter.check(key),
      fail: (key) => loginLimiter.fail(key),
    },
    attemptLogin: (req, username, password) => attemptLogin(req, username, password),
    recordAudit: (req, input) => recordAudit(req, input),
    assertSameOrigin: (req) => assertSameOrigin(req),
    sendJson: (res, status, body, headers) => sendJson(res, status, body, headers),
    readJson: (req) => readJson(req),
    requireString: (value, field, max) => requireString(value, field, max),
    onSessionRevoked: (userId) => {
      events.closeUser(userId);
      transportHub.closeUserConnections(userId, 4001, "会话已撤销，请重新登录");
      transportSignaling?.revokeUser(userId);
      tunnel.closeEntryConnections([], "会话已撤销，请重新登录", userId);
    },
    revokeUserAccess: (userId) => revokeUserAccess(userId),
    userDeletion: {
      beforeDelete: async (target) => {
        events.closeUser(target.id);
        events.clearReplay(target.id);
        const hostCleanup = await hosts.cleanupUser(target.id);
        await Promise.all([
          social.cleanupUser(target.id),
          dm.cleanupUser(target.id),
          push.cleanupUser(target.id),
        ]);
        return hostCleanup;
      },
      afterDelete: async (target, cleanup) => {
        transportHub.closeUserConnections(target.id, 4001, "账号已删除");
        transportSignaling?.revokeUser(target.id);
        if (cleanup) {
          tunnel.closeEntryConnections(cleanup.touchedHostIds, "账号已删除", target.id);
          for (const hostId of cleanup.deletedHostIds) {
            teardownHost(hostId, "host owner deleted");
          }
          for (const hostId of cleanup.touchedHostIds) presence?.evaluateHost(hostId);
          // 主电脑被删除的其他用户：home 映射已清理，需要逐个重算在线态并广播离线
          for (const affectedUserId of cleanup.affectedUserIds) presence?.evaluate(affectedUserId);
        }
      },
    },
  };

  /** Host 出站接口认证：x-host-id + x-host-secret */
  const verifyHostRequest = (req: IncomingMessage): { id: string; ownerUserId: string } => {
    const hostId = requireString(req.headers["x-host-id"], "x-host-id", 128);
    const secret = requireString(req.headers["x-host-secret"], "x-host-secret", 256);
    return hosts.verifyHostSecret(hostId, secret);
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

  const dmRouteContext: GatewayDmRouteContext = {
    accounts: {
      requireUser: (cookieHeader) => accounts.requireUser(cookieHeader),
      requireUserById: (userId) => accounts.requireUserById(userId),
    },
    social: {
      listGroups: (userId) => social.listGroups(userId),
      listFriends: (userId) => social.listFriends(userId),
    },
    dm,
    dmImages,
    events,
    push,
    hosts,
    hostEvents,
    dmSendRateLimit: {
      consume: (userId) => dmSendLimiter.consume(userId),
    },
    deliverBotMessage,
    recordAudit,
    assertSameOrigin,
    sendJson,
    readJson,
    requireString,
  };

  const socialRouteContext: GatewaySocialRouteContext = {
    accounts: {
      requireUser: (cookieHeader) => accounts.requireUser(cookieHeader),
    },
    social,
    events,
    friendRequestRateLimit: {
      consume: (userId) => friendRequestLimiter.consume(userId),
    },
    friendInviteRateLimit: {
      consume: (userId) => friendInviteLimiter.consume(userId),
    },
    recordAudit,
    assertSameOrigin,
    sendJson,
    readJson,
    requireString,
  };

  const hostsRouteContext: GatewayHostsRouteContext = {
    accounts: {
      requireUser: (cookieHeader) => accounts.requireUser(cookieHeader),
      requireAdmin: (cookieHeader) => accounts.requireAdmin(cookieHeader),
      requireUserById: (userId) => accounts.requireUserById(userId),
    },
    hosts,
    presence: {
      evaluate: (userId) => {
        presence?.evaluate(userId);
      },
    },
    push: {
      notifyUsers: (userIds, payload) => push.notifyUsers(userIds, payload),
    },
    verifyHostRequest: (req) => verifyHostRequest(req),
    hostOnline: (hostId) => hostOnline(hostId),
    liveHost,
    teardownHost: (hostId, reason) => teardownHost(hostId, reason),
    hostRegisterLimiter: {
      consume: (userId) => hostRegisterLimiter.consume(userId),
    },
    hostNotifyLimiter: {
      consume: (hostId) => hostNotifyLimiter.consume(hostId),
    },
    maxHostsPerUser,
    entryPublicBase: () => entryPublicBase,
    entryHostCookie: (req, hostId) => entryHostCookie(req, hostId),
    recordAudit: (req, input) => recordAudit(req, input),
    assertSameOrigin: (req) => assertSameOrigin(req),
    sendJson: (res, status, body, headers) => sendJson(res, status, body, headers),
    readJson: (req) => readJson(req),
    requireString: (value, field, max) => requireString(value, field, max),
  };

  const adminRouteContext: GatewayAdminRouteContext = {
    accounts: {
      requireAdmin: (cookieHeader) => accounts.requireAdmin(cookieHeader),
    },
    audit: {
      list: (options) => audit.list(options),
      count: () => audit.count(),
    },
    backups: {
      list: () => backups.list(),
      backup: (reason) => backups.backup(reason),
    },
    tunnel: {
      trafficSnapshot: () => tunnel.trafficSnapshot(),
      stats: () => tunnel.stats(),
    },
    metrics: () => {
      const allHosts = hosts.adminList().map(liveHost);
      return {
        hosts: {
          total: allHosts.length,
          online: allHosts.filter((host) => host.status === "online").length,
        },
        connections: {
          userSse: events.subscriberCount(),
          userSseByUser: events.subscriberCounts(),
          hostSse: hostEvents.connectionCount(),
        },
        transport: {
          v2: transportV2,
          p2p: {
            enabled: p2pEnabled,
            config: {
              stunServerCount: stunUrls.length,
              turnServerCount: turnUrls.length,
              turnConfigured: Boolean(turnUrls.length > 0 && turnSecret),
              turnOnly: p2pTurnOnly,
              connectTimeoutMs: p2pConnectTimeoutMs,
            },
            signaling: p2pEnabled && transportSignaling ? transportSignaling.snapshot() : null,
          },
          relay: transportHub.stats(),
        },
      };
    },
    version,
    service: "hl-gateway",
    transport: {
      get: () => ({
        enabled: transportV2 && p2pEnabled,
        v2: transportV2,
        p2p: p2pEnabled,
      }),
      setEnabled: async (enabled: boolean) => {
        transportV2 = enabled;
        p2pEnabled = enabled;
        await saveTransportSettings(dataDir, enabled);
        if (!enabled) {
          if (transportSignaling) {
            for (const session of transportSignaling.listSessions({ activeOnly: true })) {
              try {
                transportSignaling.close(session.sessionId, "transport disabled");
              } catch {
                // already terminal
              }
            }
          }
          for (const hostId of Object.keys(transportHub.stats().hosts)) {
            transportHub.disconnectHost(hostId, 4001, "transport disabled");
          }
        }
        options.logger?.({ event: "gateway.transport.settings_updated", enabled });
        return {
          enabled: transportV2 && p2pEnabled,
          v2: transportV2,
          p2p: p2pEnabled,
        };
      },
    },
    recordAudit: (req, input) => recordAudit(req, input),
    assertSameOrigin: (req) => assertSameOrigin(req),
    readJson: (req) => readJson(req),
    sendJson: (res, status, body, headers) => sendJson(res, status, body, headers),
  };

  const handleP2PRequest = createTransportP2PRoutes({
    p2pEnabled: () => p2pEnabled,
    transportV2: () => transportV2,
    p2pTurnOnly,
    p2pTurnTtlSeconds,
    p2pSessionTtlMs,
    p2pTicketTtlSeconds,
    p2pConnectTimeoutMs,
    stunUrls,
    turnUrls,
    ...(turnSecret !== undefined ? { turnSecret } : {}),
    signaling: transportSignaling,
    tickets: transportTickets,
    accounts: { requireUser, requireAdmin },
    hosts,
    hostEvents,
    hostOnline,
    transportHub,
    tunnel,
    verifyHostRequest,
    buildIceServers,
    assertSameOrigin,
    sendJson,
    readJson,
    requireString,
    recordAudit,
  });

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
      if (!shouldSkipAccountsSessionRenew(pathname)) {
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
        const storageOk = database ? database.healthCheck().ok : true;
        const ready = initialized && !closing && storageOk;
        sendJson(res, ready ? 200 : 503, {
          ok: ready,
          version,
          uptimeMs: Math.max(0, Date.now() - startedAtMs),
          checks: {
            storage: storageOk ? "ok" : "error",
            transport: { v2: transportV2 },
            p2p: p2pEnabled,
          },
        });
        return;
      }

      if (pathname.startsWith("/api/transport/p2p/") || pathname.startsWith("/api/host/p2p/")) {
        if (await handleP2PRequest(req, res, url, pathname, method, "main")) return;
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

      if (method === "POST" && pathname === "/api/transport/session") {
        assertSameOrigin(req);
        accounts.requireUser(req.headers.cookie);
        const session = accounts.transportSession(req.headers.cookie);
        if (!session) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        sendJson(res, 200, session);
        return;
      }

      if (await handleGatewayAccountsRequest(accountsRouteContext, req, res, url, method, "main")) return;

      // ---- 好友/社交（用户搜索、邀请、好友、分组、拉黑） ----
      if (await handleGatewaySocialRequest(socialRouteContext, req, res, url, method)) return;
      if (await handleGatewayDmRequest(dmRouteContext, req, res, url, method)) return;

      // ---- 主机与成员（模块化路由） ----
      if (await handleGatewayHostsRequest(hostsRouteContext, req, res, url, method)) return;
      if (await handleGatewayAdminRequest(adminRouteContext, req, res, url, method)) return;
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
      if (pathname === "/api/rooms/search" && method === "GET") {
        const user = requireUser(req);
        const query = url.searchParams.get("q") ?? "";
        const roomId = url.searchParams.get("roomId") || undefined;
        const limitRaw = Number(url.searchParams.get("limit") ?? 50);
        const hits = rooms.searchMessages(user.id, query, {
          ...(roomId ? { roomId } : {}),
          ...(Number.isFinite(limitRaw) ? { limit: limitRaw } : {}),
        });
        sendJson(res, 200, { query, hits });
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
            rooms.viewRoom(user.id, roomId);
            const attachments =
              body.attachments !== undefined ? await roomFiles.resolve(roomId, body.attachments) : undefined;
            const result = rooms.postMessage(user.id, roomId, {
              clientPostId: body.clientPostId as string | undefined,
              text: body.text as string | undefined,
              ...(attachments !== undefined ? { attachments } : {}),
              ...(typeof body.replyToPostId === "string" && body.replyToPostId ? { replyToPostId: body.replyToPostId } : {}),
              ...(Array.isArray(body.mentionIds) ? { mentionIds: body.mentionIds.map(String) } : {}),
            });
            sendJson(res, result.reused ? 200 : 201, result);
            return;
          }
          if (rest === "typing" && method === "POST") {
            rooms.typing(user.id, roomId);
            sendJson(res, 202, { ok: true });
            return;
          }
          if (rest === "uploads" && method === "POST") {
            rooms.viewRoom(user.id, roomId);
            const rawMime = req.headers["content-type"];
            const mime = typeof rawMime === "string" && rawMime ? rawMime.split(";")[0]?.trim() ?? "" : "";
            const data = await readRawBody(req, MAX_SHARED_ROOM_FILE_BYTES+1024);
            const attachment = await roomFiles.save({
              roomId,
              ownerId: user.id,
              name: url.searchParams.get("name") ?? "file",
              mime,
              data,
            });
            sendJson(res, 201, { attachment });
            return;
          }
          const uploadGetMatch = /^uploads\/([^/]+)$/.exec(rest);
          if (uploadGetMatch && (method === "GET" || method === "HEAD")) {
            rooms.viewRoom(user.id, roomId);
            const file = await roomFiles.read(decodeURIComponent(uploadGetMatch[1]!));
            if (!file || file.meta.roomId !== roomId) {
              throw new HttpError(404, "FILE_NOT_FOUND", "附件不存在");
            }
            const total = file.data.length;
            const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
            const rangeMatch = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
            const headers: Record<string, string> = {
              "Content-Type": file.meta.mime,
              "Cache-Control": "private, max-age=31536000, immutable",
              "Content-Disposition": "inline",
              "Accept-Ranges": "bytes",
              "X-Content-Type-Options": "nosniff",
            };
            if (rangeHeader) {
              if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
                res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
                res.end();
                return;
              }
              const start = rangeMatch[1] ? Number(rangeMatch[1]) : Math.max(0, total - Number(rangeMatch[2]));
              const end = rangeMatch[1] && rangeMatch[2] ? Math.min(Number(rangeMatch[2]), total - 1) : total - 1;
              if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
                res.writeHead(416, { ...headers, "Content-Range": `bytes */${total}` });
                res.end();
                return;
              }
              const chunk = file.data.subarray(start, end + 1);
              res.writeHead(206, {
                ...headers,
                "Content-Range": `bytes ${start}-${end}/${total}`,
                "Content-Length": String(chunk.length),
              });
              res.end(method === "HEAD" ? undefined : chunk);
              return;
            }
            res.writeHead(200, { ...headers, "Content-Length": String(total) });
            res.end(method === "HEAD" ? undefined : file.data);
            return;
          }
          const postActionRoute = /^posts\/([^/]+)\/(reactions)$/.exec(rest);
          if (postActionRoute && method === "POST") {
            const body = await readJson(req);
            const postId = decodeURIComponent(postActionRoute[1]!);
            const post = rooms.reactMessage(user.id, roomId, postId, String(body.emoji ?? ""));
            sendJson(res, 200, { post });
            return;
          }
          const postItemRoute = /^posts\/([^/]+)$/.exec(rest);
          if (postItemRoute && method === "PATCH") {
            const body = await readJson(req);
            const post = rooms.editMessage(user.id, roomId, decodeURIComponent(postItemRoute[1]!), String(body.text ?? ""));
            sendJson(res, 200, { post });
            return;
          }
          if (postItemRoute && method === "DELETE") {
            const post = rooms.deleteMessage(user.id, roomId, decodeURIComponent(postItemRoute[1]!));
            sendJson(res, 200, { post });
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
    } else if (!globalAdmin && onlineIds.size === 1) {
      // 普通用户只有一台可见且在线电脑时自动进入；全局 admin 可以看到所有人的电脑，
      // 绝不能因为“全局只有一台在线主机”就自动进入别人的桌面，必须显式选择。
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
          const memberView = hosts.listHosts(user.id).find((entry) => entry.id === hostId);
          const globalAdmin = isGlobalAdminUser(user);
          const adminView =
            !memberView && globalAdmin
              ? hosts.adminList().find((entry) => entry.id === hostId)
              : undefined;
          const targetView = memberView ?? adminView;
          if (!targetView) throw new HttpError(403, "FORBIDDEN", "无权访问该电脑");
          if (!hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "该电脑不在线，需要电脑登录才能连接");
          if (adminView) {
            await recordAudit(req, {
              action: "host.admin_enter",
              actorUserId: user.id,
              actorName: user.name,
              targetType: "host",
              targetId: hostId,
              detail: { name: adminView.name, ownerUserId: adminView.ownerUserId, via: "portal" },
            });
          }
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
        if (method === "POST" && pathname === "/api/transport/session") {
          assertSameOrigin(req);
          accounts.requireUser(req.headers.cookie);
          const session = accounts.transportSession(req.headers.cookie);
          if (!session) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
          sendJson(res, 200, session);
          return;
        }
        if (await handleGatewayAccountsRequest(accountsRouteContext, req, res, url, method, "entry")) return;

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
          if (await handleP2PRequest(req, res, url, pathname, method, "entry", user)) return;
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
    transportSignaling,
    transportTickets,
    get transportV2() {
      return transportV2;
    },
    get p2pEnabled() {
      return p2pEnabled;
    },
    push,
    backups,
    ...(entryActualPort !== undefined
      ? { entryPort: entryActualPort, entryUrl: `http://${entryHostForUrl}:${entryActualPort}` }
      : {}),
    ...(config ? { config } : {}),
    storageMode,
    ...(database ? { database } : {}),
    version,
    isReady: () => initialized && !closing && (!database || database.healthCheck().ok),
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
      database?.close();
    },
  };
}
