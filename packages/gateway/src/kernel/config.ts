/**
 * Gateway 集中配置：所有环境变量解析、默认值与范围校验的唯一入口。
 * 纯函数，不读写全局状态；无效配置会尽快抛出 GatewayConfigError。
 */
import os from "node:os";
import path from "node:path";

export type GatewayStorageMode = "json" | "sqlite";
export type GatewayLogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface GatewayConfigErrorOptions {
  variable?: string;
  value?: string;
}

export class GatewayConfigError extends Error {
  readonly variable?: string;
  readonly value?: string;

  constructor(message: string, options: GatewayConfigErrorOptions = {}) {
    super(message);
    this.name = "GatewayConfigError";
    this.variable = options.variable;
    this.value = options.value;
  }
}

export interface GatewayServerConfig {
  readonly host: string;
  readonly port: number;
  readonly publicUrl?: string;
  readonly caCert: string;
  readonly entry: {
    readonly enabled: boolean;
    readonly host: string;
    readonly port?: number;
    readonly publicUrl?: string;
  };
}

export interface GatewayAuthConfig {
  readonly adminUsername?: string;
  readonly adminPassword?: string;
}

export interface GatewayStorageConfig {
  readonly mode: GatewayStorageMode;
}

export interface GatewayTransportConfig {
  readonly v2: boolean;
}

export interface GatewayP2pConfig {
  readonly enabled: boolean;
  readonly stunUrls: readonly string[];
  readonly turnUrls: readonly string[];
  readonly turnSecret?: string;
  readonly connectTimeoutMs: number;
}

export interface GatewayLimitsConfig {
  readonly dmMaxMessages: number;
  readonly dailyTrafficLimitMb: number;
  readonly userDailyTrafficLimitMb: number;
  readonly maxHostsPerUser: number;
  readonly auditMaxEntries: number;
  readonly sseReplaySize: number;
  readonly sseReplayTotal: number;
  readonly botReplyCooldownMs: number;
  readonly botReplyDailyLimit: number;
  readonly maxUploadBytes: number;
  readonly maxPendingPerHost: number;
  readonly maxPendingPerUser: number;
  readonly maxPendingWsPerHost: number;
  readonly maxPendingWsPerUser: number;
  readonly maxResponseBufferBytes: number;
  readonly maxWsQueueBytes: number;
}

export interface GatewayBackupConfig {
  readonly intervalHours: number;
  readonly keep: number;
}

export interface GatewayPushConfig {
  readonly vapidSubject: string;
}

export interface GatewayLoggingConfig {
  readonly level: GatewayLogLevel;
}

export interface GatewayConfig {
  readonly version: string;
  readonly dataDir: string;
  readonly server: GatewayServerConfig;
  readonly auth: GatewayAuthConfig;
  readonly storage: GatewayStorageConfig;
  readonly transport: GatewayTransportConfig;
  readonly p2p: GatewayP2pConfig;
  readonly limits: GatewayLimitsConfig;
  readonly backup: GatewayBackupConfig;
  readonly push: GatewayPushConfig;
  readonly logging: GatewayLoggingConfig;
}

/** 调用方显式传入的覆盖值（优先级高于环境变量）。 */
export interface GatewayConfigLoadOptions {
  version?: string;
  dataDir?: string;
  publicUrl?: string;
  entryPublicUrl?: string;
  admin?: { username: string; password: string };
  storageMode?: GatewayStorageMode;
  logLevel?: GatewayLogLevel;
  transportV2?: boolean;
  p2pEnabled?: boolean;
}

export const DEFAULT_GATEWAY_STUN_URLS: readonly string[] = Object.freeze(["stun:stun.l.google.com:19302"]);
export const DEFAULT_GATEWAY_VAPID_SUBJECT = "mailto:hl@localhost";
export const DEFAULT_GATEWAY_CA_CERT = "/etc/caddy/certs/root.crt";

const LOG_LEVELS: readonly GatewayLogLevel[] = ["debug", "info", "warn", "error", "silent"];
const STORAGE_MODES: readonly GatewayStorageMode[] = ["json", "sqlite"];

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function fail(variable: string, value: string | undefined, detail: string): never {
  const shown = value === undefined ? "<unset>" : JSON.stringify(value);
  throw new GatewayConfigError(`Invalid ${variable}: ${detail}, got ${shown}`, { variable, value });
}

interface IntRange {
  min: number;
  max?: number;
}

