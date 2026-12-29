/**
 * SQLite 版 Gateway 账号/会话存储。
 *
 * 与 domain-auth 的 UserStore/SessionStore 对外语义保持一致：
 * - 用户名大小写不敏感、密码使用 @hl/domain-auth 的 scrypt 哈希工具；
 * - 会话 cookie 携带随机 token（64 位 hex），SQLite 只保存 sha256(token)；
 * - 会话按过期时间清理、按用户限制上限、支持滑动续期与撤销。
 *
 * 基线 schema 的 users 表缺少 salt / 失败次数 / 锁定截止列，这里通过新增的
 * 第 2 号增量迁移补齐（绝不修改基线迁移 1）。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Session, SessionRecord, User, UserRole } from "@hl/contracts";
import {
  DEFAULT_LOCKOUT,
  hashPassword,
  isLocked,
  nextLockUntil,
  verifyPassword,
  type LockoutPolicy,
} from "@hl/domain-auth";
import type { SqliteDatabase } from "./database.ts";
import { baselineMigrations, MigrationRunner, type Migration } from "./migrations.ts";

const DEFAULT_MAX_SESSIONS = 100;
const VALID_ROLES: readonly UserRole[] = ["owner", "admin", "member", "viewer"];

function nowIso(): string {
  return new Date().toISOString();
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function asText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function asNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isFinite(num) ? num : null;
}

function isValidRole(role: string): role is UserRole {
  return (VALID_ROLES as readonly string[]).includes(role);
}

/** 增量迁移 2：为 SQLite 账号存储补充盐值、登录失败计数与锁定截止列。 */
export const authRuntimeColumnsMigration: Migration = {
  version: 2,
  name: "auth_runtime_columns",
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE users ADD COLUMN salt TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN locked_until INTEGER;
    `);
  },
};

/** Gateway SQLite 完整迁移列表：基线 1 + 账号会话增量 2。 */
export const gatewayMigrations: readonly Migration[] = Object.freeze([
  ...baselineMigrations,
  authRuntimeColumnsMigration,
]);

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

interface AuthUserRow {
  id: string;
  username: string;
  role: string;
  password_hash: string;
  salt: string;
  created_at: string;
  updated_at: string;
  failed_attempts: number | bigint;
  locked_until: number | bigint | null;
}

const AUTH_USER_COLUMNS =
  "id, username, role, password_hash, salt, created_at, updated_at, failed_attempts, locked_until";

function toPublicUser(row: AuthUserRow): User {
  return {
    id: asText(row.id),
    name: asText(row.username),
    role: (isValidRole(asText(row.role)) ? asText(row.role) : "member") as UserRole,
  };
}

export interface SqliteAuthUserStoreOptions {
  lockout?: LockoutPolicy;
}

export class SqliteAuthUserStore {
  private readonly db: SqliteDatabase;
  private readonly lockout: LockoutPolicy;
  private schemaReady = false;

  constructor(db: SqliteDatabase, options: SqliteAuthUserStoreOptions = {}) {
    this.db = db;
    this.lockout = options.lockout ?? DEFAULT_LOCKOUT;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayMigrations).migrate();
    this.schemaReady = true;
  }

  async load(): Promise<void> {
    this.ensureSchema();
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  private byName(username: string): AuthUserRow | undefined {
    return this.db.get<AuthUserRow>(
      `SELECT ${AUTH_USER_COLUMNS} FROM users WHERE lower(username) = ?`,
      username.trim().toLowerCase(),
    );
  }

  private byId(userId: string): AuthUserRow | undefined {
    return this.db.get<AuthUserRow>(
      `SELECT ${AUTH_USER_COLUMNS} FROM users WHERE id = ?`,
      userId,
    );
  }

  hasOwner(): boolean {
    this.ensureSchema();
    const row = this.db.get<{ id: string }>(
      "SELECT id FROM users WHERE role = 'owner' LIMIT 1",
    );
    return Boolean(row);
  }

  async createUser(username: string, password: string, role: UserRole): Promise<User> {
    this.ensureSchema();
    if (!isValidRole(role)) throw new Error("invalid role: " + String(role));
    if (this.byName(username)) throw new Error("USER_EXISTS");
    const { salt, hash } = await hashPassword(password);
    const name = username.trim();
    const id = randomUUID();
    const now = nowIso();
    try {
      this.db.transaction(() => {
        if (this.byName(name)) throw new Error("USER_EXISTS");
        this.db.run(
          `INSERT INTO users (${AUTH_USER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          name,
          role,
          hash,
          salt,
          now,
          now,
          0,
          null,
        );
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/USER_EXISTS|UNIQUE/i.test(message)) throw new Error("USER_EXISTS");
      throw error;
    }
    return { id, name, role };
  }

  async authenticate(
    username: string,
    password: string,
  ): Promise<{ user: User | null; reason?: "LOCKED" | "BAD" }> {
    this.ensureSchema();
    const row = this.byName(username);
    if (!row) {
      // 用户不存在也执行一次 scrypt，避免时序泄露用户是否存在。
      await hashPassword(password);
      return { user: null, reason: "BAD" };
    }
    const lockedUntil = asNumberOrNull(row.locked_until) ?? undefined;
    if (isLocked(lockedUntil)) return { user: null, reason: "LOCKED" };
    const ok = await verifyPassword(password, asText(row.salt), asText(row.password_hash));
    if (!ok) {
      const nextAttempts = Math.max(0, Math.trunc(Number(row.failed_attempts ?? 0))) + 1;
      const nextLockedUntil = nextLockUntil(nextAttempts, this.lockout) ?? null;
      this.db.run(
        "UPDATE users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?",
        nextAttempts,
        nextLockedUntil,
        nowIso(),
        asText(row.id),
      );
      return { user: null, reason: nextLockedUntil ? "LOCKED" : "BAD" };
    }
    this.db.run(
      "UPDATE users SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?",
      nowIso(),
      asText(row.id),
    );
    return { user: toPublicUser(row) };
  }

  get(userId: string): User | undefined {
    this.ensureSchema();
    const row = this.byId(userId);
    return row ? toPublicUser(row) : undefined;
  }

  list(): User[] {
    this.ensureSchema();
    const rows = this.db.all<AuthUserRow>(
      `SELECT ${AUTH_USER_COLUMNS} FROM users ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(toPublicUser);
  }

  async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean> {
    this.ensureSchema();
    const row = this.byId(userId);
    if (!row) return false;
    if (!(await verifyPassword(oldPassword, asText(row.salt), asText(row.password_hash)))) {
      return false;
    }
    const { salt, hash } = await hashPassword(newPassword);
    const result = this.db.run(
      `UPDATE users
       SET salt = ?, password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ?
       WHERE id = ?`,
      salt,
      hash,
      nowIso(),
      userId,
    );
    return result.changes > 0;
  }

  async resetPassword(userId: string, newPassword: string): Promise<boolean> {
    this.ensureSchema();
    if (!this.byId(userId)) return false;
    const { salt, hash } = await hashPassword(newPassword);
    const result = this.db.run(
      `UPDATE users
       SET salt = ?, password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ?
       WHERE id = ?`,
      salt,
      hash,
      nowIso(),
      userId,
    );
    return result.changes > 0;
  }

  async setRole(userId: string, role: UserRole): Promise<boolean> {
    this.ensureSchema();
    if (!isValidRole(role)) return false;
    if (!this.byId(userId)) return false;
    const result = this.db.run(
      "UPDATE users SET role = ?, updated_at = ? WHERE id = ?",
      role,
      nowIso(),
      userId,
    );
    return result.changes > 0;
  }

  async deleteUser(userId: string): Promise<boolean> {
    this.ensureSchema();
    const row = this.byId(userId);
    if (!row || asText(row.role) === "owner") return false;
    const result = this.db.run("DELETE FROM users WHERE id = ?", userId);
    return result.changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface AuthSessionRow {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string | null;
  user_agent: string | null;
  revoked_at: string | null;
}

const AUTH_SESSION_COLUMNS =
  "token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, revoked_at";

export interface SqliteAuthSessionStoreOptions {
  maxSessions?: number;
}

export class SqliteAuthSessionStore {
  private readonly db: SqliteDatabase;
  private readonly maxSessions: number;
  private schemaReady = false;

  constructor(db: SqliteDatabase, options: SqliteAuthSessionStoreOptions = {}) {
    this.db = db;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayMigrations).migrate();
    this.schemaReady = true;
  }

  async load(): Promise<void> {
    this.ensureSchema();
    await this.pruneExpired();
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  private pruneExpired(nowMs: number = Date.now()): number {
    const result = this.db.run("DELETE FROM sessions WHERE expires_at <= ?", isoFromMs(nowMs));
    return result.changes;
  }

  /** 清理过期会话（供测试或维护任务直接调用）。 */
  async deleteExpired(now: number | string | Date = Date.now()): Promise<number> {
    this.ensureSchema();
    const ms =
      now instanceof Date
        ? now.getTime()
        : typeof now === "number"
          ? now
          : Date.parse(now);
    return this.pruneExpired(Number.isFinite(ms) ? ms : Date.now());
  }

  async create(userId: string, ttlMs: number): Promise<SessionRecord> {
    this.ensureSchema();
    const nowMs = Date.now();
    const expiresAtMs = nowMs + ttlMs;
    const token = randomBytes(32).toString("hex");
    const hash = tokenHash(token);
    const createdAt = isoFromMs(nowMs);
    const expiresAt = isoFromMs(expiresAtMs);
    this.db.transaction(() => {
      this.pruneExpired(nowMs);
      this.db.run(
        `INSERT INTO sessions (${AUTH_SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        hash,
        userId,
        createdAt,
        expiresAt,
        createdAt,
        null,
        null,
      );
      const own = this.db.all<{ token_hash: string }>(
        `SELECT token_hash FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY created_at ASC, token_hash ASC`,
        userId,
      );
      while (own.length > this.maxSessions) {
        const oldest = own.shift();
        if (oldest) this.db.run("DELETE FROM sessions WHERE token_hash = ?", oldest.token_hash);
      }
    });
    return {
      id: hash,
      token,
      userId,
      expiresAt: expiresAtMs,
      createdAt: nowMs,
    };
  }

  /** 按 cookie token 解析有效会话。 */
  resolve(token: string | undefined): Session | null {
    this.ensureSchema();
    if (!token) return null;
    const hash = tokenHash(token);
    const row = this.db.get<AuthSessionRow>(
      `SELECT ${AUTH_SESSION_COLUMNS} FROM sessions
       WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      hash,
      nowIso(),
    );
    if (!row) return null;
    const expiresAt = Date.parse(asText(row.expires_at));
    if (!Number.isFinite(expiresAt)) return null;
    return {
      id: asText(row.token_hash),
      userId: asText(row.user_id),
      expiresAt,
    };
  }

  async touch(
    token: string | undefined,
    ttlMs: number,
    minIntervalMs = 0,
  ): Promise<{ renewed: boolean; expiresAt: number } | null> {
    this.ensureSchema();
    if (!token || ttlMs <= 0) return null;
    const hash = tokenHash(token);
    const row = this.db.get<AuthSessionRow>(
      `SELECT ${AUTH_SESSION_COLUMNS} FROM sessions
       WHERE token_hash = ? AND revoked_at IS NULL`,
      hash,
    );
    if (!row) return null;
    const nowMs = Date.now();
    const currentExpiresAt = Date.parse(asText(row.expires_at));
    if (!Number.isFinite(currentExpiresAt) || currentExpiresAt <= nowMs) return null;
    const nextExpiresAt = nowMs + ttlMs;
    if (nextExpiresAt - currentExpiresAt < Math.max(0, minIntervalMs)) {
      return { renewed: false, expiresAt: currentExpiresAt };
    }
    this.db.run(
      "UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      isoFromMs(nextExpiresAt),
      nowIso(),
      hash,
    );
    return { renewed: true, expiresAt: nextExpiresAt };
  }

  /** 撤销单个会话（sessionId 为服务端会话标识，即 token_hash）。 */
  async revoke(sessionId: string): Promise<boolean> {
    this.ensureSchema();
    const result = this.db.run(
      "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      nowIso(),
      sessionId,
    );
    return result.changes > 0;
  }

  async revokeAllForUser(userId: string): Promise<number> {
    this.ensureSchema();
    const result = this.db.run(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      nowIso(),
      userId,
    );
    return result.changes;
  }

  /** 列出某用户当前有效会话（不含 token）。 */
  listForUser(userId: string): Session[] {
    this.ensureSchema();
    const rows = this.db.all<AuthSessionRow>(
      `SELECT ${AUTH_SESSION_COLUMNS} FROM sessions
       WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY created_at ASC, token_hash ASC`,
      userId,
      nowIso(),
    );
    const sessions: Session[] = [];
    for (const row of rows) {
      const expiresAt = Date.parse(asText(row.expires_at));
      if (!Number.isFinite(expiresAt)) continue;
      sessions.push({
        id: asText(row.token_hash),
        userId: asText(row.user_id),
        expiresAt,
      });
    }
    return sessions;
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON 账号/会话的自动导入（仅在 SQLite users 为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyAuthImportResult {
  users: number;
  sessions: number;
  skipped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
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

function readJsonFile(file: string): unknown | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

/**
 * SQLite 数据库为空且 dataDir 下存在旧版 domain-auth JSON 时，导入 users/sessions。
 * - 完整保留 salt、failedAttempts、lockedUntil，避免像通用基线导入那样丢失盐值导致无法登录；
 * - sessions.json 中的明文 token 以 sha256(token) 写入 token_hash，与登录 cookie 校验一致；
 * - users.json 存在但结构损坏时抛错（与 JSON 模式拒绝以空数据启动一致），避免静默丢账号。
 */
export function importLegacyAuthJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacyAuthImportResult | null {
  const { dataDir, db } = options;
  const usersFile = path.join(dataDir, "users.json");
  if (!existsSync(usersFile)) return null;
  new MigrationRunner(db, gatewayMigrations).migrate();
  const countRow = db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM users");
  if (Number(countRow?.count ?? 0) > 0) return null;

  let usersRaw: unknown;
  try {
    usersRaw = readJsonFile(usersFile);
  } catch (error) {
    throw new Error(
      `Failed to read legacy users.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(usersRaw)) {
    throw new Error("Legacy users.json must be a JSON array");
  }

  let sessionsRaw: unknown;
  try {
    sessionsRaw = readJsonFile(path.join(dataDir, "sessions.json"));
  } catch {
    // 旧会话损坏最多导致重新登录，不阻塞启动。
    sessionsRaw = undefined;
  }

  const result: LegacyAuthImportResult = { users: 0, sessions: 0, skipped: 0 };
  const knownUsers = new Set<string>();

  db.transaction(() => {
    for (const raw of usersRaw as unknown[]) {
      if (!isRecord(raw)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(raw.id);
      const username = nonEmptyString(raw.name) ?? nonEmptyString(raw.username);
      const passwordHash = nonEmptyString(raw.passwordHash) ?? nonEmptyString(raw.password_hash);
      if (!id || !username || !passwordHash) {
        result.skipped += 1;
        continue;
      }
      let salt = typeof raw.salt === "string" ? raw.salt : "";
      let hash = passwordHash;
      // 兼容已经写成 scrypt$<salt>$<hash> 的旧数据。
      if (!salt && hash.startsWith("scrypt$")) {
        const parts = hash.split("$");
        if (parts.length === 3 && parts[1] && parts[2]) {
          salt = parts[1];
          hash = parts[2];
        }
      }
      if (!salt) {
        // 没有盐值无法校验密码，不导入损坏的账号记录。
        result.skipped += 1;
        continue;
      }
      const roleText = nonEmptyString(raw.role) ?? "member";
      const role: UserRole = isValidRole(roleText) ? roleText : "member";
      const createdAtMs = parseTimestampMs(raw.createdAt) ?? parseTimestampMs(raw.created_at) ?? Date.now();
      const updatedAtMs = parseTimestampMs(raw.updatedAt) ?? parseTimestampMs(raw.updated_at) ?? createdAtMs;
      const failedAttempts =
        typeof raw.failedAttempts === "number" && Number.isFinite(raw.failedAttempts)
          ? Math.max(0, Math.trunc(raw.failedAttempts))
          : 0;
      const lockedUntil =
        typeof raw.lockedUntil === "number" && Number.isFinite(raw.lockedUntil)
          ? Math.trunc(raw.lockedUntil)
          : null;
      const inserted = db.run(
        `INSERT OR IGNORE INTO users
           (id, username, role, password_hash, salt, created_at, updated_at, failed_attempts, locked_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        username,
        role,
        hash,
        salt,
        isoFromMs(createdAtMs),
        isoFromMs(updatedAtMs),
        failedAttempts,
        lockedUntil,
      ).changes;
      if (inserted > 0) {
        result.users += 1;
        knownUsers.add(id);
      } else {
        result.skipped += 1;
      }
    }

    if (Array.isArray(sessionsRaw)) {
      for (const raw of sessionsRaw as unknown[]) {
        if (!isRecord(raw)) {
          result.skipped += 1;
          continue;
        }
        const userId = nonEmptyString(raw.userId) ?? nonEmptyString(raw.user_id);
        if (!userId || !knownUsers.has(userId)) {
          result.skipped += 1;
          continue;
        }
        const token = nonEmptyString(raw.token);
        const explicitHash = nonEmptyString(raw.tokenHash) ?? nonEmptyString(raw.token_hash);
        const hash = token ? tokenHash(token) : explicitHash;
        if (!hash) {
          result.skipped += 1;
          continue;
        }
        const expiresAtMs = parseTimestampMs(raw.expiresAt) ?? parseTimestampMs(raw.expires_at);
        if (expiresAtMs === null) {
          result.skipped += 1;
          continue;
        }
        const createdAtMs = parseTimestampMs(raw.createdAt) ?? parseTimestampMs(raw.created_at) ?? Date.now();
        const userAgent =
          typeof raw.userAgent === "string"
            ? raw.userAgent
            : typeof raw.user_agent === "string"
              ? raw.user_agent
              : null;
        const revokedAtMs =
          parseTimestampMs(raw.revokedAt) ?? parseTimestampMs(raw.revoked_at);
        const inserted = db.run(
          `INSERT OR IGNORE INTO sessions
             (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          hash,
          userId,
          isoFromMs(createdAtMs),
          isoFromMs(expiresAtMs),
          isoFromMs(createdAtMs),
          userAgent,
          revokedAtMs === null ? null : isoFromMs(revokedAtMs),
        ).changes;
        if (inserted > 0) result.sessions += 1;
        else result.skipped += 1;
      }
    }
  });

  return result;
}
