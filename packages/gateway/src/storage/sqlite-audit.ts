/**
 * SQLite 版 GatewayAuditLog 运行时适配器。
 *
 * 与 JSON AuditLog 保持相同语义：记录字段截断/详情清洗、按最新优先返回列表、
 * 保留最近 maxEntries 条（超出裁剪最旧行）、按 action/actorUserId/targetId 过滤。
 * 详情只保留 string/number/boolean 并截断字符串，不持久化其它敏感结构。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AuditEntry, AuditInput } from "../audit.ts";
import type { GatewayLogger } from "../storage.ts";
import type { SqliteDatabase } from "./database.ts";
import { MigrationRunner } from "./migrations.ts";
import { gatewayPushAuditMigrations } from "./push-audit-migrations.ts";

export const DEFAULT_AUDIT_MAX_ENTRIES = 2000;

export interface SqliteAuditStoreOptions {
  maxEntries?: number;
  logger?: GatewayLogger;
}

export interface AuditListOptions {
  limit?: number;
  action?: string;
  actorUserId?: string;
  targetId?: string;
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

function sanitizeDetail(
  detail: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value === "string") out[key] = value.slice(0, 300);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveMaxEntries(value: number | undefined): number {
  const raw = value ?? Number(process.env.HL_GATEWAY_AUDIT_MAX_ENTRIES || DEFAULT_AUDIT_MAX_ENTRIES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_AUDIT_MAX_ENTRIES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

interface AuditRow {
  id: string;
  action: string;
  actor_user_id: string | null;
  actor_name: string | null;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  detail_json: string | null;
  created_at: string;
}

function parseDetailJson(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? sanitizeDetail(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function mapAuditRow(row: AuditRow): AuditEntry | null {
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.action !== "string") return null;
  const ts = parseTimestampMs(row.created_at);
  if (ts === null) return null;
  const detail = parseDetailJson(row.detail_json);
  return {
    id: row.id,
    ts,
    action: row.action,
    ...(typeof row.actor_user_id === "string" && row.actor_user_id
      ? { actorUserId: row.actor_user_id }
      : {}),
    ...(typeof row.actor_name === "string" && row.actor_name ? { actorName: row.actor_name } : {}),
    ...(typeof row.target_type === "string" && row.target_type
      ? { targetType: row.target_type }
      : {}),
    ...(typeof row.target_id === "string" && row.target_id ? { targetId: row.target_id } : {}),
    ...(typeof row.ip === "string" && row.ip ? { ip: row.ip } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

const AUDIT_COLUMNS =
  "id, action, actor_user_id, actor_name, target_type, target_id, ip, detail_json, created_at";

export class SqliteAuditStore {
  private readonly db: SqliteDatabase;
  private readonly logger?: GatewayLogger;
  readonly maxEntries: number;
  private schemaReady = false;

  constructor(db: SqliteDatabase, options: SqliteAuditStoreOptions = {}) {
    this.db = db;
    this.logger = options.logger;
    this.maxEntries = resolveMaxEntries(options.maxEntries);
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayPushAuditMigrations).migrate();
    this.schemaReady = true;
  }

  private trimToMaxEntries(): number {
    const result = this.db.run(
      `DELETE FROM audit_log
       WHERE rowid NOT IN (
         SELECT rowid FROM audit_log ORDER BY rowid DESC LIMIT ?
       )`,
      this.maxEntries,
    );
    return result.changes;
  }

  async load(): Promise<void> {
    this.ensureSchema();
    const trimmed = this.trimToMaxEntries();
    if (trimmed > 0) {
      this.logger?.({ event: "gateway.audit.trimmed", removed: trimmed });
    }
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  record(input: AuditInput): AuditEntry {
    this.ensureSchema();
    const detail = sanitizeDetail(input.detail);
    const entry: AuditEntry = {
      id: randomUUID(),
      ts: Date.now(),
      action: input.action.slice(0, 80),
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      ...(input.actorName ? { actorName: input.actorName.slice(0, 64) } : {}),
      ...(input.targetType ? { targetType: input.targetType.slice(0, 40) } : {}),
      ...(input.targetId ? { targetId: input.targetId.slice(0, 128) } : {}),
      ...(input.ip ? { ip: input.ip.slice(0, 80) } : {}),
      ...(detail ? { detail } : {}),
    };
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO audit_log (${AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entry.id,
        entry.action,
        entry.actorUserId ?? null,
        entry.actorName ?? null,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip ?? null,
        entry.detail ? JSON.stringify(entry.detail) : null,
        isoFromMs(entry.ts),
      );
      this.trimToMaxEntries();
    });
    return entry;
  }

  count(): number {
    this.ensureSchema();
    const row = this.db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM audit_log");
    return Number(row?.count ?? 0);
  }

  list(options: AuditListOptions = {}): AuditEntry[] {
    this.ensureSchema();
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.action) {
      clauses.push("action = ?");
      params.push(options.action);
    }
    if (options.actorUserId) {
      clauses.push("actor_user_id = ?");
      params.push(options.actorUserId);
    }
    if (options.targetId) {
      clauses.push("target_id = ?");
      params.push(options.targetId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.all<AuditRow>(
      `SELECT ${AUDIT_COLUMNS} FROM audit_log
       ${where}
       ORDER BY rowid DESC
       LIMIT ?`,
      ...params,
      limit,
    );
    const out: AuditEntry[] = [];
    for (const row of rows) {
      const entry = mapAuditRow(row);
      if (entry) out.push(entry);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON gateway-audit.json → SQLite 的导入（仅在 audit_log 为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyAuditImportResult {
  entries: number;
  skipped: number;
}

/**
 * audit_log 为空且 dataDir 下存在旧版 gateway-audit.json 时导入审计记录。
 * 同时兼容数组格式与 { entries: [...] } 格式，保留 id/时间戳/字段与数组顺序，
 * 超出 maxEntries 时保留数组末尾的最新记录。
 */
