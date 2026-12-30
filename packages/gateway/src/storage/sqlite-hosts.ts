/**
 * SQLite 版 HostStore 运行时适配器。
 *
 * 与 JSON HostStore 保持相同的公开语义（主机注册、成员/邀请、主电脑映射、
 * 桌面控制用户、心跳/在线状态、凭证轮换/吊销、清理等），但数据落在基线
 * hosts / host_members / host_invites 表以及迁移 3 新增的 hosts 列和
 * host_homes 表中。不保存明文 hostSecret / invite token，只保存 sha256 哈希。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  GatewayHostView,
  HostBotSummary,
  HostInviteSummary,
  HostInviteView,
  HostMemberRole,
  HostTransportCapabilityView,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayAccounts } from "../accounts.ts";
import type { SqliteDatabase } from "./database.ts";
import { gatewayHostMigrations } from "./host-migrations.ts";
import { MigrationRunner } from "./migrations.ts";

/** Host 正常心跳间隔约 10s；超过该阈值（同时兼容旧版 30s 心跳）未收到心跳即判离线 */
export const HOST_HEARTBEAT_TIMEOUT_MS = 45_000;

export function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isHostRole(value: unknown): value is HostMemberRole {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer";
}

export const ROLE_RANK: Record<HostMemberRole, number> = {
  owner: 0,
  admin: 1,
  member: 2,
  viewer: 3,
};

export function sanitizeBots(value: unknown): HostBotSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: HostBotSummary[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim() || typeof record.name !== "string") continue;
    out.push({
      id: record.id.trim().slice(0, 128),
      name: record.name.trim().slice(0, 80),
      ...(record.primary === true ? { primary: true } : {}),
      ...(typeof record.group === "string" && record.group.trim()
        ? { group: record.group.trim().slice(0, 60) }
        : {}),
      ...(typeof record.phase === "string" ? { phase: record.phase.slice(0, 32) } : {}),
    });
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * 清洗 Host 心跳上报的传输能力摘要。
 * 接受 `{ transport: { versions, p2p }, channels? }`（Host 现有心跳格式），
 * 也兼容已扁平化的 `{ versions, p2p, channels? }`；字段非法时返回 undefined 保留上次值。
 */
export function sanitizeHostTransportCapability(
  value: unknown,
): HostTransportCapabilityView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawTransport =
    record.transport && typeof record.transport === "object" && !Array.isArray(record.transport)
      ? (record.transport as Record<string, unknown>)
      : record;
  if (!Array.isArray(rawTransport.versions) || typeof rawTransport.p2p !== "boolean") {
    return undefined;
  }
  const versions = [
    ...new Set(
      rawTransport.versions
        .map((item) => (typeof item === "number" ? item : Number(item)))
        .filter((item) => Number.isInteger(item) && item >= 1 && item <= 100),
    ),
  ].slice(0, 16);
  const rawChannels = Array.isArray(record.channels)
    ? record.channels
    : Array.isArray(rawTransport.channels)
      ? rawTransport.channels
      : [];
  const channels = [
    ...new Set(
      rawChannels.filter((item): item is string => typeof item === "string" && item.trim().length > 0),
    ),
  ].slice(0, 16);
  return {
    versions,
    p2p: rawTransport.p2p,
    ...(channels.length > 0 ? { channels } : {}),
  };
}

export interface HostRecord {
  id: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version?: string;
  endpoint?: string;
  status: "online" | "offline";
  desktopControlUserId: string;
  secretHash: string;
  /** 最近心跳上报的 Bot 摘要（只用于 Gateway 概览/日常门户展示） */
  bots?: HostBotSummary[];
  createdAt: number;
  lastSeenAt?: number;
  /** 最近一次 HTTP 心跳或隧道建连时间；超过阈值未刷新即视为离线 */
  lastHeartbeatAt?: number;
}

export interface HostMemberRecord {
  hostId: string;
  userId: string;
  role: HostMemberRole;
  createdAt: number;
}

export interface HostInviteRecord {
  id: string;
  tokenHash: string;
  hostId: string;
  role: Exclude<HostMemberRole, "owner">;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  usedBy?: string;
  revokedAt?: number;
}

