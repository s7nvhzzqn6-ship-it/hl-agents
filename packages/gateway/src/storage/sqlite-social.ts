/**
 * SQLite 版 SocialStore 运行时适配器。
 *
 * 与 JSON SocialStore 保持相同的公开语义（隐私设置、按 handle 搜索、好友请求与自动接受、
 * 好友列表/备注/分组/置顶/排序、拉黑、分组 CRUD 与排序、好友邀请/二维码 token、
 * 清理用户等）。好友关系/分组/请求/拉黑落在基线表（friend_groups / friends /
 * friend_requests / blocks），迁移 5 补充排序、联系人偏好、隐私设置与邀请表。
 * 邀请 token 只保存 sha256 哈希，不保存明文。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendPrivacyView,
  FriendRequestView,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayAccounts } from "../accounts.ts";
import type { SocialPresenceProvider } from "../social.ts";
import type { SqliteDatabase } from "./database.ts";
import { gatewaySocialMigrations } from "./social-migrations.ts";
import { MigrationRunner } from "./migrations.ts";

type FriendRequestStatus = "pending" | "accepted" | "rejected" | "cancelled";

interface FriendRequestRecord {
  id: string;
  fromUserId: string;
  toUserId: string;
  status: FriendRequestStatus;
  message?: string;
  createdAt: number;
  updatedAt: number;
}

interface FriendGroupRecord {
  id: string;
  ownerUserId: string;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

interface FriendInviteRecord {
  id: string;
  ownerUserId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
  acceptedBy?: string[];
  revokedAt?: number;
}

const DEFAULT_PRIVACY: FriendPrivacyView = {
  searchableByHandle: true,
  requestPolicy: "everyone",
  showOnline: true,
};

const FRIEND_INVITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FRIEND_INVITE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FRIEND_INVITE_MIN_TTL_MS = 5 * 60 * 1000;
const FRIEND_INVITE_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FRIEND_INVITE_MAX_ACTIVE = 50;

function pairKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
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

function optionalTimestampMs(value: unknown): number | undefined {
  const parsed = parseTimestampMs(value);
  return parsed === null ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isRequestStatus(value: unknown): value is FriendRequestStatus {
  return (
    value === "pending" ||
    value === "accepted" ||
    value === "rejected" ||
    value === "cancelled"
  );
}

function isPrivacyPolicy(value: unknown): value is FriendPrivacyView["requestPolicy"] {
  return value === "everyone" || value === "link-only" || value === "nobody";
}

function parseAcceptedBy(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !out.includes(item)) out.push(item);
    }
    return out;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Row types & mappers
// ---------------------------------------------------------------------------

interface PrivacyRow {
  searchable_by_handle: number | bigint | null;
  request_policy: string | null;
  show_online: number | bigint | null;
}

interface FriendRow {
  user_id: string;
  friend_user_id: string;
  group_id: string | null;
  status: string | null;
  created_at: string | null;
  updated_at: string | null;
  remark: string | null;
  pinned: number | bigint | null;
  sort_order: number | bigint | null;
}

interface FriendRequestRow {
  id: string;
  from_user_id: string;
  to_user_id: string;
  message: string | null;
  status: string | null;
  created_at: string | null;
  responded_at: string | null;
  updated_at: string | null;
}

interface FriendGroupRow {
  id: string;
  user_id: string;
  name: string;
  created_at: string | null;
  updated_at: string | null;
  sort_order: number | bigint | null;
}

interface FriendInviteRow {
  id: string;
  owner_user_id: string;
  token_hash: string;
  created_at: string | null;
  expires_at: string | null;
  max_uses: number | bigint | null;
  used_count: number | bigint | null;
  accepted_by_json: string | null;
  revoked_at: string | null;
}

interface BlockRow {
  blocker_user_id: string;
  blocked_user_id: string;
  created_at: string | null;
}

const FRIEND_COLUMNS =
  "user_id, friend_user_id, group_id, status, created_at, updated_at, remark, pinned, sort_order";
const REQUEST_COLUMNS =
  "id, from_user_id, to_user_id, message, status, created_at, responded_at, updated_at";
const GROUP_COLUMNS = "id, user_id, name, created_at, updated_at, sort_order";
const INVITE_COLUMNS =
  "id, owner_user_id, token_hash, created_at, expires_at, max_uses, used_count, accepted_by_json, revoked_at";

function mapRequestRow(row: FriendRequestRow): FriendRequestRecord | null {
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.from_user_id !== "string" || !row.from_user_id) return null;
  if (typeof row.to_user_id !== "string" || !row.to_user_id) return null;
  if (row.from_user_id === row.to_user_id) return null;
  if (!isRequestStatus(row.status)) return null;
  const createdAt = parseTimestampMs(row.created_at);
  if (createdAt === null) return null;
  const updatedAt =
    optionalTimestampMs(row.updated_at) ??
    optionalTimestampMs(row.responded_at) ??
    createdAt;
  const message =
    typeof row.message === "string" && row.message.length > 0 ? row.message : undefined;
  return {
    id: row.id,
    fromUserId: row.from_user_id,
    toUserId: row.to_user_id,
    status: row.status,
    ...(message !== undefined ? { message } : {}),
    createdAt,
    updatedAt,
  };
}

function mapGroupRow(row: FriendGroupRow): FriendGroupRecord | null {
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.user_id !== "string" || !row.user_id) return null;
  if (typeof row.name !== "string" || !row.name) return null;
  const createdAt = parseTimestampMs(row.created_at);
  if (createdAt === null) return null;
  const updatedAt = optionalTimestampMs(row.updated_at) ?? createdAt;
  const rawOrder = row.sort_order === null || row.sort_order === undefined ? 0 : Number(row.sort_order);
  const order = Number.isFinite(rawOrder) ? rawOrder : 0;
  return {
    id: row.id,
    ownerUserId: row.user_id,
    name: row.name,
    order,
    createdAt,
    updatedAt,
  };
}

function mapInviteRow(row: FriendInviteRow): FriendInviteRecord | null {
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.owner_user_id !== "string" || !row.owner_user_id) return null;
  if (typeof row.token_hash !== "string" || !row.token_hash) return null;
  const createdAt = parseTimestampMs(row.created_at);
  if (createdAt === null) return null;
  const expiresAt = parseTimestampMs(row.expires_at);
  if (expiresAt === null) return null;
  const rawMax = Number(row.max_uses);
  if (!Number.isFinite(rawMax) || rawMax < 1) return null;
  const rawUsed = Number(row.used_count ?? 0);
  const usedCount = Number.isFinite(rawUsed) && rawUsed >= 0 ? Math.floor(rawUsed) : 0;
  const acceptedBy = parseAcceptedBy(row.accepted_by_json);
  const revokedAt = optionalTimestampMs(row.revoked_at);
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    tokenHash: row.token_hash,
    createdAt,
    expiresAt,
    maxUses: Math.floor(rawMax),
    usedCount,
    ...(acceptedBy !== undefined ? { acceptedBy } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
}

function groupView(record: FriendGroupRecord): FriendGroupView {
  return {
    id: record.id,
    name: record.name,
    order: record.order,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class SqliteSocialStore {
  private readonly db: SqliteDatabase;
  private readonly accounts: GatewayAccounts;
  private presence: SocialPresenceProvider = { isOnline: () => false };
  private schemaReady = false;

  constructor(db: SqliteDatabase, accounts: GatewayAccounts) {
    this.db = db;
    this.accounts = accounts;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewaySocialMigrations).migrate();
    this.schemaReady = true;
  }

  async load(): Promise<void> {
    this.ensureSchema();
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  setPresenceProvider(provider: SocialPresenceProvider): void {
    this.presence = provider;
  }

  // ---- privacy ----

  privacyOf(userId: string): FriendPrivacyView {
    this.ensureSchema();
    const row = this.db.get<PrivacyRow>(
      "SELECT searchable_by_handle, request_policy, show_online FROM social_privacy WHERE user_id = ?",
      userId,
    );
    if (!row) return { ...DEFAULT_PRIVACY };
    const policy = isPrivacyPolicy(row.request_policy)
      ? row.request_policy
      : DEFAULT_PRIVACY.requestPolicy;
    return {
      searchableByHandle:
        row.searchable_by_handle === null || row.searchable_by_handle === undefined
          ? DEFAULT_PRIVACY.searchableByHandle
          : Number(row.searchable_by_handle) !== 0,
      requestPolicy: policy,
      showOnline:
        row.show_online === null || row.show_online === undefined
          ? DEFAULT_PRIVACY.showOnline
          : Number(row.show_online) !== 0,
    };
  }

  async updatePrivacy(userId: string, patch: Partial<FriendPrivacyView>): Promise<FriendPrivacyView> {
    this.ensureSchema();
    const next: FriendPrivacyView = { ...this.privacyOf(userId) };
    if (typeof patch.searchableByHandle === "boolean") next.searchableByHandle = patch.searchableByHandle;
    if (typeof patch.showOnline === "boolean") next.showOnline = patch.showOnline;
    if (patch.requestPolicy !== undefined) {
      if (!isPrivacyPolicy(patch.requestPolicy)) {
        throw new HttpError(422, "INVALID_PRIVACY", "好友请求策略无效");
      }
      next.requestPolicy = patch.requestPolicy;
    }
    this.db.run(
      `INSERT INTO social_privacy
         (user_id, searchable_by_handle, request_policy, show_online, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         searchable_by_handle = excluded.searchable_by_handle,
         request_policy = excluded.request_policy,
         show_online = excluded.show_online,
         updated_at = excluded.updated_at`,
      userId,
      next.searchableByHandle ? 1 : 0,
      next.requestPolicy,
      next.showOnline ? 1 : 0,
      isoFromMs(Date.now()),
    );
    return next;
  }

  // ---- relations ----

  areFriends(a: string, b: string): boolean {
    this.ensureSchema();
    const row = this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM friends
       WHERE status = 'accepted'
         AND ((user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?))
       LIMIT 1`,
      a,
      b,
      b,
      a,
    );
    return Boolean(row);
  }

  hasBlocked(userId: string, blockedUserId: string): boolean {
    this.ensureSchema();
    const row = this.db.get<{ found: number }>(
      "SELECT 1 AS found FROM blocks WHERE blocker_user_id = ? AND blocked_user_id = ? LIMIT 1",
      userId,
      blockedUserId,
    );
    return Boolean(row);
  }

  isBlockedBetween(a: string, b: string): boolean {
    return this.hasBlocked(a, b) || this.hasBlocked(b, a);
  }

  searchByHandle(actorUserId: string, handle: string): User | null {
    this.ensureSchema();
    const needle = handle.trim().replace(/^@/, "").toLowerCase();
    if (!needle) return null;
    const target = this.accounts.users
      .list()
      .find((user) => user.name.toLowerCase() === needle);
    if (!target || target.id === actorUserId) return null;
    if (this.hasBlocked(target.id, actorUserId) || this.hasBlocked(actorUserId, target.id)) return null;
    if (!this.privacyOf(target.id).searchableByHandle) return null;
    return target;
  }

  // ---- friend requests ----

  private getRequestRecord(id: string): FriendRequestRecord | null {
    const row = this.db.get<FriendRequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM friend_requests WHERE id = ?`,
      id,
    );
    return row ? mapRequestRow(row) : null;
  }

  private findPendingRequest(fromUserId: string, toUserId: string): FriendRequestRecord | null {
    const rows = this.db.all<FriendRequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM friend_requests
       WHERE status = 'pending' AND from_user_id = ? AND to_user_id = ?
       ORDER BY rowid ASC`,
      fromUserId,
      toUserId,
    );
    for (const row of rows) {
      const record = mapRequestRow(row);
      if (record) return record;
    }
    return null;
  }

  private toRequestView(record: FriendRequestRecord): FriendRequestView {
    return {
      id: record.id,
      from: this.accounts.requireUserById(record.fromUserId),
      to: this.accounts.requireUserById(record.toUserId),
      status: record.status,
      ...(record.message ? { message: record.message } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  listRequests(userId: string): { incoming: FriendRequestView[]; outgoing: FriendRequestView[] } {
    this.ensureSchema();
    const build = (column: "to_user_id" | "from_user_id"): FriendRequestView[] => {
      const rows = this.db.all<FriendRequestRow>(
        `SELECT ${REQUEST_COLUMNS} FROM friend_requests
         WHERE ${column} = ? AND status = 'pending'
         ORDER BY rowid ASC`,
        userId,
      );
      const records: FriendRequestRecord[] = [];
      for (const row of rows) {
        const record = mapRequestRow(row);
        if (!record) continue;
        if (!this.accounts.user(record.fromUserId) || !this.accounts.user(record.toUserId)) continue;
        records.push(record);
      }
      return records
        .map((record) => this.toRequestView(record))
        .sort((a, b) => b.createdAt - a.createdAt);
    };
    return {
      incoming: build("to_user_id"),
      outgoing: build("from_user_id"),
    };
  }

  async sendRequest(
    fromUserId: string,
    input: { userId?: string; handle?: string; message?: string },
  ): Promise<{ request: FriendRequestView; autoAccepted?: FriendContactView }> {
    this.ensureSchema();
    const from = this.accounts.requireUserById(fromUserId);
    let target: User | undefined;
    if (input.userId) {
      target = this.accounts.user(input.userId);
    } else if (input.handle) {
      target = this.searchByHandle(fromUserId, input.handle) ?? undefined;
      if (!target) {
        // 隐私关闭时也不能区分“不存在”和“不可搜索”，统一 404
        throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
      }
    }
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
    if (target.id === from.id) throw new HttpError(422, "SELF_FRIEND", "不能添加自己为好友");

    if (this.isBlockedBetween(from.id, target.id)) {
      throw new HttpError(403, "BLOCKED", "无法向该用户发送好友请求");
    }
    if (this.areFriends(from.id, target.id)) {
      throw new HttpError(409, "ALREADY_FRIENDS", "已经是好友");
    }
    const reverse = this.findPendingRequest(target.id, from.id);
    if (reverse) {
      // 对方已经发过请求：直接接受，避免双挂起
      const contact = await this.acceptRequest(from.id, reverse.id);
      const updated = this.getRequestRecord(reverse.id) ?? { ...reverse, status: "accepted" as const };
      return { request: this.toRequestView(updated), autoAccepted: contact };
    }
    const existing = this.findPendingRequest(from.id, target.id);
    if (existing) {
      throw new HttpError(409, "REQUEST_PENDING", "好友请求已发送，等待对方处理");
    }
    const targetPrivacy = this.privacyOf(target.id);
    if (targetPrivacy.requestPolicy === "nobody") {
      throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方暂不接收好友请求");
    }
    if (targetPrivacy.requestPolicy === "link-only") {
      throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方仅接受好友邀请链接");
    }
    const now = Date.now();
    const message = input.message?.trim().slice(0, 200);
    const record: FriendRequestRecord = {
      id: randomUUID(),
      fromUserId: from.id,
      toUserId: target.id,
      status: "pending",
      ...(message ? { message } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.db.run(
      `INSERT INTO friend_requests (${REQUEST_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.fromUserId,
      record.toUserId,
      record.message ?? null,
      record.status,
      isoFromMs(record.createdAt),
      null,
      isoFromMs(record.updatedAt),
    );
    return { request: this.toRequestView(record) };
  }

  async acceptRequest(userId: string, requestId: string): Promise<FriendContactView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const record = this.getRequestRecord(requestId);
      if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
      if (record.toUserId !== userId) {
        throw new HttpError(403, "FORBIDDEN", "只能处理发给自己的好友请求");
      }
      if (record.status !== "pending") {
        throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
      }
      if (this.isBlockedBetween(record.fromUserId, record.toUserId)) {
        throw new HttpError(403, "BLOCKED", "无法接受该好友请求");
      }
      const now = Date.now();
      const ts = isoFromMs(now);
      this.db.run(
        "UPDATE friend_requests SET status = 'accepted', updated_at = ?, responded_at = ? WHERE id = ?",
        ts,
        ts,
        record.id,
      );
      const [userA, userB] = pairKey(record.fromUserId, record.toUserId);
      if (!this.areFriends(userA, userB)) {
        this.insertFriendship(userA, userB, now);
      }
      // 清理同一对用户的其它 pending 请求
      this.db.run(
        `UPDATE friend_requests
         SET status = 'cancelled', updated_at = ?, responded_at = ?
         WHERE status = 'pending'
           AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
        ts,
        ts,
        userA,
        userB,
        userB,
        userA,
      );
      return this.friendView(userId, record.fromUserId);
    });
  }

  async rejectRequest(userId: string, requestId: string): Promise<FriendRequestView> {
    this.ensureSchema();
    const record = this.getRequestRecord(requestId);
    if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
    if (record.toUserId !== userId) {
      throw new HttpError(403, "FORBIDDEN", "只能处理发给自己的好友请求");
    }
    if (record.status !== "pending") {
      throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
    }
    const now = Date.now();
    const ts = isoFromMs(now);
    this.db.run(
      "UPDATE friend_requests SET status = 'rejected', updated_at = ?, responded_at = ? WHERE id = ?",
      ts,
      ts,
      record.id,
    );
    return this.toRequestView({ ...record, status: "rejected", updatedAt: now });
  }

  async cancelRequest(userId: string, requestId: string): Promise<FriendRequestView> {
    this.ensureSchema();
    const record = this.getRequestRecord(requestId);
    if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
    if (record.fromUserId !== userId) {
      throw new HttpError(403, "FORBIDDEN", "只能撤回自己的好友请求");
    }
    if (record.status !== "pending") {
      throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
    }
    const now = Date.now();
    const ts = isoFromMs(now);
    this.db.run(
      "UPDATE friend_requests SET status = 'cancelled', updated_at = ?, responded_at = ? WHERE id = ?",
      ts,
      ts,
      record.id,
    );
    return this.toRequestView({ ...record, status: "cancelled", updatedAt: now });
  }

  // ---- friendships / contacts ----

  private getFriendRow(ownerUserId: string, friendUserId: string): FriendRow | undefined {
    return this.db.get<FriendRow>(
      `SELECT ${FRIEND_COLUMNS} FROM friends WHERE user_id = ? AND friend_user_id = ?`,
      ownerUserId,
      friendUserId,
    );
  }

  private getFriendshipCreatedAt(a: string, b: string): number | undefined {
    const row = this.db.get<{ created_at: string | null }>(
      `SELECT created_at FROM friends
       WHERE status = 'accepted'
         AND ((user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?))
       ORDER BY rowid ASC LIMIT 1`,
      a,
      b,
      b,
      a,
    );
    return row ? optionalTimestampMs(row.created_at) : undefined;
  }

  private insertFriendship(a: string, b: string, createdAt: number): void {
    const [userA, userB] = pairKey(a, b);
    const ts = isoFromMs(createdAt);
    for (const [owner, friend] of [
      [userA, userB],
      [userB, userA],
    ] as const) {
      this.db.run(
        `INSERT OR IGNORE INTO friends (${FRIEND_COLUMNS})
         VALUES (?, ?, NULL, 'accepted', ?, ?, NULL, 0, NULL)`,
        owner,
        friend,
        ts,
        ts,
      );
    }
  }

  private friendView(userId: string, friendUserId: string): FriendContactView {
    const friend = this.accounts.requireUserById(friendUserId);
    const friendshipCreatedAt = this.getFriendshipCreatedAt(userId, friendUserId);
    const pref = this.getFriendRow(userId, friendUserId);
    const remark =
      pref && typeof pref.remark === "string" && pref.remark ? pref.remark : undefined;
    const groupId =
      pref && typeof pref.group_id === "string" && pref.group_id ? pref.group_id : undefined;
    const pinned = pref ? Number(pref.pinned ?? 0) > 0 : false;
    const rawOrder =
      pref && pref.sort_order !== null && pref.sort_order !== undefined
        ? Number(pref.sort_order)
        : null;
    const order = rawOrder !== null && Number.isFinite(rawOrder) ? rawOrder : undefined;
    return {
      user: friend,
      friendSince: friendshipCreatedAt ?? Date.now(),
      ...(remark ? { remark } : {}),
      ...(groupId ? { groupId } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(order !== undefined ? { order } : {}),
      online: this.privacyOf(friendUserId).showOnline && this.presence.isOnline(friendUserId),
    };
  }

  friendUserIds(userId: string): string[] {
    this.ensureSchema();
    const rows = this.db.all<{ fid: string }>(
      `SELECT fid FROM (
         SELECT friend_user_id AS fid, rowid AS rid FROM friends
           WHERE user_id = ? AND status = 'accepted'
         UNION ALL
         SELECT user_id AS fid, rowid AS rid FROM friends
           WHERE friend_user_id = ? AND status = 'accepted'
       ) GROUP BY fid ORDER BY MIN(rid) ASC`,
      userId,
      userId,
    );
    const ids: string[] = [];
    for (const row of rows) {
      if (typeof row.fid !== "string" || !row.fid) continue;
      if (this.accounts.user(row.fid) !== undefined) ids.push(row.fid);
    }
    return ids;
  }

  listFriends(userId: string): FriendContactView[] {
    return this.friendUserIds(userId)
      .map((id) => this.friendView(userId, id))
      .sort((a, b) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;
        const ao = a.order ?? Number.POSITIVE_INFINITY;
        const bo = b.order ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
        return (a.remark ?? a.user.name).localeCompare(b.remark ?? b.user.name, "zh-CN");
      });
  }

  async removeFriend(userId: string, friendUserId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      const [a, b] = pairKey(userId, friendUserId);
      const result = this.db.run(
        `DELETE FROM friends
         WHERE (user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?)`,
        a,
        b,
        b,
        a,
      );
      if (result.changes === 0) {
        throw new HttpError(404, "NOT_FRIENDS", "对方不是你的好友");
      }
    });
  }

  // ---- blocks ----

  async blockUser(userId: string, targetUserId: string): Promise<void> {
    this.ensureSchema();
    if (userId === targetUserId) throw new HttpError(422, "SELF_BLOCK", "不能拉黑自己");
    this.accounts.requireUserById(targetUserId);
    this.db.transaction(() => {
      const now = Date.now();
      if (!this.hasBlocked(userId, targetUserId)) {
        this.db.run(
          "INSERT OR IGNORE INTO blocks (blocker_user_id, blocked_user_id, created_at) VALUES (?, ?, ?)",
          userId,
          targetUserId,
          isoFromMs(now),
        );
      }
      // 拉黑同时解除好友关系与待处理请求
      const [a, b] = pairKey(userId, targetUserId);
      this.db.run(
        `DELETE FROM friends
         WHERE (user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?)`,
        a,
        b,
        b,
        a,
      );
      const ts = isoFromMs(now);
      this.db.run(
        `UPDATE friend_requests
         SET status = 'cancelled', updated_at = ?, responded_at = ?
         WHERE status = 'pending'
           AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
        ts,
        ts,
        a,
        b,
        b,
        a,
      );
    });
  }

  async unblockUser(userId: string, targetUserId: string): Promise<void> {
    this.ensureSchema();
    this.db.run(
      "DELETE FROM blocks WHERE blocker_user_id = ? AND blocked_user_id = ?",
      userId,
      targetUserId,
    );
  }

  listBlocks(userId: string): User[] {
    this.ensureSchema();
    const rows = this.db.all<Pick<BlockRow, "blocked_user_id"> & { rowid?: number }>(
      "SELECT blocked_user_id FROM blocks WHERE blocker_user_id = ? ORDER BY rowid ASC",
      userId,
    );
    const users: User[] = [];
    for (const row of rows) {
      if (typeof row.blocked_user_id !== "string" || !row.blocked_user_id) continue;
      const user = this.accounts.user(row.blocked_user_id);
      if (user) users.push(user);
    }
    return users;
  }

  // ---- groups ----

  private listGroupRecords(userId: string): FriendGroupRecord[] {
    const rows = this.db.all<FriendGroupRow>(
      `SELECT ${GROUP_COLUMNS} FROM friend_groups WHERE user_id = ? ORDER BY rowid ASC`,
      userId,
    );
    const records: FriendGroupRecord[] = [];
    for (const row of rows) {
      const record = mapGroupRow(row);
      if (record && record.ownerUserId === userId) records.push(record);
    }
    records.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    return records;
  }

  listGroups(userId: string): FriendGroupView[] {
    this.ensureSchema();
    return this.listGroupRecords(userId).map(groupView);
  }

  private validateGroupName(userId: string, name: string, exceptId?: string): string {
    const value = name.trim();
    if (!value) throw new HttpError(422, "EMPTY_GROUP_NAME", "分组名不能为空");
    if (value.length > 24) throw new HttpError(422, "GROUP_NAME_TOO_LONG", "分组名不能超过 24 个字符");
    const duplicate = this.listGroupRecords(userId).some(
      (group) =>
        group.id !== exceptId && group.name.toLowerCase() === value.toLowerCase(),
    );
    if (duplicate) throw new HttpError(409, "GROUP_EXISTS", "已有同名分组");
    return value;
  }

  async createGroup(userId: string, name: string): Promise<FriendGroupView> {
    this.ensureSchema();
    const value = this.validateGroupName(userId, name);
    const now = Date.now();
    const maxOrder = this.listGroupRecords(userId).reduce(
      (max, group) => Math.max(max, group.order),
      -1,
    );
    const record: FriendGroupRecord = {
      id: randomUUID(),
      ownerUserId: userId,
      name: value,
      order: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };
    this.db.run(
      `INSERT INTO friend_groups (${GROUP_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
      record.id,
      record.ownerUserId,
      record.name,
      isoFromMs(record.createdAt),
      isoFromMs(record.updatedAt),
      record.order,
    );
    return groupView(record);
  }

  private ownGroup(userId: string, groupId: string): FriendGroupRecord {
    const row = this.db.get<FriendGroupRow>(
      `SELECT ${GROUP_COLUMNS} FROM friend_groups WHERE id = ? AND user_id = ?`,
      groupId,
      userId,
    );
    const record = row ? mapGroupRow(row) : null;
    if (!record || record.ownerUserId !== userId) {
      throw new HttpError(404, "GROUP_NOT_FOUND", "分组不存在");
    }
    return record;
  }

  async renameGroup(userId: string, groupId: string, name: string): Promise<FriendGroupView> {
    this.ensureSchema();
    const group = this.ownGroup(userId, groupId);
    const next = this.validateGroupName(userId, name, groupId);
    const now = Date.now();
    this.db.run(
      "UPDATE friend_groups SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      next,
      isoFromMs(now),
      group.id,
      userId,
    );
    return groupView({ ...group, name: next, updatedAt: now });
  }

  async deleteGroup(userId: string, groupId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      this.ownGroup(userId, groupId);
      const now = Date.now();
      // 分组里的好友回到“未分组”
      this.db.run(
        "UPDATE friends SET group_id = NULL, updated_at = ? WHERE user_id = ? AND group_id = ?",
        isoFromMs(now),
        userId,
        groupId,
      );
      this.db.run("DELETE FROM friend_groups WHERE id = ? AND user_id = ?", groupId, userId);
    });
  }

  async reorderGroups(userId: string, groupIds: string[]): Promise<FriendGroupView[]> {
    this.ensureSchema();
    this.db.transaction(() => {
      const own = this.listGroupRecords(userId);
      const ownIds = new Set(own.map((group) => group.id));
      if (groupIds.length !== own.length || groupIds.some((id) => !ownIds.has(id))) {
        throw new HttpError(422, "INVALID_GROUP_ORDER", "分组顺序不完整");
      }
      const now = Date.now();
      const ts = isoFromMs(now);
      for (const [index, id] of groupIds.entries()) {
        this.db.run(
          "UPDATE friend_groups SET sort_order = ?, updated_at = ? WHERE id = ? AND user_id = ?",
          index,
          ts,
          id,
          userId,
        );
      }
    });
    return this.listGroups(userId);
  }

  // ---- contact prefs ----

  async updateContact(
    userId: string,
    friendUserId: string,
    input: {
      remark?: string | null;
      groupId?: string | null;
      pinned?: boolean;
      order?: number | null;
    },
  ): Promise<FriendContactView> {
    this.ensureSchema();
    if (!this.areFriends(userId, friendUserId)) {
      throw new HttpError(404, "NOT_FRIENDS", "对方不是你的好友");
    }
    if (input.groupId) this.ownGroup(userId, input.groupId);
    this.db.transaction(() => {
      let row = this.getFriendRow(userId, friendUserId);
      if (!row) {
        const createdAt = this.getFriendshipCreatedAt(userId, friendUserId) ?? Date.now();
        const ts = isoFromMs(createdAt);
        this.db.run(
          `INSERT OR IGNORE INTO friends (${FRIEND_COLUMNS})
           VALUES (?, ?, NULL, 'accepted', ?, ?, NULL, 0, NULL)`,
          userId,
          friendUserId,
          ts,
          ts,
        );
        row = this.getFriendRow(userId, friendUserId);
      }
      let remark =
        row && typeof row.remark === "string" && row.remark ? row.remark : null;
      let groupId =
        row && typeof row.group_id === "string" && row.group_id ? row.group_id : null;
      let pinned = row && Number(row.pinned ?? 0) > 0 ? 1 : 0;
      let sortOrder: number | null =
        row && row.sort_order !== null && row.sort_order !== undefined &&
        Number.isFinite(Number(row.sort_order))
          ? Number(row.sort_order)
          : null;
      if (input.remark !== undefined) {
        const nextRemark = input.remark?.trim().slice(0, 32);
        remark = nextRemark ? nextRemark : null;
      }
      if (input.groupId !== undefined) {
        groupId = input.groupId ? input.groupId : null;
      }
      if (typeof input.pinned === "boolean") {
        pinned = input.pinned ? 1 : 0;
      }
      if (input.order !== undefined) {
        sortOrder =
          typeof input.order === "number" && Number.isFinite(input.order)
            ? input.order
            : null;
      }
      const now = Date.now();
      this.db.run(
        `UPDATE friends
         SET remark = ?, group_id = ?, pinned = ?, sort_order = ?, updated_at = ?
         WHERE user_id = ? AND friend_user_id = ?`,
        remark,
        groupId,
        pinned,
        sortOrder,
        isoFromMs(now),
        userId,
        friendUserId,
      );
    });
    return this.friendView(userId, friendUserId);
  }

  // ---- friend invites ----

  private friendInviteSummary(record: FriendInviteRecord): FriendInviteSummary {
    const now = Date.now();
    const status: FriendInviteSummary["status"] = record.revokedAt
      ? "revoked"
      : record.usedCount >= record.maxUses
        ? "used"
        : record.expiresAt <= now
          ? "expired"
          : "pending";
    return {
      id: record.id,
      createdBy: record.ownerUserId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      maxUses: record.maxUses,
      usedCount: record.usedCount,
      status,
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    };
  }

  async createFriendInvite(
    userId: string,
    input: { expiresInMs?: number; maxUses?: number } = {},
  ): Promise<FriendInviteView> {
    this.ensureSchema();
    this.accounts.requireUserById(userId);
    return this.db.transaction(() => {
      const now = Date.now();
      // 清理过期/撤销超过 7 天的邀请，避免表无限增长
      const cutoff = isoFromMs(now - FRIEND_INVITE_RETENTION_MS);
      this.db.run(
        `DELETE FROM friend_invites
         WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)`,
        cutoff,
        cutoff,
      );
      const rows = this.db.all<FriendInviteRow>(
        `SELECT ${INVITE_COLUMNS} FROM friend_invites
         WHERE owner_user_id = ? ORDER BY rowid ASC`,
        userId,
      );
      let activeInvites = 0;
      for (const row of rows) {
        const invite = mapInviteRow(row);
        if (!invite) continue;
        if (
          invite.ownerUserId === userId &&
          invite.revokedAt === undefined &&
          invite.expiresAt > now &&
          invite.usedCount < invite.maxUses
        ) {
          activeInvites += 1;
        }
      }
      if (activeInvites >= FRIEND_INVITE_MAX_ACTIVE) {
        throw new HttpError(409, "TOO_MANY_INVITES", "进行中的好友邀请过多，请先撤销部分邀请");
      }
      const rawTtl = input.expiresInMs ?? FRIEND_INVITE_DEFAULT_TTL_MS;
      const ttl = Math.max(
        FRIEND_INVITE_MIN_TTL_MS,
        Math.min(
          Number.isFinite(rawTtl) ? rawTtl : FRIEND_INVITE_DEFAULT_TTL_MS,
          FRIEND_INVITE_MAX_TTL_MS,
        ),
      );
      const maxUsesRaw = input.maxUses ?? 20;
      const maxUses = Number.isFinite(maxUsesRaw)
        ? Math.max(1, Math.min(Math.floor(maxUsesRaw), 100))
        : 20;
      const token = randomBytes(24).toString("hex");
      const record: FriendInviteRecord = {
        id: "finv-" + randomUUID(),
        ownerUserId: userId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        createdAt: now,
        expiresAt: now + ttl,
        maxUses,
        usedCount: 0,
      };
      this.db.run(
        `INSERT INTO friend_invites (${INVITE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.id,
        record.ownerUserId,
        record.tokenHash,
        isoFromMs(record.createdAt),
        isoFromMs(record.expiresAt),
        record.maxUses,
        record.usedCount,
        null,
        null,
      );
      return {
        id: record.id,
        token,
        expiresAt: record.expiresAt,
        maxUses: record.maxUses,
        createdAt: record.createdAt,
      };
    });
  }

  listFriendInvites(userId: string): FriendInviteSummary[] {
    this.ensureSchema();
    const rows = this.db.all<FriendInviteRow>(
      `SELECT ${INVITE_COLUMNS} FROM friend_invites WHERE owner_user_id = ? ORDER BY rowid ASC`,
      userId,
    );
    const records: FriendInviteRecord[] = [];
    for (const row of rows) {
      const record = mapInviteRow(row);
      if (record && record.ownerUserId === userId) records.push(record);
    }
    return records
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((record) => this.friendInviteSummary(record));
  }

  async revokeFriendInvite(userId: string, inviteId: string): Promise<FriendInviteSummary> {
    this.ensureSchema();
    const row = this.db.get<FriendInviteRow>(
      `SELECT ${INVITE_COLUMNS} FROM friend_invites WHERE id = ? AND owner_user_id = ?`,
      inviteId,
      userId,
    );
    const invite = row ? mapInviteRow(row) : null;
    if (!invite || invite.ownerUserId !== userId) {
      throw new HttpError(404, "INVITE_NOT_FOUND", "好友邀请不存在");
    }
    if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
    if (invite.usedCount >= invite.maxUses) {
      throw new HttpError(409, "INVITE_USED", "邀请已用完，无法撤销");
    }
    if (invite.expiresAt <= Date.now()) {
      throw new HttpError(409, "INVITE_EXPIRED", "邀请已过期");
    }
    const now = Date.now();
    this.db.run(
      "UPDATE friend_invites SET revoked_at = ? WHERE id = ?",
      isoFromMs(now),
      invite.id,
    );
    return this.friendInviteSummary({ ...invite, revokedAt: now });
  }

  async acceptFriendInvite(userId: string, token: string): Promise<FriendContactView> {
    this.ensureSchema();
    const value = token.trim();
    if (!value || value.length > 256) {
      throw new HttpError(404, "INVITE_NOT_FOUND", "邀请链接无效");
    }
    const tokenHash = createHash("sha256").update(value).digest("hex");
    return this.db.transaction(() => {
      const row = this.db.get<FriendInviteRow>(
        `SELECT ${INVITE_COLUMNS} FROM friend_invites WHERE token_hash = ? LIMIT 1`,
        tokenHash,
      );
      const invite = row ? mapInviteRow(row) : null;
      if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请链接无效");
      if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
      if (invite.expiresAt <= Date.now()) {
        throw new HttpError(410, "INVITE_EXPIRED", "邀请已过期");
      }
      const owner = this.accounts.requireUserById(invite.ownerUserId);
      if (owner.id === userId) throw new HttpError(422, "SELF_FRIEND", "不能添加自己为好友");
      if (this.isBlockedBetween(userId, owner.id)) {
        throw new HttpError(403, "BLOCKED", "无法添加该用户为好友");
      }
      if (this.privacyOf(owner.id).requestPolicy === "nobody") {
        throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方暂不接收好友请求");
      }
      if (this.areFriends(userId, owner.id)) {
        return this.friendView(userId, owner.id);
      }
      const acceptedBy = invite.acceptedBy ? [...invite.acceptedBy] : [];
      let usedCount = invite.usedCount;
      if (!acceptedBy.includes(userId)) {
        if (usedCount >= invite.maxUses) {
          throw new HttpError(409, "INVITE_USED", "邀请链接已用完");
        }
        acceptedBy.push(userId);
        usedCount += 1;
        this.db.run(
          "UPDATE friend_invites SET used_count = ?, accepted_by_json = ? WHERE id = ?",
          usedCount,
          JSON.stringify(acceptedBy),
          invite.id,
        );
      }
      const now = Date.now();
      const [userA, userB] = pairKey(userId, owner.id);
      if (!this.areFriends(userA, userB)) {
        this.insertFriendship(userA, userB, now);
      }
      const ts = isoFromMs(now);
      this.db.run(
        `UPDATE friend_requests
         SET status = 'accepted', updated_at = ?, responded_at = ?
         WHERE status = 'pending'
           AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
        ts,
        ts,
        userA,
        userB,
        userB,
        userA,
      );
      return this.friendView(userId, owner.id);
    });
  }

  // ---- cleanup ----

  async cleanupUser(userId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM friends WHERE user_id = ? OR friend_user_id = ?",
        userId,
        userId,
      );
      this.db.run(
        "DELETE FROM friend_requests WHERE from_user_id = ? OR to_user_id = ?",
        userId,
        userId,
      );
      this.db.run(
        "DELETE FROM blocks WHERE blocker_user_id = ? OR blocked_user_id = ?",
        userId,
        userId,
      );
      this.db.run("DELETE FROM friend_groups WHERE user_id = ?", userId);
      // 其他用户邀请中移除该用户（保留已使用次数）
      const inviteRows = this.db.all<Pick<FriendInviteRow, "id" | "accepted_by_json">>(
        "SELECT id, accepted_by_json FROM friend_invites WHERE accepted_by_json IS NOT NULL",
      );
      for (const row of inviteRows) {
        const acceptedBy = parseAcceptedBy(row.accepted_by_json);
        if (!acceptedBy || !acceptedBy.includes(userId)) continue;
        const next = acceptedBy.filter((id) => id !== userId);
        this.db.run(
          "UPDATE friend_invites SET accepted_by_json = ? WHERE id = ?",
          JSON.stringify(next),
          String(row.id),
        );
      }
      this.db.run("DELETE FROM friend_invites WHERE owner_user_id = ?", userId);
      this.db.run("DELETE FROM social_privacy WHERE user_id = ?", userId);
    });
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON gateway-social.json → SQLite 的导入（仅在 SQLite 社交表为空时执行）
// ---------------------------------------------------------------------------

export interface LegacySocialImportResult {
  friendships: number;
  requests: number;
  blocks: number;
  groups: number;
  contacts: number;
  friendInvites: number;
  privacy: number;
  skipped: number;
}

/**
 * SQLite 社交表全部为空且 dataDir 下存在旧版 gateway-social.json 时，导入
 * 分组、好友关系、联系人偏好、好友请求、拉黑、邀请与隐私设置。
 * 保留 tokenHash、时间戳与关系；孤立/格式错误的记录跳过并计数。
 */
