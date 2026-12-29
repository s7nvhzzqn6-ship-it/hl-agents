/**
 * Gateway JSON 状态文件 → SQLite 基线表导入器。
 *
 * 输入：dataDir 下的 users.json / sessions.json / gateway-hosts.json /
 *       gateway-social.json / gateway-dm.json / gateway-rooms.json（存在时才读取）。
 * 行为：
 * - 所有写入在一个事务中完成；dryRun 时事务整体回滚（不创建 schema、不写行）。
 * - 使用参数化 SQL + INSERT OR IGNORE，重复运行不会产生重复数据。
 * - 损坏/缺失文件不会清空任何已有数据：损坏文件记录到 report.errors 并跳过该文件。
 * - 不记录密码哈希、token、token 哈希或 host secret 等敏感值，logger 只收到计数。
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import type { SqliteDatabase } from "./database.ts";
import { MigrationRunner } from "./migrations.ts";

export type GatewayImportLogger = (event: Record<string, unknown>) => void;

export interface ImportGatewayJsonOptions {
  dataDir: string;
  db: SqliteDatabase;
  dryRun?: boolean;
  logger?: GatewayImportLogger;
}

export interface GatewayImportCounts {
  users: number;
  sessions: number;
  hosts: number;
  hostMembers: number;
  hostInvites: number;
  socialFriends: number;
  socialRequests: number;
  socialBlocks: number;
  friendGroups: number;
  dmConversations: number;
  dmMessages: number;
  dmReads: number;
  rooms: number;
}

export interface GatewayImportReport {
  dryRun: boolean;
  counts: GatewayImportCounts;
  /** reason -> number of skipped records / unsupported values */
  skipped: Record<string, number>;
  errors: string[];
}

export interface GatewayImportBackupResult {
  backupDir: string;
  /** JSON files copied into backupDir (basenames). */
  files: string[];
  /** Copied SQLite basename, or null when no existing database file was present. */
  sqliteBackup: string | null;
}

const JSON_SOURCES = {
  users: "users.json",
  sessions: "sessions.json",
  hosts: "gateway-hosts.json",
  social: "gateway-social.json",
  dm: "gateway-dm.json",
  rooms: "gateway-rooms.json",
} as const;