export interface SqliteHostStoreOptions {
  /** 每个账号最多拥有的 Host 数；未提供时不限制（保持 JSON HostStore 默认语义）。 */
  maxHostsPerUser?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_INVITE_TTL_MS = 14 * DAY_MS;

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

function optionalTimestampMs(value: unknown): number | undefined {
  const parsed = parseTimestampMs(value);
  return parsed === null ? undefined : parsed;
}

function parseBotsJson(value: unknown): HostBotSummary[] | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? sanitizeBots(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function hostHeartbeatTimestamp(host: HostRecord): number | undefined {
  const value = host.lastHeartbeatAt ?? host.lastSeenAt;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface HostRow {
  id: string;
  owner_user_id: string;
  name: string;
  platform: string;
  version: string | null;
  endpoint: string | null;
  secret_hash: string | null;
  desktop_control_user_id: string | null;
  created_at: string;
  last_seen_at: string | null;
  last_heartbeat_at: string | null;
  status: string | null;
  bots_json: string | null;
}

interface HostMemberRow {
  host_id: string;
  user_id: string;
  role: string;
  created_at: string;
}

interface HostInviteRow {
  id: string;
  token_hash: string;
  host_id: string;
  role: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  used_at: string | null;
  used_by: string | null;
  revoked_at: string | null;
}

const HOST_COLUMNS =
  "id, owner_user_id, name, platform, version, endpoint, secret_hash, desktop_control_user_id, created_at, last_seen_at, last_heartbeat_at, status, bots_json";
const HOST_MEMBER_COLUMNS = "host_id, user_id, role, created_at";
const HOST_INVITE_COLUMNS =
  "id, token_hash, host_id, role, created_by, created_at, expires_at, used_at, used_by, revoked_at";

function mapHostRow(row: HostRow): HostRecord {
  const createdAt = optionalTimestampMs(row.created_at) ?? Date.now();
  const lastSeenAt = optionalTimestampMs(row.last_seen_at);
  const lastHeartbeatAt = optionalTimestampMs(row.last_heartbeat_at);
  const bots = parseBotsJson(row.bots_json);
  return {
    id: String(row.id),
    ownerUserId: String(row.owner_user_id),
    name: String(row.name),
    platform: String(row.platform),
    ...(row.version !== null && row.version !== undefined ? { version: String(row.version) } : {}),
    ...(row.endpoint !== null && row.endpoint !== undefined ? { endpoint: String(row.endpoint) } : {}),
    status: row.status === "offline" ? "offline" : "online",
    desktopControlUserId: row.desktop_control_user_id
      ? String(row.desktop_control_user_id)
      : String(row.owner_user_id),
    secretHash: row.secret_hash ? String(row.secret_hash) : "",
    ...(bots !== undefined ? { bots } : {}),
    createdAt,
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    ...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
  };
}

function mapHostMemberRow(row: HostMemberRow): HostMemberRecord {
  return {
    hostId: String(row.host_id),
    userId: String(row.user_id),
    role: row.role as HostMemberRole,
    createdAt: optionalTimestampMs(row.created_at) ?? 0,
  };
}

function mapHostInviteRow(row: HostInviteRow): HostInviteRecord {
  const createdAt = optionalTimestampMs(row.created_at) ?? 0;
  const expiresAt = optionalTimestampMs(row.expires_at) ?? 0;
  const usedAt = optionalTimestampMs(row.used_at);
  const revokedAt = optionalTimestampMs(row.revoked_at);
  return {
    id: String(row.id),
    tokenHash: String(row.token_hash),
    hostId: String(row.host_id),
    role: row.role as Exclude<HostMemberRole, "owner">,
    createdBy: String(row.created_by),
    createdAt,
    expiresAt,
    ...(usedAt !== undefined ? { usedAt } : {}),
    ...(row.used_by ? { usedBy: String(row.used_by) } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
}

function normalizeMaxHosts(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

export class SqliteHostStore {
  private readonly db: SqliteDatabase;
  private readonly accounts: GatewayAccounts;
  private readonly maxHostsPerUser?: number;
  private schemaReady = false;

  constructor(db: SqliteDatabase, accounts: GatewayAccounts, options: SqliteHostStoreOptions = {}) {
    this.db = db;
    this.accounts = accounts;
    this.maxHostsPerUser = normalizeMaxHosts(options.maxHostsPerUser);
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayHostMigrations).migrate();
    this.schemaReady = true;
  }

  async load(): Promise<void> {
    this.ensureSchema();
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  private getHostRow(hostId: string): HostRow | undefined {
    return this.db.get<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts WHERE id = ?`, hostId);
  }

  private getHost(hostId: string): HostRecord | undefined {
    const row = this.getHostRow(hostId);
    return row ? mapHostRow(row) : undefined;
  }

  private getMember(hostId: string, userId: string): HostMemberRecord | undefined {
    const row = this.db.get<HostMemberRow>(
      `SELECT ${HOST_MEMBER_COLUMNS} FROM host_members WHERE host_id = ? AND user_id = ?`,
      hostId,
      userId,
    );
    return row ? mapHostMemberRow(row) : undefined;
  }

  private requireMember(
    hostId: string,
    userId: string,
    minRole: HostMemberRole = "viewer",
  ): HostMemberRecord {
    const host = this.db.get<{ id: string }>("SELECT id FROM hosts WHERE id = ?", hostId);
    if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    const member = this.getMember(hostId, userId);
    if (!member) throw new HttpError(403, "FORBIDDEN", "不是该主机成员");
    if (ROLE_RANK[member.role] > ROLE_RANK[minRole]) {
      throw new HttpError(403, "FORBIDDEN", "权限不足");
    }
    return member;
  }

  private rawHome(userId: string): string | undefined {
    const row = this.db.get<{ host_id: string }>(
      "SELECT host_id FROM host_homes WHERE user_id = ?",
      userId,
    );
    return row?.host_id ? String(row.host_id) : undefined;
  }

  private setHomeMapping(userId: string, hostId: string): void {
    this.db.run(
      `INSERT INTO host_homes (user_id, host_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         host_id = excluded.host_id,
         updated_at = excluded.updated_at`,
      userId,
      hostId,
      isoFromMs(Date.now()),
    );
  }

  private memberViews(hostId: string): Array<{ userId: string; name: string; role: HostMemberRole }> {
    const rows = this.db.all<HostMemberRow>(
      `SELECT ${HOST_MEMBER_COLUMNS} FROM host_members WHERE host_id = ? ORDER BY rowid ASC`,
      hostId,
    );
    return rows.map((row) => {
      const userId = String(row.user_id);
      return {
        userId,
        name: this.accounts.user(userId)?.name ?? userId,
        role: row.role as HostMemberRole,
      };
    });
  }

  private view(host: HostRecord, userId: string, role: HostMemberRole): GatewayHostView {
    return {
      id: host.id,
      ownerUserId: host.ownerUserId,
      name: host.name,
      platform: host.platform,
      ...(host.version ? { version: host.version } : {}),
      ...(host.endpoint ? { endpoint: host.endpoint } : {}),
      status: host.status,
      desktopControlUserId: host.desktopControlUserId,
      createdAt: host.createdAt,
      ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
      role,
      isHome: this.rawHome(userId) === host.id,
      members: this.memberViews(host.id),
      bots: host.bots ?? [],
    };
  }

  listHosts(userId: string): GatewayHostView[] {
    this.ensureSchema();
    const rows = this.db.all<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts ORDER BY rowid ASC`);
    const out: GatewayHostView[] = [];
    for (const row of rows) {
      const host = mapHostRow(row);
      const member = this.getMember(host.id, userId);
      if (member) out.push(this.view(host, userId, member.role));
    }
    return out.sort((a, b) => {
      if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  getHostView(userId: string, hostId: string): GatewayHostView {
    this.ensureSchema();
    const member = this.requireMember(hostId, userId, "viewer");
    const host = this.getHost(hostId)!;
    return this.view(host, userId, member.role);
  }

  botsForUser(userId: string): Array<{
    id: string;
    name: string;
    platform: string;
    status: "online" | "offline";
    isHome: boolean;
    endpoint?: string;
    bots: HostBotSummary[];
  }> {
    this.ensureSchema();
    const rows = this.db.all<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts ORDER BY rowid ASC`);
    const home = this.rawHome(userId);
    const out: Array<{
      id: string;
      name: string;
      platform: string;
      status: "online" | "offline";
      isHome: boolean;
      endpoint?: string;
      bots: HostBotSummary[];
    }> = [];
    for (const row of rows) {
      const host = mapHostRow(row);
      if (host.ownerUserId !== userId) continue;
      out.push({
        id: host.id,
        name: host.name,
        platform: host.platform,
        status: host.status,
        isHome: home === host.id,
        ...(host.endpoint ? { endpoint: host.endpoint } : {}),
        bots: host.bots ?? [],
      });
    }
    return out;
  }

  adminList(): Array<{
    id: string;
    ownerUserId: string;
    name: string;
    platform: string;
    version?: string;
    endpoint?: string;
    status: "online" | "offline";
    desktopControlUserId: string;
    createdAt: number;
    lastSeenAt?: number;
    bots: HostBotSummary[];
    members: Array<{ userId: string; name: string; role: HostMemberRole }>;
  }> {
    this.ensureSchema();
    const rows = this.db.all<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts ORDER BY rowid ASC`);
    return rows.map((row) => {
      const host = mapHostRow(row);
      return {
        id: host.id,
        ownerUserId: host.ownerUserId,
        name: host.name,
        platform: host.platform,
        ...(host.version ? { version: host.version } : {}),
        ...(host.endpoint ? { endpoint: host.endpoint } : {}),
        status: host.status,
        desktopControlUserId: host.desktopControlUserId,
        createdAt: host.createdAt,
        ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
        bots: host.bots ?? [],
        members: this.memberViews(host.id),
      };
    });
  }

  ownerOfHost(hostId: string): string | undefined {
    this.ensureSchema();
    const row = this.db.get<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM hosts WHERE id = ?",
      hostId,
    );
    return row ? String(row.owner_user_id) : undefined;
  }

  ownedHostCount(userId: string): number {
    this.ensureSchema();
    const row = this.db.get<{ count: number | bigint }>(
      "SELECT COUNT(*) AS count FROM hosts WHERE owner_user_id = ?",
      userId,
    );
    return row ? Number(row.count) : 0;
  }

  memberUserIds(hostId: string): string[] {
    this.ensureSchema();
    const host = this.db.get<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM hosts WHERE id = ?",
      hostId,
    );
    if (!host) return [];
    const ids = new Set<string>([String(host.owner_user_id)]);
    const rows = this.db.all<{ user_id: string }>(
      "SELECT user_id FROM host_members WHERE host_id = ? ORDER BY rowid ASC",
      hostId,
    );
    for (const row of rows) ids.add(String(row.user_id));
    return [...ids];
  }

  usersWithHomeHost(hostId: string): string[] {
    this.ensureSchema();
    const rows = this.db.all<{ user_id: string }>(
      "SELECT user_id FROM host_homes WHERE host_id = ? ORDER BY rowid ASC",
      hostId,
    );
    return rows.map((row) => String(row.user_id));
  }

  homeHostId(userId: string): string | undefined {
    this.ensureSchema();
    const hostId = this.rawHome(userId);
    if (!hostId) return undefined;
    if (!this.getMember(hostId, userId)) return undefined;
    return hostId;
  }

  async setHomeHost(userId: string, hostId: string): Promise<GatewayHostView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const host = this.getHost(hostId);
      if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      const member = this.getMember(hostId, userId);
      if (!member) throw new HttpError(403, "FORBIDDEN", "不是该主机成员");
      this.setHomeMapping(userId, hostId);
      return this.view(host, userId, member.role);
    });
  }
  async registerHost(
    userId: string,
    input: {
      id?: string;
      name: string;
      platform?: string;
      version?: string;
      endpoint?: string;
      makeHome?: boolean;
    },
  ): Promise<{ host: GatewayHostView; hostSecret: string }> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const name = input.name?.trim();
      if (!name) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称不能为空");
      if (name.length > 60) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称过长");
      const id = input.id?.trim() || "host-" + randomUUID();
      if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(id)) {
        throw new HttpError(422, "INVALID_HOST_ID", "主机 ID 需为 3-64 位字母、数字、下划线、点或短横线");
      }
      if (this.getHostRow(id)) throw new HttpError(409, "HOST_EXISTS", "主机 ID 已存在");
      if (this.maxHostsPerUser !== undefined && this.ownedHostCount(userId) >= this.maxHostsPerUser) {
        throw new HttpError(409, "HOST_LIMIT_REACHED", `每个账号最多可注册 ${this.maxHostsPerUser} 台电脑`);
      }
      const now = Date.now();
      const hostSecret = randomBytes(32).toString("hex");
      const platform = input.platform?.trim().slice(0, 32) || "unknown";
      const version = input.version ? input.version.trim().slice(0, 32) : null;
      const endpoint = input.endpoint ? input.endpoint.trim() : null;
      const q = HOST_COLUMNS.split(", ").map(() => "?").join(", ");
      this.db.run(
        "INSERT INTO hosts (" + HOST_COLUMNS + ") VALUES (" + q + ")",
        id, userId, name, platform, version, endpoint, hashSecret(hostSecret),
        userId, isoFromMs(now), isoFromMs(now), null, "online", null,
      );
      const mq = HOST_MEMBER_COLUMNS.split(", ").map(() => "?").join(", ");
      this.db.run(
        "INSERT INTO host_members (" + HOST_MEMBER_COLUMNS + ") VALUES (" + mq + ")",
        id, userId, "owner", isoFromMs(now),
      );
      if (!this.homeHostId(userId) || input.makeHome === true) {
        this.setHomeMapping(userId, id);
      }
      const host = this.getHost(id)!;
      return { host: this.view(host, userId, "owner"), hostSecret };
    });
  }

  async invite(
    actorUserId: string,
    hostId: string,
    input: { role?: unknown; expiresInMs?: number },
  ): Promise<HostInviteView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const member = this.requireMember(hostId, actorUserId, "admin");
      const role = input.role ?? "member";
      if (role !== "admin" && role !== "member" && role !== "viewer") {
        throw new HttpError(422, "INVALID_ROLE", "邀请角色只能是 admin / member / viewer");
      }
      const requested = input.expiresInMs ?? DAY_MS;
      const ttl = Math.max(60_000, Math.min(Number.isFinite(requested) ? requested : DAY_MS, MAX_INVITE_TTL_MS));
      const token = randomBytes(24).toString("hex");
      const now = Date.now();
      const record: HostInviteRecord = {
        id: "inv-" + randomUUID(),
        tokenHash: hashSecret(token),
        hostId,
        role,
        createdBy: member.userId,
        createdAt: now,
        expiresAt: now + ttl,
      };
      const q = HOST_INVITE_COLUMNS.split(", ").map(() => "?").join(", ");
      this.db.run(
        "INSERT INTO host_invites (" + HOST_INVITE_COLUMNS + ") VALUES (" + q + ")",
        record.id, record.tokenHash, hostId, role, member.userId,
        isoFromMs(now), isoFromMs(record.expiresAt), null, null, null,
      );
      return {
        id: record.id,
        token,
        hostId,
        role,
        expiresAt: record.expiresAt,
        createdAt: record.createdAt,
      };
    });
  }

  private inviteSummary(record: HostInviteRecord): HostInviteSummary {
    const now = Date.now();
    const status: HostInviteSummary["status"] = record.usedAt
      ? "used"
      : record.revokedAt
        ? "revoked"
        : record.expiresAt <= now
          ? "expired"
          : "pending";
    const createdByName = this.accounts.user(record.createdBy)?.name;
    return {
      id: record.id,
      hostId: record.hostId,
      role: record.role,
      createdBy: record.createdBy,
      ...(createdByName ? { createdByName } : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      status,
      ...(record.usedAt ? { usedAt: record.usedAt } : {}),
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    };
  }

  async listInvites(actorUserId: string, hostId: string): Promise<HostInviteSummary[]> {
    this.ensureSchema();
    this.requireMember(hostId, actorUserId, "admin");
    const rows = this.db.all<HostInviteRow>(
      `SELECT ${HOST_INVITE_COLUMNS} FROM host_invites WHERE host_id = ? ORDER BY rowid ASC`,
      hostId,
    );
    return rows
      .map((row) => this.inviteSummary(mapHostInviteRow(row)))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async revokeInvite(actorUserId: string, inviteId: string): Promise<HostInviteSummary> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const row = this.db.get<HostInviteRow>(
        `SELECT ${HOST_INVITE_COLUMNS} FROM host_invites WHERE id = ?`,
        inviteId,
      );
      if (!row) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
      const invite = mapHostInviteRow(row);
      this.requireMember(invite.hostId, actorUserId, "admin");
      if (invite.usedAt) throw new HttpError(409, "INVITE_USED", "邀请已使用，无法撤销");
      if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
      const now = Date.now();
      if (invite.expiresAt <= now) throw new HttpError(409, "INVITE_EXPIRED", "邀请已过期");
      this.db.run(
        "UPDATE host_invites SET revoked_at = ? WHERE id = ?",
        isoFromMs(now),
        inviteId,
      );
      return this.inviteSummary({ ...invite, revokedAt: now });
    });
  }

  async acceptInvite(userId: string, token: string): Promise<GatewayHostView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const tokenHash = hashSecret(token);
      const row = this.db.get<HostInviteRow>(
        `SELECT ${HOST_INVITE_COLUMNS} FROM host_invites WHERE token_hash = ?`,
        tokenHash,
      );
      if (!row) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
      const invite = mapHostInviteRow(row);
      if (invite.usedAt || invite.revokedAt) {
        throw new HttpError(409, "INVITE_USED", "邀请已使用或已撤销");
      }
      const now = Date.now();
      if (invite.expiresAt <= now) throw new HttpError(410, "INVITE_EXPIRED", "邀请已过期");
      const host = this.getHost(invite.hostId);
      if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      if (this.getMember(host.id, userId)) {
        throw new HttpError(409, "ALREADY_MEMBER", "已经是该主机成员");
      }
      this.db.run(
        "UPDATE host_invites SET used_at = ?, used_by = ? WHERE id = ?",
        isoFromMs(now),
        userId,
        invite.id,
      );
      const q = HOST_MEMBER_COLUMNS.split(", ").map(() => "?").join(", ");
      this.db.run(
        "INSERT INTO host_members (" + HOST_MEMBER_COLUMNS + ") VALUES (" + q + ")",
        host.id, userId, invite.role, isoFromMs(now),
      );
      if (!this.homeHostId(userId)) this.setHomeMapping(userId, host.id);
      return this.view(host, userId, invite.role);
    });
  }

  async updateMemberRole(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: unknown,
  ): Promise<GatewayHostView> {
    this.ensureSchema();
    if (!isHostRole(role) || role === "owner") {
      throw new HttpError(422, "INVALID_ROLE", "成员角色只能是 admin / member / viewer");
    }
    return this.db.transaction(() => {
      const actor = this.requireMember(hostId, actorUserId, "admin");
      const target = this.getMember(hostId, targetUserId);
      if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "成员不存在");
      if (target.role === "owner") throw new HttpError(403, "OWNER_IMMUTABLE", "不能修改主机所有者角色");
      if (actor.role !== "owner" && ROLE_RANK[target.role] < ROLE_RANK[actor.role]) {
        throw new HttpError(403, "FORBIDDEN", "不能修改同级或更高权限成员");
      }
      this.db.run(
        "UPDATE host_members SET role = ? WHERE host_id = ? AND user_id = ?",
        role,
        hostId,
        targetUserId,
      );
      return this.getHostView(actorUserId, hostId);
    });
  }

  async removeMember(actorUserId: string, hostId: string, targetUserId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      const actor = this.requireMember(hostId, actorUserId, "admin");
      const target = this.getMember(hostId, targetUserId);
      if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "成员不存在");
      if (target.role === "owner") throw new HttpError(403, "OWNER_IMMUTABLE", "不能移除主机所有者");
      if (actor.role !== "owner" && ROLE_RANK[target.role] < ROLE_RANK[actor.role]) {
        throw new HttpError(403, "FORBIDDEN", "不能移除同级或更高权限成员");
      }
      if (this.rawHome(targetUserId) === hostId) {
        throw new HttpError(409, "HOME_HOST_REQUIRES_MIGRATION", "该成员的主电脑在此主机，请先迁移主电脑");
      }
      const host = this.getHost(hostId)!;
      if (host.desktopControlUserId === targetUserId) {
        this.db.run(
          "UPDATE hosts SET desktop_control_user_id = owner_user_id WHERE id = ?",
          hostId,
        );
      }
      this.db.run(
        "DELETE FROM host_members WHERE host_id = ? AND user_id = ?",
        hostId,
        targetUserId,
      );
    });
  }

  async setDesktopControlUser(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
  ): Promise<GatewayHostView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const actor = this.requireMember(hostId, actorUserId, "viewer");
      if (actor.role !== "owner") {
        throw new HttpError(403, "FORBIDDEN", "只有主机所有者可指定桌面控制用户");
      }
      const target = this.getMember(hostId, targetUserId);
      if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "目标用户不是该主机成员");
      this.db.run(
        "UPDATE hosts SET desktop_control_user_id = ? WHERE id = ?",
        targetUserId,
        hostId,
      );
      const host = this.getHost(hostId)!;
      return this.view(host, actorUserId, actor.role);
    });
  }

  async updateHost(
    actorUserId: string,
    hostId: string,
    input: { name?: string; endpoint?: string; version?: string; status?: "online" | "offline" },
  ): Promise<GatewayHostView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const actor = this.requireMember(hostId, actorUserId, "admin");
      const host = this.getHost(hostId)!;
      let name = host.name;
      let endpoint = host.endpoint;
      let version = host.version;
      let status = host.status;
      if (input.name !== undefined) {
        const value = input.name.trim();
        if (!value || value.length > 60) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称无效");
        name = value;
      }
      if (input.endpoint !== undefined) endpoint = input.endpoint.trim() || undefined;
      if (input.version !== undefined) version = input.version.trim().slice(0, 32) || undefined;
      if (input.status === "online" || input.status === "offline") status = input.status;
      const now = Date.now();
      this.db.run(
        "UPDATE hosts SET name = ?, endpoint = ?, version = ?, status = ?, last_seen_at = ? WHERE id = ?",
        name,
        endpoint ?? null,
        version ?? null,
        status,
        isoFromMs(now),
        hostId,
      );
      const updated = this.getHost(hostId)!;
      return this.view(updated, actorUserId, actor.role);
    });
  }

  verifyHostSecret(hostId: string, hostSecret: string): { id: string; ownerUserId: string } {
    this.ensureSchema();
    const row = this.getHostRow(hostId);
    if (!row || (row.secret_hash ?? "") !== hashSecret(hostSecret)) {
      throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
    }
    return { id: String(row.id), ownerUserId: String(row.owner_user_id) };
  }

  hostSelf(hostId: string): {
    id: string;
    name: string;
    platform: string;
    ownerUserId: string;
    desktopControlUserId: string;
    memberUserIds: string[];
    status: "online" | "offline";
    version?: string;
    endpoint?: string;
    lastSeenAt?: number;
  } | null {
    this.ensureSchema();
    const host = this.getHost(hostId);
    if (!host) return null;
    return {
      id: host.id,
      name: host.name,
      platform: host.platform,
      ownerUserId: host.ownerUserId,
      desktopControlUserId: host.desktopControlUserId,
      memberUserIds: this.memberUserIds(hostId),
      status: host.status,
      ...(host.version ? { version: host.version } : {}),
      ...(host.endpoint ? { endpoint: host.endpoint } : {}),
      ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
    };
  }

  async revokeHostSecretsForUser(userId: string): Promise<string[]> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const rows = this.db.all<{ id: string }>(
        "SELECT id FROM hosts WHERE owner_user_id = ? ORDER BY rowid ASC",
        userId,
      );
      if (rows.length === 0) return [];
      const nowIso = isoFromMs(Date.now());
      const ids: string[] = [];
      for (const row of rows) {
        const id = String(row.id);
        this.db.run(
          "UPDATE hosts SET secret_hash = ?, status = 'offline', last_seen_at = ? WHERE id = ?",
          hashSecret(randomBytes(32).toString("hex")),
          nowIso,
          id,
        );
        ids.push(id);
      }
      return ids;
    });
  }

  async rotateHostSecret(
    userId: string,
    hostId: string,
  ): Promise<{ host: GatewayHostView; hostSecret: string }> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const host = this.getHost(hostId);
      if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      const member = this.getMember(hostId, userId);
      if (!member || member.role !== "owner") {
        throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以重新领取主机凭证");
      }
      const hostSecret = randomBytes(32).toString("hex");
      this.db.run(
        "UPDATE hosts SET secret_hash = ?, status = 'offline', last_seen_at = ? WHERE id = ?",
        hashSecret(hostSecret),
        isoFromMs(Date.now()),
        hostId,
      );
      const updated = this.getHost(hostId)!;
      return { host: this.view(updated, userId, "owner"), hostSecret };
    });
  }

  async removeHost(userId: string, hostId: string): Promise<string> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const member = this.getMember(hostId, userId);
      if (!member) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      if (member.role !== "owner") throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以移除主机");
      this.db.run("DELETE FROM host_homes WHERE host_id = ?", hostId);
      this.db.run("DELETE FROM host_invites WHERE host_id = ?", hostId);
      this.db.run("DELETE FROM host_members WHERE host_id = ?", hostId);
      this.db.run("DELETE FROM hosts WHERE id = ?", hostId);
      return hostId;
    });
  }

  isHeartbeatFresh(hostId: string, now = Date.now(), timeoutMs = HOST_HEARTBEAT_TIMEOUT_MS): boolean {
    this.ensureSchema();
    const host = this.getHost(hostId);
    if (!host) return false;
    const last = hostHeartbeatTimestamp(host);
    return last !== undefined && now - last <= timeoutMs;
  }

  async expireStaleHosts(now = Date.now(), timeoutMs = HOST_HEARTBEAT_TIMEOUT_MS): Promise<string[]> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const rows = this.db.all<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts ORDER BY rowid ASC`);
      const expired: string[] = [];
      for (const row of rows) {
        const host = mapHostRow(row);
        if (host.status !== "online") continue;
        const last = hostHeartbeatTimestamp(host);
        if (last !== undefined && now - last <= timeoutMs) continue;
        this.db.run("UPDATE hosts SET status = 'offline' WHERE id = ?", host.id);
        expired.push(host.id);
      }
      return expired;
    });
  }

  async setPresence(hostId: string, online: boolean): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      const host = this.getHost(hostId);
      if (!host) return;
      const next = online ? "online" : "offline";
      const now = Date.now();
      if (online) {
        this.db.run(
          "UPDATE hosts SET last_heartbeat_at = ? WHERE id = ?",
          isoFromMs(now),
          hostId,
        );
      }
      if (host.status === next) return;
      this.db.run(
        "UPDATE hosts SET status = ?, last_seen_at = ? WHERE id = ?",
        next,
        isoFromMs(now),
        hostId,
      );
    });
  }

  isHomeHost(userId: string, hostId: string): boolean {
    return this.homeHostId(userId) === hostId;
  }

  async heartbeat(
    hostId: string,
    hostSecret: string,
    bots?: unknown,
    endpointInput?: unknown,
  ): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      this.verifyHostSecret(hostId, hostSecret);
      const row = this.getHostRow(hostId);
      if (!row) throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
      const now = Date.now();
      let botsJson = row.bots_json;
      const sanitized = sanitizeBots(bots);
      if (sanitized !== undefined) botsJson = JSON.stringify(sanitized);
      let endpoint = row.endpoint;
      if (typeof endpointInput === "string") {
        const value = endpointInput.trim().replace(/\/$/, "");
        if (!value) endpoint = null;
        else if (/^https?:\/\//i.test(value) && value.length <= 500) endpoint = value;
      }
      this.db.run(
        "UPDATE hosts SET last_heartbeat_at = ?, last_seen_at = ?, bots_json = ?, endpoint = ? WHERE id = ?",
        isoFromMs(now),
        isoFromMs(now),
        botsJson,
        endpoint,
        hostId,
      );
    });
  }

  async inviteByUserId(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: Exclude<HostMemberRole, "owner">,
  ): Promise<{ invite: HostInviteView; target: User }> {
    const invite = await this.invite(actorUserId, hostId, { role });
    return { invite, target: this.accounts.requireUserById(targetUserId) };
  }

  async cleanupUser(
    userId: string,
  ): Promise<{ deletedHostIds: string[]; touchedHostIds: string[]; affectedUserIds: string[] }> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const ownedRows = this.db.all<{ id: string }>(
        "SELECT id FROM hosts WHERE owner_user_id = ? ORDER BY rowid ASC",
        userId,
      );
      const deletedHostIds = ownedRows.map((row) => String(row.id));
      const deletedSet = new Set(deletedHostIds);
      const memberRows = this.db.all<{ host_id: string }>(
        "SELECT host_id FROM host_members WHERE user_id = ? ORDER BY rowid ASC",
        userId,
      );
      const leftHostIds = memberRows
        .map((row) => String(row.host_id))
        .filter((hostId) => !deletedSet.has(hostId));
      const touchedHostIds = [...new Set([...deletedHostIds, ...leftHostIds])];
      const affectedUserIds = new Set<string>();
      if (deletedSet.size > 0) {
        const homeRows = this.db.all<{ user_id: string; host_id: string }>(
          "SELECT user_id, host_id FROM host_homes ORDER BY rowid ASC",
        );
        for (const row of homeRows) {
          if (!deletedSet.has(String(row.host_id))) continue;
          if (String(row.user_id) !== userId) affectedUserIds.add(String(row.user_id));
        }
        for (const id of deletedHostIds) {
          this.db.run("DELETE FROM host_homes WHERE host_id = ?", id);
          this.db.run("DELETE FROM host_invites WHERE host_id = ?", id);
          this.db.run("DELETE FROM host_members WHERE host_id = ?", id);
          this.db.run("DELETE FROM hosts WHERE id = ?", id);
        }
      }
      this.db.run("DELETE FROM host_members WHERE user_id = ?", userId);
      this.db.run(
        "UPDATE hosts SET desktop_control_user_id = owner_user_id WHERE desktop_control_user_id = ?",
        userId,
      );
      this.db.run("DELETE FROM host_homes WHERE user_id = ?", userId);
      return {
        deletedHostIds,
        touchedHostIds,
        affectedUserIds: [...affectedUserIds],
      };
    });
  }

}

// ---------------------------------------------------------------------------
// 旧 JSON gateway-hosts.json → SQLite 的导入（仅在 SQLite hosts 表为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyHostImportResult {
  hosts: number;
  members: number;
  invites: number;
  homes: number;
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

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * SQLite hosts 表为空且 dataDir 下存在旧版 gateway-hosts.json 时，导入
 * hosts / members / invites / homes。保留 secretHash（已是 sha256）、状态、
 * Bot 摘要与时间戳；缺少对应用户/主机的孤儿记录跳过并计数，不保存明文密钥。
 */
export function importLegacyHostsJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacyHostImportResult | null {
  const { dataDir, db } = options;
  const file = path.join(dataDir, "gateway-hosts.json");
  if (!existsSync(file)) return null;
  new MigrationRunner(db, gatewayHostMigrations).migrate();
  const countRow = db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM hosts");
  if (Number(countRow?.count ?? 0) > 0) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Failed to read legacy gateway-hosts.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) {
    throw new Error("Legacy gateway-hosts.json must be a JSON object");
  }

  const result: LegacyHostImportResult = { hosts: 0, members: 0, invites: 0, homes: 0, skipped: 0 };
  const knownUsers = new Set<string>(
    db.all<{ id: string }>("SELECT id FROM users").map((row) => String(row.id)),
  );
  const knownHosts = new Set<string>();
  const now = Date.now();

  db.transaction(() => {
    const hostsRaw = Array.isArray(raw.hosts) ? raw.hosts : [];
    if (hasOwn(raw, "hosts") && !Array.isArray(raw.hosts)) result.skipped += 1;
    for (const entry of hostsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const ownerUserId = nonEmptyString(entry.ownerUserId) ?? nonEmptyString(entry.owner_user_id);
      const name = nonEmptyString(entry.name);
      if (!id || !ownerUserId || !name) {
        result.skipped += 1;
        continue;
      }
      if (!knownUsers.has(ownerUserId)) {
        result.skipped += 1;
        continue;
      }
      const platform = nonEmptyString(entry.platform) ?? "unknown";
      const version = optionalText(entry.version);
      const endpoint = optionalText(entry.endpoint);
      const secretHash = nonEmptyString(entry.secretHash) ?? nonEmptyString(entry.secret_hash);
      const desktopRaw =
        nonEmptyString(entry.desktopControlUserId) ?? nonEmptyString(entry.desktop_control_user_id);
      let desktopControlUserId = desktopRaw ?? ownerUserId;
      if (!knownUsers.has(desktopControlUserId)) {
        desktopControlUserId = ownerUserId;
        result.skipped += 1;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const lastSeenAt =
        parseTimestampMs(entry.lastSeenAt) ?? parseTimestampMs(entry.last_seen_at);
      const lastHeartbeatAt =
        parseTimestampMs(entry.lastHeartbeatAt) ?? parseTimestampMs(entry.last_heartbeat_at);
      const status = entry.status === "offline" ? "offline" : "online";
      const bots = sanitizeBots(entry.bots);
      const botsJson = bots !== undefined ? JSON.stringify(bots) : null;
      const q = HOST_COLUMNS.split(", ").map(() => "?").join(", ");
      const changes = db.run(
        "INSERT OR IGNORE INTO hosts (" + HOST_COLUMNS + ") VALUES (" + q + ")",
        id, ownerUserId, name, platform, version, endpoint, secretHash,
        desktopControlUserId, isoFromMs(createdAt),
        lastSeenAt === null ? null : isoFromMs(lastSeenAt),
        lastHeartbeatAt === null ? null : isoFromMs(lastHeartbeatAt),
        status, botsJson,
      ).changes;
      if (changes > 0) {
        result.hosts += 1;
        knownHosts.add(id);
      } else {
        result.skipped += 1;
      }
    }
    const membersRaw = Array.isArray(raw.members) ? raw.members : [];
    if (hasOwn(raw, "members") && !Array.isArray(raw.members)) result.skipped += 1;
    for (const entry of membersRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const hostId = nonEmptyString(entry.hostId) ?? nonEmptyString(entry.host_id);
      const userId = nonEmptyString(entry.userId) ?? nonEmptyString(entry.user_id);
      const role = nonEmptyString(entry.role);
      if (!hostId || !userId || !role) {
        result.skipped += 1;
        continue;
      }
      if (!knownHosts.has(hostId) || !knownUsers.has(userId) || !isHostRole(role)) {
        result.skipped += 1;
        continue;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const changes = db.run(
        "INSERT OR IGNORE INTO host_members (host_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        hostId, userId, role, isoFromMs(createdAt),
      ).changes;
      if (changes > 0) result.members += 1;
      else result.skipped += 1;
    }
    const invitesRaw = Array.isArray(raw.invites) ? raw.invites : [];
    if (hasOwn(raw, "invites") && !Array.isArray(raw.invites)) result.skipped += 1;
    for (const entry of invitesRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const tokenHash = nonEmptyString(entry.tokenHash) ?? nonEmptyString(entry.token_hash);
      const id = nonEmptyString(entry.id) ?? (tokenHash ? "inv-" + tokenHash.slice(0, 16) : null);
      const hostId = nonEmptyString(entry.hostId) ?? nonEmptyString(entry.host_id);
      const role = nonEmptyString(entry.role);
      const createdBy = nonEmptyString(entry.createdBy) ?? nonEmptyString(entry.created_by);
      if (!id || !tokenHash || !hostId || !role || !createdBy) {
        result.skipped += 1;
        continue;
      }
      if (
        (role !== "admin" && role !== "member" && role !== "viewer") ||
        !knownHosts.has(hostId) ||
        !knownUsers.has(createdBy)
      ) {
        result.skipped += 1;
        continue;
      }
      let usedBy = nonEmptyString(entry.usedBy) ?? nonEmptyString(entry.used_by);
      if (usedBy && !knownUsers.has(usedBy)) {
        usedBy = null;
        result.skipped += 1;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const expiresAt =
        parseTimestampMs(entry.expiresAt) ?? parseTimestampMs(entry.expires_at);
      if (expiresAt === null) {
        result.skipped += 1;
        continue;
      }
      const usedAt = parseTimestampMs(entry.usedAt) ?? parseTimestampMs(entry.used_at);
      const revokedAt = parseTimestampMs(entry.revokedAt) ?? parseTimestampMs(entry.revoked_at);
      const q = HOST_INVITE_COLUMNS.split(", ").map(() => "?").join(", ");
      const changes = db.run(
        "INSERT OR IGNORE INTO host_invites (" + HOST_INVITE_COLUMNS + ") VALUES (" + q + ")",
        id, tokenHash, hostId, role, createdBy, isoFromMs(createdAt),
        isoFromMs(expiresAt),
        usedAt === null ? null : isoFromMs(usedAt),
        usedBy,
        revokedAt === null ? null : isoFromMs(revokedAt),
      ).changes;
      if (changes > 0) result.invites += 1;
      else result.skipped += 1;
    }
    if (isRecord(raw.homes)) {
      const updatedAt = isoFromMs(now);
      for (const [userId, hostValue] of Object.entries(raw.homes)) {
        const hostId = nonEmptyString(hostValue);
        if (!hostId || !knownUsers.has(userId) || !knownHosts.has(hostId)) {
          result.skipped += 1;
          continue;
        }
        const changes = db.run(
          "INSERT OR IGNORE INTO host_homes (user_id, host_id, updated_at) VALUES (?, ?, ?)",
          userId,
          hostId,
          updatedAt,
        ).changes;
        if (changes > 0) result.homes += 1;
        else result.skipped += 1;
      }
    } else if (hasOwn(raw, "homes") && raw.homes !== undefined && raw.homes !== null) {
      result.skipped += 1;
    }
  });

  return result;
}
