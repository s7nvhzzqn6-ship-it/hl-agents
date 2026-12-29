/**
 * Gateway 管理员审计日志：记录登录、改密、用户管理、Host 凭证/成员变更等安全相关动作。
 * 持久化到 dataDir/gateway-audit.json（保留最近 N 条）或注入的 SQLite 数据库，
 * 可通过 /api/admin/audit 查询。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { SqliteDatabase } from "./storage/database.ts";
import { SqliteAuditStore, type AuditListOptions } from "./storage/sqlite-audit.ts";
import { JsonPersistQueue, loadJsonState, type GatewayLogger } from "./storage.ts";

export interface AuditEntry {
  id: string;
  ts: number;
  action: string;
  actorUserId?: string;
  actorName?: string;
  targetType?: string;
  targetId?: string;
  ip?: string;
  detail?: Record<string, string | number | boolean>;
}

export interface AuditInput {
  action: string;
  actorUserId?: string;
  actorName?: string;
  targetType?: string;
  targetId?: string;
  ip?: string;
  detail?: Record<string, string | number | boolean>;
}

/** GatewayAuditLog 可选 SQLite 运行时配置；未提供 database 时保持 JSON 文件存储。 */
export interface GatewayAuditLogOptions {
  database?: SqliteDatabase;
  logger?: GatewayLogger;
  maxEntries?: number;
}

interface AuditState {
  entries: AuditEntry[];
}

function resolveMaxEntries(value: number | undefined): number {
  const parsed = value ?? Number(process.env.HL_GATEWAY_AUDIT_MAX_ENTRIES || 2000);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 2000;
}

function sanitizeDetail(detail: Record<string, unknown> | undefined): Record<string, string | number | boolean> | undefined {
  if (!detail) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value === "string") out[key] = value.slice(0, 300);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class GatewayAuditLog {
  private readonly file: string;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: GatewayLogger;
  private readonly maxEntries: number;
  private readonly sqlite?: SqliteAuditStore;
  private entries: AuditEntry[] = [];
  private persistTimer: NodeJS.Timeout | null = null;
  private scheduled: Promise<void> | null = null;
  private waiters: Array<() => void> = [];

  constructor(
    dataDir: string,
    loggerOrOptions?: GatewayLogger | GatewayAuditLogOptions | SqliteDatabase,
    maybeOptions: GatewayAuditLogOptions | SqliteDatabase | GatewayLogger = {},
  ) {
    let logger: GatewayLogger | undefined;
    let options: GatewayAuditLogOptions = {};
    const consume = (
      value: GatewayLogger | GatewayAuditLogOptions | SqliteDatabase | undefined,
    ): void => {
      if (!value) return;
      if (typeof value === "function") {
        logger = value;
        return;
      }
      if (value instanceof SqliteDatabase) {
        options = { ...options, database: value };
        return;
      }
      if (typeof value === "object") {
        const { logger: optionLogger, ...rest } = value as GatewayAuditLogOptions;
        if (typeof optionLogger === "function") logger = optionLogger;
        options = { ...options, ...rest };
      }
    };
    consume(loggerOrOptions);
    consume(maybeOptions);

    this.file = path.join(dataDir, "gateway-audit.json");
    this.writer = new JsonPersistQueue(this.file, logger);
    this.logger = logger;
    this.maxEntries = resolveMaxEntries(options.maxEntries);
    if (options.database) {
      this.sqlite = new SqliteAuditStore(options.database, {
        maxEntries: this.maxEntries,
        ...(logger ? { logger } : {}),
      });
    }
  }

  async load(): Promise<void> {
    if (this.sqlite) return this.sqlite.load();
    const loaded = await loadJsonState<AuditState>(
      this.file,
      (raw) => {
        if (Array.isArray(raw)) {
          return { entries: raw.filter((entry): entry is AuditEntry => Boolean(entry && typeof entry === "object")) };
        }
        if (!raw || typeof raw !== "object") return null;
        const data = (raw as Partial<AuditState>).entries;
        return Array.isArray(data)
          ? { entries: data.filter((entry): entry is AuditEntry => Boolean(entry && typeof entry === "object")) }
          : null;
      },
      { logger: this.logger },
    );
    this.entries = loaded.data?.entries ?? [];
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }

  async record(input: AuditInput): Promise<void> {
    if (this.sqlite) {
      this.sqlite.record(input);
      return;
    }
    const entry: AuditEntry = {
      id: randomUUID(),
      ts: Date.now(),
      action: input.action.slice(0, 80),
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      ...(input.actorName ? { actorName: input.actorName.slice(0, 64) } : {}),
      ...(input.targetType ? { targetType: input.targetType.slice(0, 40) } : {}),
      ...(input.targetId ? { targetId: input.targetId.slice(0, 128) } : {}),
      ...(input.ip ? { ip: input.ip.slice(0, 80) } : {}),
      ...(sanitizeDetail(input.detail) ? { detail: sanitizeDetail(input.detail) } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
    await this.schedulePersist();
  }

  /** 合并短时间内的多条审计写入：50ms 窗口内的记录共用一次全量落盘，避免每次登录都重写整份文件 */
  private schedulePersist(): Promise<void> {
    if (this.scheduled) return this.scheduled;
    this.scheduled = new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      if (this.persistTimer) return;
      this.persistTimer = setTimeout(() => {
        this.persistTimer = null;
        void this.flushScheduled();
      }, 50);
      this.persistTimer.unref?.();
    });
    return this.scheduled;
  }

  private async flushScheduled(): Promise<void> {
    const waiters = this.waiters.splice(0);
    this.scheduled = null;
    try {
      await this.persist();
    } finally {
      for (const resolve of waiters) resolve();
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.writer.persist({ entries: this.entries });
    } catch (error) {
      this.logger?.({ event: "gateway.audit.persist_failed", error: String(error) });
    }
  }

  count(): number {
    if (this.sqlite) return this.sqlite.count();
    return this.entries.length;
  }

  async flush(): Promise<void> {
    if (this.sqlite) return this.sqlite.flush();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.scheduled) await this.flushScheduled();
    await this.writer.flush();
  }

  list(options: AuditListOptions = {}): AuditEntry[] {
    if (this.sqlite) return this.sqlite.list(options);
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const out: AuditEntry[] = [];
    for (let index = this.entries.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const entry = this.entries[index]!;
      if (options.action && entry.action !== options.action) continue;
      if (options.actorUserId && entry.actorUserId !== options.actorUserId) continue;
      if (options.targetId && entry.targetId !== options.targetId) continue;
      out.push(entry);
    }
    return out;
  }
}