export function importLegacySocialJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacySocialImportResult | null {
  const { dataDir, db } = options;
  const file = path.join(dataDir, "gateway-social.json");
  if (!existsSync(file)) return null;
  new MigrationRunner(db, gatewaySocialMigrations).migrate();

  const tables = [
    "friend_groups",
    "friends",
    "friend_requests",
    "blocks",
    "friend_invites",
    "social_privacy",
  ];
  let existingRows = 0;
  for (const table of tables) {
    const row = db.get<{ count: number | bigint }>(`SELECT COUNT(*) AS count FROM ${table}`);
    existingRows += Number(row?.count ?? 0);
  }
  if (existingRows > 0) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Failed to read legacy gateway-social.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) {
    throw new Error("Legacy gateway-social.json must be a JSON object");
  }

  const result: LegacySocialImportResult = {
    friendships: 0,
    requests: 0,
    blocks: 0,
    groups: 0,
    contacts: 0,
    friendInvites: 0,
    privacy: 0,
    skipped: 0,
  };
  const knownUsers = new Set<string>(
    db.all<{ id: string }>("SELECT id FROM users").map((row) => String(row.id)),
  );
  const knownGroups = new Set<string>();
  const knownPairs = new Set<string>();
  const now = Date.now();

  db.transaction(() => {
    // ---- privacy ----
    if (isRecord(raw.privacy)) {
      for (const [userId, value] of Object.entries(raw.privacy)) {
        if (!knownUsers.has(userId) || !isRecord(value)) {
          result.skipped += 1;
          continue;
        }
        const searchable =
          typeof value.searchableByHandle === "boolean" ? value.searchableByHandle : true;
        const showOnline = typeof value.showOnline === "boolean" ? value.showOnline : true;
        const policy = isPrivacyPolicy(value.requestPolicy)
          ? value.requestPolicy
          : "everyone";
        const changes = db.run(
          `INSERT OR IGNORE INTO social_privacy
             (user_id, searchable_by_handle, request_policy, show_online, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          userId,
          searchable ? 1 : 0,
          policy,
          showOnline ? 1 : 0,
          isoFromMs(now),
        ).changes;
        if (changes > 0) result.privacy += 1;
        else result.skipped += 1;
      }
    } else if (hasOwn(raw, "privacy") && raw.privacy !== undefined && raw.privacy !== null) {
      result.skipped += 1;
    }

    // ---- groups ----
    const groupsRaw = Array.isArray(raw.groups) ? raw.groups : [];
    if (hasOwn(raw, "groups") && !Array.isArray(raw.groups)) result.skipped += 1;
    for (const entry of groupsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const ownerUserId =
        nonEmptyString(entry.ownerUserId) ?? nonEmptyString(entry.owner_user_id) ?? nonEmptyString(entry.userId);
      const name = nonEmptyString(entry.name);
      if (!id || !ownerUserId || !name || !knownUsers.has(ownerUserId)) {
        result.skipped += 1;
        continue;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const updatedAt =
        parseTimestampMs(entry.updatedAt) ?? parseTimestampMs(entry.updated_at) ?? createdAt;
      const rawOrder = Number(entry.order);
      const order = Number.isFinite(rawOrder) ? rawOrder : 0;
      const changes = db.run(
        `INSERT OR IGNORE INTO friend_groups
           (id, user_id, name, created_at, updated_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        ownerUserId,
        name,
        isoFromMs(createdAt),
        isoFromMs(updatedAt),
        order,
      ).changes;
      if (changes > 0) {
        result.groups += 1;
        knownGroups.add(id);
      } else {
        result.skipped += 1;
      }
    }

    // ---- friendships (JSON 无向 -> 基线 friends 对称两行) ----
    const friendshipsRaw = Array.isArray(raw.friendships) ? raw.friendships : [];
    if (hasOwn(raw, "friendships") && !Array.isArray(raw.friendships)) result.skipped += 1;
    for (const entry of friendshipsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const rawA = nonEmptyString(entry.userA) ?? nonEmptyString(entry.user_a);
      const rawB = nonEmptyString(entry.userB) ?? nonEmptyString(entry.user_b);
      if (!rawA || !rawB || rawA === rawB || !knownUsers.has(rawA) || !knownUsers.has(rawB)) {
        result.skipped += 1;
        continue;
      }
      const [userA, userB] = pairKey(rawA, rawB);
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const ts = isoFromMs(createdAt);
      let inserted = 0;
      for (const [owner, friend] of [
        [userA, userB],
        [userB, userA],
      ] as const) {
        inserted += db.run(
          `INSERT OR IGNORE INTO friends (${FRIEND_COLUMNS})
           VALUES (?, ?, NULL, 'accepted', ?, ?, NULL, 0, NULL)`,
          owner,
          friend,
          ts,
          ts,
        ).changes;
      }
      if (inserted > 0) {
        result.friendships += 1;
        knownPairs.add(`${userA}|${userB}`);
      } else {
        result.skipped += 1;
      }
    }

    // ---- contacts (偏好只写入 owner 方向的行) ----
    const contactsRaw = Array.isArray(raw.contacts) ? raw.contacts : [];
    if (hasOwn(raw, "contacts") && !Array.isArray(raw.contacts)) result.skipped += 1;
    for (const entry of contactsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const ownerUserId =
        nonEmptyString(entry.ownerUserId) ?? nonEmptyString(entry.owner_user_id);
      const friendUserId =
        nonEmptyString(entry.friendUserId) ?? nonEmptyString(entry.friend_user_id);
      if (
        !ownerUserId ||
        !friendUserId ||
        ownerUserId === friendUserId ||
        !knownUsers.has(ownerUserId) ||
        !knownUsers.has(friendUserId)
      ) {
        result.skipped += 1;
        continue;
      }
      const [userA, userB] = pairKey(ownerUserId, friendUserId);
      if (!knownPairs.has(`${userA}|${userB}`)) {
        result.skipped += 1;
        continue;
      }
      let groupId = nonEmptyString(entry.groupId) ?? nonEmptyString(entry.group_id);
      if (groupId) {
        const owned = db.get<{ id: string }>(
          "SELECT id FROM friend_groups WHERE id = ? AND user_id = ?",
          groupId,
          ownerUserId,
        );
        if (!owned || !knownGroups.has(groupId)) {
          groupId = null;
          result.skipped += 1;
        }
      }
      const remark =
        typeof entry.remark === "string" && entry.remark.length > 0 ? entry.remark : null;
      const pinned = entry.pinned === true ? 1 : 0;
      const rawSort = Number(entry.order);
      const sortOrder =
        entry.order !== undefined && entry.order !== null && Number.isFinite(rawSort)
          ? rawSort
          : null;
      const updatedAt =
        parseTimestampMs(entry.updatedAt) ?? parseTimestampMs(entry.updated_at) ?? now;
      const changes = db.run(
        `UPDATE friends
         SET remark = ?, group_id = ?, pinned = ?, sort_order = ?, updated_at = ?
         WHERE user_id = ? AND friend_user_id = ?`,
        remark,
        groupId,
        pinned,
        sortOrder,
        isoFromMs(updatedAt),
        ownerUserId,
        friendUserId,
      ).changes;
      if (changes > 0) result.contacts += 1;
      else result.skipped += 1;
    }

    // ---- requests ----
    const requestsRaw = Array.isArray(raw.requests) ? raw.requests : [];
    if (hasOwn(raw, "requests") && !Array.isArray(raw.requests)) result.skipped += 1;
    for (const entry of requestsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const fromUserId =
        nonEmptyString(entry.fromUserId) ?? nonEmptyString(entry.from_user_id);
      const toUserId = nonEmptyString(entry.toUserId) ?? nonEmptyString(entry.to_user_id);
      if (
        !id ||
        !fromUserId ||
        !toUserId ||
        fromUserId === toUserId ||
        !knownUsers.has(fromUserId) ||
        !knownUsers.has(toUserId)
      ) {
        result.skipped += 1;
        continue;
      }
      let status: FriendRequestStatus = "pending";
      if (entry.status !== undefined && entry.status !== null) {
        if (isRequestStatus(entry.status)) status = entry.status;
        else {
          result.skipped += 1;
          continue;
        }
      }
      const message =
        typeof entry.message === "string" && entry.message.length > 0 ? entry.message : null;
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const updatedAt =
        parseTimestampMs(entry.updatedAt) ??
        parseTimestampMs(entry.updated_at) ??
        parseTimestampMs(entry.respondedAt) ??
        createdAt;
      const respondedAt = status === "pending" ? null : isoFromMs(updatedAt);
      const changes = db.run(
        `INSERT OR IGNORE INTO friend_requests (${REQUEST_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        fromUserId,
        toUserId,
        message,
        status,
        isoFromMs(createdAt),
        respondedAt,
        isoFromMs(updatedAt),
      ).changes;
      if (changes > 0) result.requests += 1;
      else result.skipped += 1;
    }

    // ---- blocks ----
    const blocksRaw = Array.isArray(raw.blocks) ? raw.blocks : [];
    if (hasOwn(raw, "blocks") && !Array.isArray(raw.blocks)) result.skipped += 1;
    for (const entry of blocksRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const blocker = nonEmptyString(entry.userId) ?? nonEmptyString(entry.user_id);
      const blocked =
        nonEmptyString(entry.blockedUserId) ??
        nonEmptyString(entry.blocked_user_id) ??
        nonEmptyString(entry.targetUserId);
      if (!blocker || !blocked || blocker === blocked || !knownUsers.has(blocker) || !knownUsers.has(blocked)) {
        result.skipped += 1;
        continue;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const changes = db.run(
        `INSERT OR IGNORE INTO blocks (blocker_user_id, blocked_user_id, created_at)
         VALUES (?, ?, ?)`,
        blocker,
        blocked,
        isoFromMs(createdAt),
      ).changes;
      if (changes > 0) result.blocks += 1;
      else result.skipped += 1;
    }

    // ---- friend invites ----
    const invitesRaw = Array.isArray(raw.friendInvites) ? raw.friendInvites : [];
    if (hasOwn(raw, "friendInvites") && !Array.isArray(raw.friendInvites)) result.skipped += 1;
    for (const entry of invitesRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const ownerUserId =
        nonEmptyString(entry.ownerUserId) ?? nonEmptyString(entry.owner_user_id);
      const tokenHash = nonEmptyString(entry.tokenHash) ?? nonEmptyString(entry.token_hash);
      if (!id || !ownerUserId || !tokenHash || !knownUsers.has(ownerUserId)) {
        result.skipped += 1;
        continue;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const expiresAt =
        parseTimestampMs(entry.expiresAt) ?? parseTimestampMs(entry.expires_at);
      if (expiresAt === null) {
        result.skipped += 1;
        continue;
      }
      const rawMax = Number(entry.maxUses);
      const maxUses = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : 20;
      const rawUsed = Number(entry.usedCount ?? 0);
      const usedCount = Number.isFinite(rawUsed) && rawUsed >= 0 ? Math.floor(rawUsed) : 0;
      let acceptedByJson: string | null = null;
      if (entry.acceptedBy !== undefined && entry.acceptedBy !== null) {
        if (Array.isArray(entry.acceptedBy)) {
          const accepted = entry.acceptedBy.filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          );
          acceptedByJson = JSON.stringify(accepted);
        } else {
          result.skipped += 1;
        }
      }
      const revokedAt =
        parseTimestampMs(entry.revokedAt) ?? parseTimestampMs(entry.revoked_at);
      const changes = db.run(
        `INSERT OR IGNORE INTO friend_invites (${INVITE_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        ownerUserId,
        tokenHash,
        isoFromMs(createdAt),
        isoFromMs(expiresAt),
        maxUses,
        usedCount,
        acceptedByJson,
        revokedAt === null ? null : isoFromMs(revokedAt),
      ).changes;
      if (changes > 0) result.friendInvites += 1;
      else result.skipped += 1;
    }
  });

  return result;
}