function emptyCounts(): GatewayImportCounts {
  return {
    users: 0,
    sessions: 0,
    hosts: 0,
    hostMembers: 0,
    hostInvites: 0,
    socialFriends: 0,
    socialRequests: 0,
    socialBlocks: 0,
    friendGroups: 0,
    dmConversations: 0,
    dmMessages: 0,
    dmReads: 0,
    rooms: 0,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "bigint") {
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      const date = new Date(numeric);
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function optionalTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === 0 || value === "") return null;
  return parseTimestamp(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface JsonSource {
  present: boolean;
  ok: boolean;
  data: unknown;
}

function readJsonSource(dataDir: string, fileName: string, errors: string[]): JsonSource {
  const file = path.join(dataDir, fileName);
  if (!existsSync(file)) return { present: false, ok: false, data: undefined };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    errors.push(`${fileName}: 读取失败: ${errorMessage(error)}`);
    return { present: true, ok: false, data: undefined };
  }
  try {
    return { present: true, ok: true, data: JSON.parse(text) as unknown };
  } catch (error) {
    errors.push(`${fileName}: JSON 解析失败: ${errorMessage(error)}`);
    return { present: true, ok: false, data: undefined };
  }
}

interface ImportContext {
  db: SqliteDatabase;
  report: GatewayImportReport;
  now: string;
  knownUsers: Set<string>;
  skip(reason: string, count?: number): void;
  write(context: string, fn: () => number): number;
}

function createContext(db: SqliteDatabase, report: GatewayImportReport): ImportContext {
  return {
    db,
    report,
    now: new Date().toISOString(),
    knownUsers: new Set<string>(),
    skip(reason: string, count = 1): void {
      if (count <= 0) return;
      report.skipped[reason] = (report.skipped[reason] ?? 0) + count;
    },
    write(context: string, fn: () => number): number {
      try {
        return fn();
      } catch (error) {
        // 只记录表名/序号与 SQLite 错误信息，不包含任何行数据或密钥。
        report.errors.push(`${context}: ${errorMessage(error)}`);
        return 0;
      }
    },
  };
}

function arrayField(
  source: Record<string, unknown>,
  key: string,
  fileName: string,
  errors: string[],
): unknown[] {
  const value = source[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`${fileName}: 字段 ${key} 应为数组`);
    return [];
  }
  return value;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function importUsers(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!Array.isArray(source.data)) {
    ctx.report.errors.push("users.json: 期望 JSON 数组");
    return;
  }
  const existing = ctx.db.all<{ id: string; username: string }>("SELECT id, username FROM users");
  const knownNames = new Set<string>();
  for (const row of existing) {
    const id = String(row.id);
    ctx.knownUsers.add(id);
    knownNames.add(String(row.username).toLowerCase());
  }

  for (let index = 0; index < source.data.length; index += 1) {
    const raw = source.data[index];
    if (!isRecord(raw)) {
      ctx.skip("users_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const username = nonEmptyString(raw.name) ?? nonEmptyString(raw.username);
    if (!id || !username) {
      ctx.skip("users_invalid");
      continue;
    }
    if (ctx.knownUsers.has(id) || knownNames.has(username.toLowerCase())) {
      ctx.skip("users_duplicate");
      continue;
    }
    const passwordHashValue = hasOwn(raw, "passwordHash") ? raw.passwordHash : raw.password_hash;
    if (typeof passwordHashValue !== "string") {
      ctx.skip("users_invalid");
      continue;
    }
    const role = nonEmptyString(raw.role) ?? "user";
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? createdAt;

    // Baseline users 表没有这些列；计数报告但不静默丢弃整行。
    if (typeof raw.salt === "string" && raw.salt) ctx.skip("users_salt_unsupported");
    if (typeof raw.failedAttempts === "number" && raw.failedAttempts !== 0) {
      ctx.skip("users_failedAttempts_unsupported");
    }
    if (raw.lockedUntil !== undefined && raw.lockedUntil !== null) {
      ctx.skip("users_lockedUntil_unsupported");
    }

    const changes = ctx.write(`users[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO users (id, username, role, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        username,
        role,
        passwordHashValue,
        createdAt,
        updatedAt,
      ).changes,
    );
    if (changes > 0) {
      ctx.report.counts.users += 1;
      ctx.knownUsers.add(id);
      knownNames.add(username.toLowerCase());
    } else {
      ctx.skip("users_duplicate");
    }
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function importSessions(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!Array.isArray(source.data)) {
    ctx.report.errors.push("sessions.json: 期望 JSON 数组");
    return;
  }
  for (let index = 0; index < source.data.length; index += 1) {
    const raw = source.data[index];
    if (!isRecord(raw)) {
      ctx.skip("sessions_invalid");
      continue;
    }
    const userId =
      nonEmptyString(raw.userId) ?? nonEmptyString(raw.user_id);
    const tokenHash =
      nonEmptyString(raw.tokenHash) ??
      nonEmptyString(raw.token_hash) ??
      (nonEmptyString(raw.token) ? sha256Hex(nonEmptyString(raw.token)!) : null);
    const expiresAt = parseTimestamp(raw.expiresAt) ?? parseTimestamp(raw.expires_at);
    if (!userId || !tokenHash || !expiresAt) {
      ctx.skip("sessions_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(userId)) {
      ctx.skip("sessions_orphan_user");
      continue;
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const lastSeenAt = optionalTimestamp(raw.lastSeenAt) ?? optionalTimestamp(raw.last_seen_at) ?? createdAt;
    const userAgent =
      typeof raw.userAgent === "string"
        ? raw.userAgent
        : typeof raw.user_agent === "string"
          ? raw.user_agent
          : null;
    const revokedAt = optionalTimestamp(raw.revokedAt) ?? optionalTimestamp(raw.revoked_at);

    const changes = ctx.write(`sessions[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO sessions
           (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        tokenHash,
        userId,
        createdAt,
        expiresAt,
        lastSeenAt,
        userAgent,
        revokedAt,
      ).changes,
    );
    if (changes > 0) ctx.report.counts.sessions += 1;
    else ctx.skip("sessions_duplicate");
  }
}

// ---------------------------------------------------------------------------
// Hosts / members / invites / homes
// ---------------------------------------------------------------------------

function importHosts(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!isRecord(source.data)) {
    ctx.report.errors.push("gateway-hosts.json: 期望 JSON 对象");
    return;
  }
  const counts = ctx.report.counts;
  const knownHosts = new Set<string>(
    ctx.db.all<{ id: string }>("SELECT id FROM hosts").map((row) => String(row.id)),
  );

  const hosts = arrayField(source.data, "hosts", "gateway-hosts.json", ctx.report.errors);
  for (let index = 0; index < hosts.length; index += 1) {
    const raw = hosts[index];
    if (!isRecord(raw)) {
      ctx.skip("hosts_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const ownerUserId = nonEmptyString(raw.ownerUserId) ?? nonEmptyString(raw.owner_user_id);
    const name = nonEmptyString(raw.name);
    if (!id || !ownerUserId || !name) {
      ctx.skip("hosts_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(ownerUserId)) {
      ctx.skip("hosts_orphan_owner");
      continue;
    }
    const platform = nonEmptyString(raw.platform) ?? "unknown";
    const version = optionalText(raw.version);
    const endpoint = optionalText(raw.endpoint);
    const secretHash = optionalText(raw.secretHash) ?? optionalText(raw.secret_hash);
    const desktopRaw = nonEmptyString(raw.desktopControlUserId) ?? nonEmptyString(raw.desktop_control_user_id);
    let desktopControlUserId: string | null = desktopRaw ?? ownerUserId;
    if (desktopRaw && !ctx.knownUsers.has(desktopRaw)) {
      desktopControlUserId = null;
      ctx.skip("hosts_orphan_desktop_user");
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const lastSeenAt = optionalTimestamp(raw.lastSeenAt) ?? optionalTimestamp(raw.last_seen_at);
    const lastHeartbeatAt = optionalTimestamp(raw.lastHeartbeatAt) ?? optionalTimestamp(raw.last_heartbeat_at);

    if (hasOwn(raw, "status")) ctx.skip("hosts_status_unsupported");
    if (hasOwn(raw, "bots")) ctx.skip("hosts_bots_unsupported");

    const changes = ctx.write(`hosts[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO hosts
           (id, owner_user_id, name, platform, version, endpoint, secret_hash,
            desktop_control_user_id, created_at, last_seen_at, last_heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        ownerUserId,
        name,
        platform,
        version,
        endpoint,
        secretHash,
        desktopControlUserId,
        createdAt,
        lastSeenAt,
        lastHeartbeatAt,
      ).changes,
    );
    if (changes > 0) {
      counts.hosts += 1;
      knownHosts.add(id);
    } else {
      ctx.skip("hosts_duplicate");
    }
  }

  const members = arrayField(source.data, "members", "gateway-hosts.json", ctx.report.errors);
  for (let index = 0; index < members.length; index += 1) {
    const raw = members[index];
    if (!isRecord(raw)) {
      ctx.skip("hostMembers_invalid");
      continue;
    }
    const hostId = nonEmptyString(raw.hostId) ?? nonEmptyString(raw.host_id);
    const userId = nonEmptyString(raw.userId) ?? nonEmptyString(raw.user_id);
    const role = nonEmptyString(raw.role);
    if (!hostId || !userId || !role) {
      ctx.skip("hostMembers_invalid");
      continue;
    }
    if (!knownHosts.has(hostId)) {
      ctx.skip("hostMembers_orphan_host");
      continue;
    }
    if (!ctx.knownUsers.has(userId)) {
      ctx.skip("hostMembers_orphan_user");
      continue;
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const changes = ctx.write(`host_members[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO host_members (host_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)`,
        hostId,
        userId,
        role,
        createdAt,
      ).changes,
    );
    if (changes > 0) counts.hostMembers += 1;
    else ctx.skip("hostMembers_duplicate");
  }

  const invites = arrayField(source.data, "invites", "gateway-hosts.json", ctx.report.errors);
  for (let index = 0; index < invites.length; index += 1) {
    const raw = invites[index];
    if (!isRecord(raw)) {
      ctx.skip("hostInvites_invalid");
      continue;
    }
    const tokenHash = nonEmptyString(raw.tokenHash) ?? nonEmptyString(raw.token_hash);
    const hostId = nonEmptyString(raw.hostId) ?? nonEmptyString(raw.host_id);
    const role = nonEmptyString(raw.role);
    const createdBy = nonEmptyString(raw.createdBy) ?? nonEmptyString(raw.created_by);
    const id = nonEmptyString(raw.id) ?? (tokenHash ? `inv-${tokenHash.slice(0, 16)}` : null);
    if (!id || !tokenHash || !hostId || !role || !createdBy) {
      ctx.skip("hostInvites_invalid");
      continue;
    }
    if (!knownHosts.has(hostId)) {
      ctx.skip("hostInvites_orphan_host");
      continue;
    }
    if (!ctx.knownUsers.has(createdBy)) {
      ctx.skip("hostInvites_orphan_creator");
      continue;
    }
    let usedBy = nonEmptyString(raw.usedBy) ?? nonEmptyString(raw.used_by);
    if (usedBy && !ctx.knownUsers.has(usedBy)) {
      usedBy = null;
      ctx.skip("hostInvites_orphan_usedBy");
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const expiresAt = optionalTimestamp(raw.expiresAt) ?? optionalTimestamp(raw.expires_at);
    const usedAt = optionalTimestamp(raw.usedAt) ?? optionalTimestamp(raw.used_at);
    const revokedAt = optionalTimestamp(raw.revokedAt) ?? optionalTimestamp(raw.revoked_at);

    const changes = ctx.write(`host_invites[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO host_invites
           (id, token_hash, host_id, role, created_by, created_at, expires_at, used_at, used_by, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        tokenHash,
        hostId,
        role,
        createdBy,
        createdAt,
        expiresAt,
        usedAt,
        usedBy,
        revokedAt,
      ).changes,
    );
    if (changes > 0) counts.hostInvites += 1;
    else ctx.skip("hostInvites_duplicate");
  }

  if (isRecord(source.data.homes)) {
    const homeEntries = Object.keys(source.data.homes).length;
    if (homeEntries > 0) ctx.skip("homes_unsupported", homeEntries);
  }
}

// ---------------------------------------------------------------------------
// Social: groups / friends / requests / blocks / contacts
// ---------------------------------------------------------------------------

function importSocial(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!isRecord(source.data)) {
    ctx.report.errors.push("gateway-social.json: 期望 JSON 对象");
    return;
  }
  const counts = ctx.report.counts;
  const data = source.data;

  const groups = arrayField(data, "groups", "gateway-social.json", ctx.report.errors);
  for (let index = 0; index < groups.length; index += 1) {
    const raw = groups[index];
    if (!isRecord(raw)) {
      ctx.skip("friendGroups_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const ownerUserId = nonEmptyString(raw.ownerUserId) ?? nonEmptyString(raw.owner_user_id) ?? nonEmptyString(raw.userId);
    const name = nonEmptyString(raw.name);
    if (!id || !ownerUserId || !name) {
      ctx.skip("friendGroups_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(ownerUserId)) {
      ctx.skip("friendGroups_orphan_user");
      continue;
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? createdAt;
    if (hasOwn(raw, "order")) ctx.skip("friendGroups_order_unsupported");

    const changes = ctx.write(`friend_groups[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO friend_groups (id, user_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        id,
        ownerUserId,
        name,
        createdAt,
        updatedAt,
      ).changes,
    );
    if (changes > 0) counts.friendGroups += 1;
    else ctx.skip("friendGroups_duplicate");
  }

  const requests = arrayField(data, "requests", "gateway-social.json", ctx.report.errors);
  for (let index = 0; index < requests.length; index += 1) {
    const raw = requests[index];
    if (!isRecord(raw)) {
      ctx.skip("socialRequests_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const fromUserId = nonEmptyString(raw.fromUserId) ?? nonEmptyString(raw.from_user_id);
    const toUserId = nonEmptyString(raw.toUserId) ?? nonEmptyString(raw.to_user_id);
    if (!id || !fromUserId || !toUserId || fromUserId === toUserId) {
      ctx.skip("socialRequests_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(fromUserId) || !ctx.knownUsers.has(toUserId)) {
      ctx.skip("socialRequests_orphan_user");
      continue;
    }
    const status = nonEmptyString(raw.status) ?? "pending";
    const message =
      typeof raw.message === "string" && raw.message.length > 0 ? raw.message : null;
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? createdAt;
    const respondedAt = status === "pending" ? null : updatedAt;

    const changes = ctx.write(`friend_requests[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO friend_requests
           (id, from_user_id, to_user_id, message, status, created_at, responded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        fromUserId,
        toUserId,
        message,
        status,
        createdAt,
        respondedAt,
      ).changes,
    );
    if (changes > 0) counts.socialRequests += 1;
    else ctx.skip("socialRequests_duplicate");
  }

  const blocks = arrayField(data, "blocks", "gateway-social.json", ctx.report.errors);
  for (let index = 0; index < blocks.length; index += 1) {
    const raw = blocks[index];
    if (!isRecord(raw)) {
      ctx.skip("socialBlocks_invalid");
      continue;
    }
    const blocker = nonEmptyString(raw.userId) ?? nonEmptyString(raw.user_id);
    const blocked =
      nonEmptyString(raw.blockedUserId) ?? nonEmptyString(raw.blocked_user_id) ?? nonEmptyString(raw.targetUserId);
    if (!blocker || !blocked || blocker === blocked) {
      ctx.skip("socialBlocks_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(blocker) || !ctx.knownUsers.has(blocked)) {
      ctx.skip("socialBlocks_orphan_user");
      continue;
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const changes = ctx.write(`blocks[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO blocks (blocker_user_id, blocked_user_id, created_at)
         VALUES (?, ?, ?)`,
        blocker,
        blocked,
        createdAt,
      ).changes,
    );
    if (changes > 0) counts.socialBlocks += 1;
    else ctx.skip("socialBlocks_duplicate");
  }

  // friendship 在 JSON 中是无向的一对；基线 friends 表是 (user_id, friend_user_id)
  // 的主键结构，因此写入对称的两行，contacts 再按方向更新 group_id / updated_at。
  const friendships = arrayField(data, "friendships", "gateway-social.json", ctx.report.errors);
  for (let index = 0; index < friendships.length; index += 1) {
    const raw = friendships[index];
    if (!isRecord(raw)) {
      ctx.skip("socialFriends_invalid");
      continue;
    }
    const userA = nonEmptyString(raw.userA) ?? nonEmptyString(raw.user_a);
    const userB = nonEmptyString(raw.userB) ?? nonEmptyString(raw.user_b);
    if (!userA || !userB || userA === userB) {
      ctx.skip("socialFriends_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(userA) || !ctx.knownUsers.has(userB)) {
      ctx.skip("socialFriends_orphan_user");
      continue;
    }
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? createdAt;
    const changes = ctx.write(`friends[${index}]`, () => {
      const first = ctx.db.run(
        `INSERT OR IGNORE INTO friends (user_id, friend_user_id, group_id, status, created_at, updated_at)
         VALUES (?, ?, NULL, 'accepted', ?, ?)`,
        userA,
        userB,
        createdAt,
        updatedAt,
      ).changes;
      const second = ctx.db.run(
        `INSERT OR IGNORE INTO friends (user_id, friend_user_id, group_id, status, created_at, updated_at)
         VALUES (?, ?, NULL, 'accepted', ?, ?)`,
        userB,
        userA,
        createdAt,
        updatedAt,
      ).changes;
      return first + second;
    });
    if (changes > 0) counts.socialFriends += 1;
    else ctx.skip("socialFriends_duplicate");
  }

  const contacts = arrayField(data, "contacts", "gateway-social.json", ctx.report.errors);
  for (let index = 0; index < contacts.length; index += 1) {
    const raw = contacts[index];
    if (!isRecord(raw)) {
      ctx.skip("socialContacts_invalid");
      continue;
    }
    const ownerUserId = nonEmptyString(raw.ownerUserId) ?? nonEmptyString(raw.owner_user_id);
    const friendUserId = nonEmptyString(raw.friendUserId) ?? nonEmptyString(raw.friend_user_id);
    if (!ownerUserId || !friendUserId || ownerUserId === friendUserId) {
      ctx.skip("socialContacts_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(ownerUserId) || !ctx.knownUsers.has(friendUserId)) {
      ctx.skip("socialContacts_orphan_user");
      continue;
    }
    if (typeof raw.remark === "string" && raw.remark.trim()) {
      ctx.skip("socialContacts_remark_unsupported");
    }
    if (hasOwn(raw, "pinned")) ctx.skip("socialContacts_pinned_unsupported");
    if (hasOwn(raw, "order")) ctx.skip("socialContacts_order_unsupported");

    let groupId = optionalText(raw.groupId) ?? optionalText(raw.group_id);
    if (groupId) {
      const ownedGroup = ctx.db.get<{ id: string }>(
        "SELECT id FROM friend_groups WHERE id = ? AND user_id = ?",
        groupId,
        ownerUserId,
      );
      if (!ownedGroup) {
        groupId = null;
        ctx.skip("socialContacts_orphan_group");
      }
    }
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? ctx.now;
    const changes = ctx.write(`friends.contact[${index}]`, () =>
      ctx.db.run(
        `UPDATE friends SET group_id = ?, updated_at = ? WHERE user_id = ? AND friend_user_id = ?`,
        groupId,
        updatedAt,
        ownerUserId,
        friendUserId,
      ).changes,
    );
    if (changes === 0) ctx.skip("socialContacts_missing_friendship");
  }

  const friendInvites = arrayField(data, "friendInvites", "gateway-social.json", ctx.report.errors);
  if (friendInvites.length > 0) ctx.skip("friendInvites_unsupported", friendInvites.length);
  if (isRecord(data.privacy)) {
    const entries = Object.keys(data.privacy).length;
    if (entries > 0) ctx.skip("socialPrivacy_unsupported", entries);
  }
}

// ---------------------------------------------------------------------------
// Direct messages
// ---------------------------------------------------------------------------

function importDm(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!isRecord(source.data)) {
    ctx.report.errors.push("gateway-dm.json: 期望 JSON 对象");
    return;
  }
  const counts = ctx.report.counts;
  const data = source.data;
  const knownConversations = new Set<string>(
    ctx.db
      .all<{ id: string }>("SELECT id FROM dm_conversations")
      .map((row) => String(row.id)),
  );

  const conversations = arrayField(data, "conversations", "gateway-dm.json", ctx.report.errors);
  for (let index = 0; index < conversations.length; index += 1) {
    const raw = conversations[index];
    if (!isRecord(raw)) {
      ctx.skip("dmConversations_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const rawA = nonEmptyString(raw.userA) ?? nonEmptyString(raw.user_a);
    const rawB = nonEmptyString(raw.userB) ?? nonEmptyString(raw.user_b);
    if (!id || !rawA || !rawB || rawA === rawB) {
      ctx.skip("dmConversations_invalid");
      continue;
    }
    if (!ctx.knownUsers.has(rawA) || !ctx.knownUsers.has(rawB)) {
      ctx.skip("dmConversations_orphan_user");
      continue;
    }
    const [userA, userB] = rawA < rawB ? [rawA, rawB] : [rawB, rawA];
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;
    const updatedAt = parseTimestamp(raw.updatedAt) ?? parseTimestamp(raw.updated_at) ?? createdAt;
    if (isRecord(raw.prefs) && Object.keys(raw.prefs).length > 0) {
      ctx.skip("dmConversations_prefs_unsupported");
    }
    const changes = ctx.write(`dm_conversations[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO dm_conversations (id, user_a, user_b, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        id,
        userA,
        userB,
        createdAt,
        updatedAt,
      ).changes,
    );
    if (changes > 0) {
      counts.dmConversations += 1;
      knownConversations.add(id);
    } else {
      ctx.skip("dmConversations_duplicate");
    }
  }

  const messages = arrayField(data, "messages", "gateway-dm.json", ctx.report.errors);
  for (let index = 0; index < messages.length; index += 1) {
    const raw = messages[index];
    if (!isRecord(raw)) {
      ctx.skip("dmMessages_invalid");
      continue;
    }
    const id = nonEmptyString(raw.id);
    const conversationId =
      nonEmptyString(raw.conversationId) ?? nonEmptyString(raw.conversation_id);
    const senderType = nonEmptyString(raw.senderType) ?? nonEmptyString(raw.sender_type);
    const content =
      typeof raw.content === "string" && raw.content.trim() ? raw.content : null;
    if (!id || !conversationId || !senderType || content === null) {
      ctx.skip("dmMessages_invalid");
      continue;
    }
    if (!knownConversations.has(conversationId)) {
      ctx.skip("dmMessages_orphan_conversation");
      continue;
    }
    let senderUserId = nonEmptyString(raw.senderUserId) ?? nonEmptyString(raw.sender_user_id);
    if (senderUserId && !ctx.knownUsers.has(senderUserId)) {
      senderUserId = null;
      ctx.skip("dmMessages_orphan_user");
    }
    let onBehalfOfUserId =
      nonEmptyString(raw.onBehalfOfUserId) ?? nonEmptyString(raw.on_behalf_of_user_id);
    if (onBehalfOfUserId && !ctx.knownUsers.has(onBehalfOfUserId)) {
      onBehalfOfUserId = null;
      ctx.skip("dmMessages_orphan_user");
    }
    const senderBotId = optionalText(raw.senderBotId) ?? optionalText(raw.sender_bot_id);
    const clientMessageId = optionalText(raw.clientMessageId) ?? optionalText(raw.client_message_id);
    const createdAt = parseTimestamp(raw.createdAt) ?? parseTimestamp(raw.created_at) ?? ctx.now;

    const changes = ctx.write(`dm_messages[${index}]`, () =>
      ctx.db.run(
        `INSERT OR IGNORE INTO dm_messages
           (id, conversation_id, sender_type, sender_user_id, sender_bot_id,
            on_behalf_of_user_id, content, client_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        conversationId,
        senderType,
        senderUserId,
        senderBotId,
        onBehalfOfUserId,
        content,
        clientMessageId,
        createdAt,
      ).changes,
    );
    if (changes > 0) counts.dmMessages += 1;
    else ctx.skip("dmMessages_duplicate");
  }

  if (data.reads !== undefined && data.reads !== null) {
    if (!isRecord(data.reads)) {
      ctx.report.errors.push("gateway-dm.json: 字段 reads 应为对象");
      return;
    }
    for (const [conversationId, perUser] of Object.entries(data.reads)) {
      if (!isRecord(perUser)) {
        ctx.skip("dmReads_invalid");
        continue;
      }
      for (const [userId, raw] of Object.entries(perUser)) {
        if (!isRecord(raw)) {
          ctx.skip("dmReads_invalid");
          continue;
        }
        if (!knownConversations.has(conversationId)) {
          ctx.skip("dmReads_orphan_conversation");
          continue;
        }
        if (!ctx.knownUsers.has(userId)) {
          ctx.skip("dmReads_orphan_user");
          continue;
        }
        const lastReadMessageId =
          optionalText(raw.lastReadMessageId) ?? optionalText(raw.last_read_message_id);
        const readAt = parseTimestamp(raw.readAt) ?? parseTimestamp(raw.read_at) ?? ctx.now;
        const changes = ctx.write(`dm_reads[${conversationId}]`, () =>
          ctx.db.run(
            `INSERT OR IGNORE INTO dm_reads (conversation_id, user_id, last_read_message_id, read_at)
             VALUES (?, ?, ?, ?)`,
            conversationId,
            userId,
            lastReadMessageId,
            readAt,
          ).changes,
        );
        if (changes > 0) counts.dmReads += 1;
        else ctx.skip("dmReads_duplicate");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Rooms (baseline schema has no room tables — report as unsupported)
// ---------------------------------------------------------------------------

function reportRooms(ctx: ImportContext, source: JsonSource): void {
  if (!source.present || !source.ok) return;
  if (!isRecord(source.data)) {
    ctx.report.errors.push("gateway-rooms.json: 期望 JSON 对象");
    return;
  }
  const rooms = Array.isArray(source.data.rooms) ? source.data.rooms.length : 0;
  const invites = Array.isArray(source.data.invites) ? source.data.invites.length : 0;
  if (rooms > 0) ctx.skip("rooms_unsupported", rooms);
  if (invites > 0) ctx.skip("roomInvites_unsupported", invites);
}

// ---------------------------------------------------------------------------
// Public import entry point
// ---------------------------------------------------------------------------

export function importGatewayJsonToSqlite(options: ImportGatewayJsonOptions): GatewayImportReport {
  const { dataDir, db } = options;
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("importGatewayJsonToSqlite requires a dataDir");
  }
  if (!db) {
    throw new Error("importGatewayJsonToSqlite requires a SqliteDatabase instance");
  }
  const dryRun = options.dryRun === true;
  const logger = options.logger;
  const report: GatewayImportReport = {
    dryRun,
    counts: emptyCounts(),
    skipped: {},
    errors: [],
  };
  logger?.({ event: "gateway.import.start", dryRun });

  // 先读取所有 JSON（只读，不修改/隔离源文件）；缺失文件不是错误。
  const sources = {
    users: readJsonSource(dataDir, JSON_SOURCES.users, report.errors),
    sessions: readJsonSource(dataDir, JSON_SOURCES.sessions, report.errors),
    hosts: readJsonSource(dataDir, JSON_SOURCES.hosts, report.errors),
    social: readJsonSource(dataDir, JSON_SOURCES.social, report.errors),
    dm: readJsonSource(dataDir, JSON_SOURCES.dm, report.errors),
    rooms: readJsonSource(dataDir, JSON_SOURCES.rooms, report.errors),
  };

  const apply = (): void => {
    const applied = new MigrationRunner(db).migrate();
    logger?.({ event: "gateway.import.migrated", applied: applied.length });
    const ctx = createContext(db, report);
    importUsers(ctx, sources.users);
    importSessions(ctx, sources.sessions);
    importHosts(ctx, sources.hosts);
    importSocial(ctx, sources.social);
    importDm(ctx, sources.dm);
    reportRooms(ctx, sources.rooms);
  };

  try {
    if (dryRun) {
      const rollback = Symbol("gateway-import-dry-run-rollback");
      try {
        db.transaction(() => {
          apply();
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    } else {
      db.transaction(() => {
        apply();
      });
    }
  } catch (error) {
    // 事务失败已整体回滚：清空“已导入”计数，保留 skipped/errors 便于排查。
    report.counts = emptyCounts();
    report.errors.push(`数据库事务失败: ${errorMessage(error)}`);
  }

  logger?.({
    event: "gateway.import.done",
    dryRun,
    counts: { ...report.counts },
    skippedReasons: Object.keys(report.skipped).length,
    errors: report.errors.length,
  });
  return report;
}

// ---------------------------------------------------------------------------
// Backup helper (used by scripts/migrate-gateway-storage.mjs --backup)
// ---------------------------------------------------------------------------

/**
 * 将 dataDir 下所有 JSON 文件（只读复制）与已存在的 SQLite（含 -wal/-shm）复制到
 * `<dataDir>/backups/pre-sqlite-<timestamp>/`。返回备份目录和复制清单。
 */
export function backupGatewayJsonFiles(options: {
  dataDir: string;
  dbPath?: string;
  now?: Date;
}): GatewayImportBackupResult {
  const dataDir = options.dataDir;
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("backupGatewayJsonFiles requires a dataDir");
  }
  const timestamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(dataDir, "backups", `pre-sqlite-${timestamp}`);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const files: string[] = [];
  for (const name of readdirSync(dataDir)) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    const source = path.join(dataDir, name);
    let info;
    try {
      info = statSync(source);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    copyFileSync(source, path.join(backupDir, name));
    files.push(name);
  }

  let sqliteBackup: string | null = null;
  if (options.dbPath && existsSync(options.dbPath)) {
    const base = path.basename(options.dbPath);
    try {
      const info = statSync(options.dbPath);
      if (info.isFile()) {
        copyFileSync(options.dbPath, path.join(backupDir, base));
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${options.dbPath}${suffix}`;
          if (existsSync(sidecar)) copyFileSync(sidecar, path.join(backupDir, `${base}${suffix}`));
        }
        sqliteBackup = base;
      }
    } catch {
      sqliteBackup = null;
    }
  }

  return { backupDir, files: files.sort(), sqliteBackup };
}