function parseIntEnv(
  env: NodeJS.ProcessEnv,
  variable: string,
  fallback: number,
  range: IntRange,
): number {
  const raw = readEnv(env, variable);
  if (raw === undefined) return fallback;
  if (!/^[+-]?\d+$/.test(raw)) {
    fail(variable, raw, `expected an integer${describeRange(range)}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < range.min || (range.max !== undefined && parsed > range.max)) {
    fail(variable, raw, `expected an integer${describeRange(range)}`);
  }
  return parsed;
}

function describeRange(range: IntRange): string {
  if (range.max === undefined) return ` >= ${range.min}`;
  return ` between ${range.min} and ${range.max}`;
}

const BOOLEAN_TRUE = new Set(["true", "1", "yes", "on"]);
const BOOLEAN_FALSE = new Set(["false", "0", "no", "off"]);

function parseBooleanEnv(env: NodeJS.ProcessEnv, variable: string, fallback: boolean): boolean {
  const raw = readEnv(env, variable);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (BOOLEAN_TRUE.has(normalized)) return true;
  if (BOOLEAN_FALSE.has(normalized)) return false;
  fail(variable, raw, "expected a boolean (true/false/1/0/yes/no/on/off)");
}

function parseEnumEnv<T extends string>(
  env: NodeJS.ProcessEnv,
  variable: string,
  fallback: T,
  allowed: readonly T[],
): T {
  const raw = readEnv(env, variable);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase() as T;
  if (!allowed.includes(normalized)) {
    fail(variable, raw, `expected one of ${allowed.join(", ")}`);
  }
  return normalized;
}

function normalizeHttpUrl(raw: string, variable: string, valueForMessage?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(variable, valueForMessage ?? raw, "expected a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(variable, valueForMessage ?? raw, "expected a valid http(s) URL");
  }
  return raw.replace(/\/+$/, "");
}

function resolveOptionalUrl(
  env: NodeJS.ProcessEnv,
  variable: string,
  override: string | undefined,
): string | undefined {
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed) return undefined;
    return normalizeHttpUrl(trimmed, variable, override);
  }
  const raw = readEnv(env, variable);
  if (raw === undefined) return undefined;
  return normalizeHttpUrl(raw, variable, raw);
}

function parseUrlListEnv(
  env: NodeJS.ProcessEnv,
  variable: string,
  fallback: readonly string[],
  schemePattern: RegExp,
): readonly string[] {
  const raw = readEnv(env, variable);
  if (raw === undefined) return fallback;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const entry of entries) {
    if (!schemePattern.test(entry) || /\s/.test(entry)) {
      fail(variable, entry, "expected a comma-separated list of valid URLs");
    }
  }
  return entries;
}

function parseVapidSubject(env: NodeJS.ProcessEnv, variable: string, fallback: string): string {
  const raw = readEnv(env, variable);
  if (raw === undefined) return fallback;
  if (/\s/.test(raw)) fail(variable, raw, "expected a mailto: or https: URL");
  if (raw.startsWith("mailto:")) {
    const address = raw.slice("mailto:".length);
    if (!address.includes("@")) fail(variable, raw, "expected a mailto: address or https: URL");
    return raw;
  }
  if (raw.startsWith("https://")) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:") return raw;
    } catch {
      // fall through to error
    }
  }
  fail(variable, raw, "expected a mailto: address or https: URL");
}

function parseOptionalStringEnv(env: NodeJS.ProcessEnv, variable: string, trim = true): string | undefined {
  const value = env[variable];
  if (typeof value !== "string") return undefined;
  if (trim) {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return value === "" ? undefined : value;
}

function deriveEntryPublicUrl(publicUrl: string | undefined): string | undefined {
  if (!publicUrl) return undefined;
  try {
    const parsed = new URL(publicUrl);
    if (parsed.port === "2025") {
      parsed.port = "2026";
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    // publicUrl 已校验，忽略推导失败
  }
  return undefined;
}

/**
 * 解析 Gateway 配置。
 * 环境变量为空字符串或未设置时使用默认值；无效值立即抛出 GatewayConfigError。
 */
export function loadGatewayConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: GatewayConfigLoadOptions = {},
): GatewayConfig {
  const version =
    (options.version ?? readEnv(env, "HL_VERSION"))?.trim() || "0.0.0";

  const dataDir = (() => {
    if (options.dataDir !== undefined) {
      const trimmed = options.dataDir.trim();
      if (!trimmed) throw new GatewayConfigError("Invalid dataDir override: expected a non-empty path", { variable: "dataDir" });
      return trimmed;
    }
    return readEnv(env, "HL_GATEWAY_DATA") ?? path.join(os.homedir(), ".hl", "gateway");
  })();

  const port = parseIntEnv(env, "HL_GATEWAY_PORT", 2077, { min: 1, max: 65535 });
  const host = readEnv(env, "HL_GATEWAY_HOST") ?? "127.0.0.1";
  const publicUrl = resolveOptionalUrl(env, "HL_GATEWAY_PUBLIC_URL", options.publicUrl);

  const entryPortRaw = readEnv(env, "HL_GATEWAY_ENTRY_PORT");
  let entryPort: number | undefined;
  if (entryPortRaw !== undefined) {
    entryPort = parseIntEnv(env, "HL_GATEWAY_ENTRY_PORT", 2078, { min: 1, max: 65535 });
  }
  const entryHost = readEnv(env, "HL_GATEWAY_ENTRY_HOST") ?? "127.0.0.1";
  const entryPublicUrl =
    resolveOptionalUrl(env, "HL_GATEWAY_ENTRY_PUBLIC_URL", options.entryPublicUrl) ??
    deriveEntryPublicUrl(publicUrl);
  const caCert = readEnv(env, "HL_GATEWAY_CA_CERT") ?? DEFAULT_GATEWAY_CA_CERT;

  const adminUsername = options.admin?.username.trim() || parseOptionalStringEnv(env, "HL_GATEWAY_ADMIN_USER");
  const adminPassword = options.admin?.password || parseOptionalStringEnv(env, "HL_GATEWAY_ADMIN_PASSWORD", false);

  const storageMode =
    options.storageMode ??
    parseEnumEnv<GatewayStorageMode>(env, "HL_GATEWAY_STORAGE", "json", STORAGE_MODES);
  if (!STORAGE_MODES.includes(storageMode)) {
    fail("HL_GATEWAY_STORAGE", storageMode, `expected one of ${STORAGE_MODES.join(", ")}`);
  }

  const transportV2 =
    options.transportV2 ?? parseBooleanEnv(env, "HL_GATEWAY_TRANSPORT_V2", false);
  const p2pEnabled =
    options.p2pEnabled ?? parseBooleanEnv(env, "HL_GATEWAY_P2P_ENABLED", false);
  const stunUrls = parseUrlListEnv(
    env,
    "HL_GATEWAY_STUN_URLS",
    DEFAULT_GATEWAY_STUN_URLS,
    /^(?:stuns?:)[^\s]+$/i,
  );
  const turnUrls = parseUrlListEnv(
    env,
    "HL_GATEWAY_TURN_URLS",
    [],
    /^(?:turns?:)[^\s]+$/i,
  );
  const turnSecret = parseOptionalStringEnv(env, "HL_GATEWAY_TURN_SECRET", false);
  const p2pConnectTimeoutMs = parseIntEnv(env, "HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS", 15_000, {
    min: 1,
    max: 600_000,
  });

  const limits: GatewayLimitsConfig = {
    dmMaxMessages: parseIntEnv(env, "HL_GATEWAY_DM_MAX_MESSAGES", 2000, { min: 1, max: 1_000_000 }),
    dailyTrafficLimitMb: parseIntEnv(env, "HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB", 10_000, {
      min: 0,
      max: 1_000_000_000,
    }),
    userDailyTrafficLimitMb: parseIntEnv(env, "HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB", 0, {
      min: 0,
      max: 1_000_000_000,
    }),
    maxHostsPerUser: parseIntEnv(env, "HL_GATEWAY_MAX_HOSTS_PER_USER", 5, { min: 1, max: 10_000 }),
    auditMaxEntries: parseIntEnv(env, "HL_GATEWAY_AUDIT_MAX_ENTRIES", 2000, { min: 1, max: 1_000_000 }),
    sseReplaySize: parseIntEnv(env, "HL_GATEWAY_SSE_REPLAY_SIZE", 200, { min: 1, max: 1_000_000 }),
    sseReplayTotal: parseIntEnv(env, "HL_GATEWAY_SSE_REPLAY_TOTAL", 5000, { min: 1, max: 1_000_000 }),
    botReplyCooldownMs: parseIntEnv(env, "HL_GATEWAY_BOT_REPLY_COOLDOWN_MS", 0, {
      min: 0,
      max: 86_400_000,
    }),
    botReplyDailyLimit: parseIntEnv(env, "HL_GATEWAY_BOT_REPLY_DAILY_LIMIT", 0, {
      min: 0,
      max: 1_000_000,
    }),
    maxUploadBytes: parseIntEnv(env, "HL_GATEWAY_MAX_UPLOAD_BYTES", 64 * 1024 * 1024, {
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    }),
    maxPendingPerHost: parseIntEnv(env, "HL_GATEWAY_MAX_PENDING_PER_HOST", 128, {
      min: 1,
      max: 1_000_000,
    }),
    maxPendingPerUser: parseIntEnv(env, "HL_GATEWAY_MAX_PENDING_PER_USER", 64, {
      min: 1,
      max: 1_000_000,
    }),
    maxPendingWsPerHost: parseIntEnv(env, "HL_GATEWAY_MAX_PENDING_WS_PER_HOST", 64, {
      min: 1,
      max: 1_000_000,
    }),
    maxPendingWsPerUser: parseIntEnv(env, "HL_GATEWAY_MAX_PENDING_WS_PER_USER", 32, {
      min: 1,
      max: 1_000_000,
    }),
    maxResponseBufferBytes: parseIntEnv(env, "HL_GATEWAY_MAX_RESPONSE_BUFFER_BYTES", 8 * 1024 * 1024, {
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    }),
    maxWsQueueBytes: parseIntEnv(env, "HL_GATEWAY_MAX_WS_QUEUE_BYTES", 8 * 1024 * 1024, {
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    }),
  };

  if (limits.sseReplayTotal < limits.sseReplaySize) {
    throw new GatewayConfigError(
      `Invalid HL_GATEWAY_SSE_REPLAY_TOTAL: must be >= HL_GATEWAY_SSE_REPLAY_SIZE (${limits.sseReplaySize}), got ${limits.sseReplayTotal}`,
      { variable: "HL_GATEWAY_SSE_REPLAY_TOTAL", value: String(limits.sseReplayTotal) },
    );
  }

  const backup: GatewayBackupConfig = {
    intervalHours: parseIntEnv(env, "HL_GATEWAY_BACKUP_INTERVAL_HOURS", 24, { min: 1, max: 8760 }),
    keep: parseIntEnv(env, "HL_GATEWAY_BACKUP_KEEP", 7, { min: 1, max: 10_000 }),
  };

  const vapidSubject = parseVapidSubject(
    env,
    "HL_VAPID_SUBJECT",
    DEFAULT_GATEWAY_VAPID_SUBJECT,
  );

  const logLevel =
    options.logLevel ??
    parseEnumEnv<GatewayLogLevel>(env, "HL_GATEWAY_LOG_LEVEL", "info", LOG_LEVELS);
  if (!LOG_LEVELS.includes(logLevel)) {
    fail("HL_GATEWAY_LOG_LEVEL", logLevel, `expected one of ${LOG_LEVELS.join(", ")}`);
  }

  return Object.freeze({
    version,
    dataDir,
    server: Object.freeze({
      host,
      port,
      ...(publicUrl !== undefined ? { publicUrl } : {}),
      caCert,
      entry: Object.freeze({
        enabled: entryPort !== undefined,
        host: entryHost,
        ...(entryPort !== undefined ? { port: entryPort } : {}),
        ...(entryPublicUrl !== undefined ? { publicUrl: entryPublicUrl } : {}),
      }),
    }),
    auth: Object.freeze({
      ...(adminUsername !== undefined ? { adminUsername } : {}),
      ...(adminPassword !== undefined ? { adminPassword } : {}),
    }),
    storage: Object.freeze({ mode: storageMode }),
    transport: Object.freeze({ v2: transportV2 }),
    p2p: Object.freeze({
      enabled: p2pEnabled,
      stunUrls: Object.freeze([...stunUrls]),
      turnUrls: Object.freeze([...turnUrls]),
      ...(turnSecret !== undefined ? { turnSecret } : {}),
      connectTimeoutMs: p2pConnectTimeoutMs,
    }),
    limits: Object.freeze(limits),
    backup: Object.freeze(backup),
    push: Object.freeze({ vapidSubject }),
    logging: Object.freeze({ level: logLevel }),
  });
}