export function importLegacyAuditJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
  maxEntries?: number;
}): LegacyAuditImportResult | null {
  const { dataDir, db } = options;
  const file = path.join(dataDir, "gateway-audit.json");
  if (!existsSync(file)) return null;
  new MigrationRunner(db, gatewayPushAuditMigrations).migrate();
  const countRow = db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM audit_log");
  if (Number(countRow?.count ?? 0) > 0) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Failed to read legacy gateway-audit.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let entriesRaw: unknown[];
  if (Array.isArray(raw)) {
    entriesRaw = raw;
  } else if (isRecord(raw) && Array.isArray(raw.entries)) {
    entriesRaw = raw.entries;
  } else {
    throw new Error("Legacy gateway-audit.json must be a JSON array or { entries: [...] }");
  }

  const maxEntries = resolveMaxEntries(options.maxEntries);
  const result: LegacyAuditImportResult = { entries: 0, skipped: 0 };
  const now = Date.now();
  db.transaction(() => {
    for (const item of entriesRaw) {
      if (!isRecord(item)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(item.id);
      const action = typeof item.action === "string" ? item.action.slice(0, 80) : "";
      if (!id || !action) {
        result.skipped += 1;
        continue;
      }
      const ts = parseTimestampMs(item.ts) ?? now;
      const actorUserId = nonEmptyString(item.actorUserId);
      const actorName = nonEmptyString(item.actorName)?.slice(0, 64) ?? null;
      const targetType = nonEmptyString(item.targetType)?.slice(0, 40) ?? null;
      const targetId = nonEmptyString(item.targetId)?.slice(0, 128) ?? null;
      const ip = nonEmptyString(item.ip)?.slice(0, 80) ?? null;
      const detail = isRecord(item.detail) ? sanitizeDetail(item.detail) : undefined;
      const changes = db.run(
        `INSERT OR IGNORE INTO audit_log (${AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        action,
        actorUserId,
        actorName,
        targetType,
        targetId,
        ip,
        detail ? JSON.stringify(detail) : null,
        isoFromMs(ts),
      ).changes;
      if (changes > 0) result.entries += 1;
      else result.skipped += 1;
    }
    db.run(
      `DELETE FROM audit_log
       WHERE rowid NOT IN (
         SELECT rowid FROM audit_log ORDER BY rowid DESC LIMIT ?
       )`,
      maxEntries,
    );
  });
  return result;
}
