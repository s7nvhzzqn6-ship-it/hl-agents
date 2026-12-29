/**
 * SQLite 版 GatewayPushHub 运行时适配器。
 *
 * 与 JSON PushHub 保持相同的公开语义：VAPID 密钥只生成一次并持久化，
 * 订阅校验（https endpoint、p256dh/auth 长度）与用户隔离/清理保持一致；
 * VAPID 私钥与订阅密钥只存于 SQLite（不写入日志）。web-push 的网络发送仍由
 * GatewayPushHub 负责，本 store 只负责持久化与查询。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { generateVAPIDKeys } from "web-push";
import type { GatewayLogger } from "../storage.ts";
import type { SqliteDatabase } from "./database.ts";
import { MigrationRunner } from "./migrations.ts";
import { gatewayPushAuditMigrations } from "./push-audit-migrations.ts";

export const DEFAULT_VAPID_SUBJECT = "mailto:hl@localhost";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
  lastUsedAt: number;
  userAgent?: string;
}

export interface SqlitePushStoreOptions {
  vapidSubject?: string;
  logger?: GatewayLogger;
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function normalizePushSubscription(
  raw: unknown,
): { endpoint: string; p256dh: string; auth: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const endpoint = typeof record.endpoint === "string" ? record.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const keys = record.keys && typeof record.keys === "object" ? (record.keys as Record<string, unknown>) : {};
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";
  if (!p256dh || !auth || p256dh.length > 512 || auth.length > 256) return null;
  return { endpoint, p256dh, auth };
}

export function pushSubscriptionId(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
}

function vapidSubject(option: string | undefined): string {
  const trimmed = option?.trim();
  if (trimmed) return trimmed;
  return process.env.HL_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;
}

interface VapidRow {
  public_key: string;
  private_key: string;
  subject: string;
}

interface SubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  subscription_json: string;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
}

function parseSubscriptionRow(row: SubscriptionRow): PushSubscriptionRecord | null {
  if (typeof row.endpoint !== "string" || !row.endpoint) return null;
  if (typeof row.user_id !== "string" || !row.user_id) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(row.subscription_json || "{}") as unknown;
  } catch {
    return null;
  }
  const keysRaw =
    isRecord(parsedJson) && isRecord(parsedJson.keys) ? parsedJson.keys : parsedJson;
  const normalized = normalizePushSubscription({ endpoint: row.endpoint, keys: keysRaw });
  if (!normalized) return null;
  const createdAt = parseTimestampMs(row.created_at) ?? Date.now();
  const lastUsedAt = parseTimestampMs(row.updated_at) ?? createdAt;
  const userAgent =
    typeof row.user_agent === "string" && row.user_agent
      ? row.user_agent.slice(0, 200)
      : undefined;
  return {
    id: typeof row.id === "string" && row.id ? row.id : pushSubscriptionId(normalized.endpoint),
    userId: row.user_id,
    endpoint: normalized.endpoint,
    keys: { p256dh: normalized.p256dh, auth: normalized.auth },
    createdAt,
    lastUsedAt,
    ...(userAgent !== undefined ? { userAgent } : {}),
  };
}

export class SqlitePushStore {
  private readonly db: SqliteDatabase;
  private readonly subjectOption?: string;
  private readonly logger?: GatewayLogger;
  private schemaReady = false;

  constructor(db: SqliteDatabase, options: SqlitePushStoreOptions = {}) {
    this.db = db;
    this.subjectOption = options.vapidSubject;
    this.logger = options.logger;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayPushAuditMigrations).migrate();
    this.schemaReady = true;
  }

  async init(): Promise<void> {
    this.ensureSchema();
    this.loadOrCreateVapid();
  }

  async load(): Promise<void> {
    return this.init();
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  private loadOrCreateVapid(): VapidKeys {
    const row = this.db.get<VapidRow>(
      "SELECT public_key, private_key, subject FROM push_vapid WHERE id = 1",
    );
    if (
      row &&
      typeof row.public_key === "string" &&
      row.public_key &&
      typeof row.private_key === "string" &&
      row.private_key
    ) {
      return {
        publicKey: row.public_key,
        privateKey: row.private_key,
        subject:
          typeof row.subject === "string" && row.subject
            ? row.subject
            : vapidSubject(this.subjectOption),
      };
    }
    const generated = generateVAPIDKeys();
    const vapid: VapidKeys = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: vapidSubject(this.subjectOption),
    };
    this.db.run(
      `INSERT INTO push_vapid (id, public_key, private_key, subject, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         public_key = excluded.public_key,
         private_key = excluded.private_key,
         subject = excluded.subject,
         updated_at = excluded.updated_at`,
      vapid.publicKey,
      vapid.privateKey,
      vapid.subject,
      isoFromMs(Date.now()),
    );
    this.logger?.({ event: "gateway.push.vapid_created" });
    return vapid;
  }

  vapidKeys(): VapidKeys | null {
    this.ensureSchema();
    const row = this.db.get<VapidRow>(
      "SELECT public_key, private_key, subject FROM push_vapid WHERE id = 1",
    );
    if (!row || typeof row.public_key !== "string" || !row.public_key) return null;
    if (typeof row.private_key !== "string" || !row.private_key) return null;
    return {
      publicKey: row.public_key,
      privateKey: row.private_key,
      subject:
        typeof row.subject === "string" && row.subject
          ? row.subject
          : vapidSubject(this.subjectOption),
    };
  }

  status(userId: string): { publicKey: string; subscriptionCount: number } {
    this.ensureSchema();
    const row = this.db.get<{ count: number | bigint }>(
      "SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?",
      userId,
    );
    return {
      publicKey: this.vapidKeys()?.publicKey ?? "",
      subscriptionCount: Number(row?.count ?? 0),
    };
  }

  listByUsers(userIds: readonly string[]): PushSubscriptionRecord[] {
    this.ensureSchema();
    if (userIds.length === 0) return [];
    const flags = userIds.map(() => "?").join(", ");
    const rows = this.db.all<SubscriptionRow>(
      `SELECT id, user_id, endpoint, subscription_json, user_agent, created_at, updated_at
       FROM push_subscriptions
       WHERE user_id IN (${flags})
       ORDER BY rowid ASC`,
      ...userIds,
    );
    const out: PushSubscriptionRecord[] = [];
    for (const row of rows) {
      const record = parseSubscriptionRow(row);
      if (record) out.push(record);
    }
    return out;
  }

  allSubscriptions(): PushSubscriptionRecord[] {
    this.ensureSchema();
    const rows = this.db.all<SubscriptionRow>(
      `SELECT id, user_id, endpoint, subscription_json, user_agent, created_at, updated_at
       FROM push_subscriptions
       ORDER BY rowid ASC`,
    );
    const out: PushSubscriptionRecord[] = [];
    for (const row of rows) {
      const record = parseSubscriptionRow(row);
      if (record) out.push(record);
    }
    return out;
  }

  async subscribe(
    userId: string,
    raw: unknown,
    userAgent?: string,
  ): Promise<{ publicKey: string; subscriptionCount: number }> {
    this.ensureSchema();
    const normalized = normalizePushSubscription(raw);
    if (!normalized) throw new Error("INVALID_PUSH_SUBSCRIPTION");
    const now = Date.now();
    const existing = this.db.get<{ id: string; created_at: string }>(
      "SELECT id, created_at FROM push_subscriptions WHERE endpoint = ?",
      normalized.endpoint,
    );
    const id = existing?.id ? existing.id : pushSubscriptionId(normalized.endpoint);
    const createdAt = existing ? (parseTimestampMs(existing.created_at) ?? now) : now;
    const subscriptionJson = JSON.stringify({
      endpoint: normalized.endpoint,
      keys: { p256dh: normalized.p256dh, auth: normalized.auth },
    });
    this.db.run(
      `INSERT INTO push_subscriptions
         (endpoint, id, user_id, subscription_json, user_agent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         user_id = excluded.user_id,
         subscription_json = excluded.subscription_json,
         user_agent = excluded.user_agent,
         updated_at = excluded.updated_at`,
      normalized.endpoint,
      id,
      userId,
      subscriptionJson,
      userAgent ? userAgent.slice(0, 200) : null,
      isoFromMs(createdAt),
      isoFromMs(now),
    );
    return this.status(userId);
  }

  async unsubscribe(
    userId: string,
    endpoint: string,
  ): Promise<{ publicKey: string; subscriptionCount: number }> {
    this.ensureSchema();
    this.db.run(
      "DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?",
      endpoint,
      userId,
    );
    return this.status(userId);
  }

  markSubscriptionUsed(endpoint: string, lastUsedAt: number = Date.now()): void {
    this.ensureSchema();
    this.db.run(
      "UPDATE push_subscriptions SET updated_at = ? WHERE endpoint = ?",
      isoFromMs(lastUsedAt),
      endpoint,
    );
  }

  deleteEndpoint(endpoint: string): void {
    this.ensureSchema();
    this.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
  }

  /** 批量写入通知发送结果：成功更新 lastUsedAt，过期/不存在（404/410）删除订阅。 */
  applyDeliveryResults(usedEndpoints: readonly string[], expiredEndpoints: readonly string[]): void {
    this.ensureSchema();
    if (usedEndpoints.length === 0 && expiredEndpoints.length === 0) return;
    this.db.transaction(() => {
      const now = isoFromMs(Date.now());
      for (const endpoint of new Set(expiredEndpoints)) {
        this.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
      }
      for (const endpoint of new Set(usedEndpoints)) {
        this.db.run(
          "UPDATE push_subscriptions SET updated_at = ? WHERE endpoint = ?",
          now,
          endpoint,
        );
      }
    });
  }

  async cleanupUser(userId: string): Promise<void> {
    this.ensureSchema();
    this.db.run("DELETE FROM push_subscriptions WHERE user_id = ?", userId);
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON push 状态 → SQLite 的导入（仅在 SQLite push 表均为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyPushImportResult {
  vapid: number;
  subscriptions: number;
  skipped: number;
}

/**
 * SQLite push 表均为空且 dataDir 下存在旧版 gateway-push-vapid.json /
 * gateway-push-subscriptions.json 时导入 VAPID 与订阅。
 * - VAPID 密钥原样保留，重启后不会重新生成；
 * - 订阅保留 id、时间戳、userAgent 与 endpoint 校验；
 * - 缺失文件不是错误；损坏 JSON 与旧版加载语义一致抛出可诊断错误。
 */
export function importLegacyPushJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacyPushImportResult | null {
  const { dataDir, db } = options;
  const vapidFile = path.join(dataDir, "gateway-push-vapid.json");
  const subscriptionsFile = path.join(dataDir, "gateway-push-subscriptions.json");
  const hasVapidFile = existsSync(vapidFile);
  const hasSubscriptionsFile = existsSync(subscriptionsFile);
  if (!hasVapidFile && !hasSubscriptionsFile) return null;

  new MigrationRunner(db, gatewayPushAuditMigrations).migrate();
  const vapidCount = Number(
    db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM push_vapid")?.count ?? 0,
  );
  const subscriptionCount = Number(
    db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM push_subscriptions")?.count ?? 0,
  );
  if (vapidCount > 0 || subscriptionCount > 0) return null;

  let vapidRaw: unknown;
  if (hasVapidFile) {
    try {
      vapidRaw = JSON.parse(readFileSync(vapidFile, "utf8")) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to read legacy gateway-push-vapid.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  let subscriptionsRaw: unknown;
  if (hasSubscriptionsFile) {
    try {
      subscriptionsRaw = JSON.parse(readFileSync(subscriptionsFile, "utf8")) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to read legacy gateway-push-subscriptions.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (hasSubscriptionsFile && !Array.isArray(subscriptionsRaw)) {
    throw new Error("Legacy gateway-push-subscriptions.json must be a JSON array");
  }

  const result: LegacyPushImportResult = { vapid: 0, subscriptions: 0, skipped: 0 };
  const now = Date.now();
  db.transaction(() => {
    if (hasVapidFile) {
      if (
        isRecord(vapidRaw) &&
        typeof vapidRaw.publicKey === "string" &&
        vapidRaw.publicKey &&
        typeof vapidRaw.privateKey === "string" &&
        vapidRaw.privateKey
      ) {
        const subject =
          typeof vapidRaw.subject === "string" && vapidRaw.subject
            ? vapidRaw.subject
            : vapidSubject(undefined);
        db.run(
          `INSERT OR IGNORE INTO push_vapid (id, public_key, private_key, subject, updated_at)
           VALUES (1, ?, ?, ?, ?)`,
          vapidRaw.publicKey,
          vapidRaw.privateKey,
          subject,
          isoFromMs(now),
        );
        result.vapid = 1;
      } else {
        result.skipped += 1;
      }
    }

    if (Array.isArray(subscriptionsRaw)) {
      for (const item of subscriptionsRaw) {
        if (!isRecord(item)) {
          result.skipped += 1;
          continue;
        }
        const normalized = normalizePushSubscription({ endpoint: item.endpoint, keys: item.keys });
        const userId = nonEmptyString(item.userId);
        if (!normalized || !userId) {
          result.skipped += 1;
          continue;
        }
        const id = nonEmptyString(item.id) ?? pushSubscriptionId(normalized.endpoint);
        const createdAt = parseTimestampMs(item.createdAt) ?? now;
        const lastUsedAt = parseTimestampMs(item.lastUsedAt) ?? createdAt;
        const userAgent =
          typeof item.userAgent === "string" && item.userAgent
            ? item.userAgent.slice(0, 200)
            : null;
        const changes = db.run(
          `INSERT OR IGNORE INTO push_subscriptions
             (endpoint, id, user_id, subscription_json, user_agent, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          normalized.endpoint,
          id,
          userId,
          JSON.stringify({
            endpoint: normalized.endpoint,
            keys: { p256dh: normalized.p256dh, auth: normalized.auth },
          }),
          userAgent,
          isoFromMs(createdAt),
          isoFromMs(lastUsedAt),
        ).changes;
        if (changes > 0) result.subscriptions += 1;
        else result.skipped += 1;
      }
    }
  });
  return result;
}
