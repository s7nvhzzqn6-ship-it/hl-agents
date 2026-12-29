import { randomUUID } from "node:crypto";
import type { SqliteDatabase, SqlValue } from "./database.ts";

export function nowIso(): string {
  return new Date().toISOString();
}

function asText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function asNullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asNumber(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : Number(value);
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isFinite(limit)) throw new Error(`Invalid limit: ${String(limit)}`);
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export interface UserRecord {
  id: string;
  username: string;
  role: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserInput {
  id?: string;
  username: string;
  role?: string;
  passwordHash: string;
  createdAt?: string;
}

export interface UserRepository {
  create(input: CreateUserInput): Promise<UserRecord>;
  findByUsername(username: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  list(options?: { limit?: number; offset?: number }): Promise<UserRecord[]>;
  updatePassword(id: string, passwordHash: string): Promise<boolean>;
  updateRole(id: string, role: string): Promise<boolean>;
  delete(id: string): Promise<boolean>;
}

interface UserRow {
  id: string;
  username: string;
  role: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
}

const USER_COLUMNS = "id, username, role, password_hash, created_at, updated_at";

function mapUserRow(row: UserRow): UserRecord {
  return {
    id: asText(row.id),
    username: asText(row.username),
    role: asText(row.role),
    passwordHash: asText(row.password_hash),
    createdAt: asText(row.created_at),
    updatedAt: asText(row.updated_at),
  };
}

export class SqliteUserRepository implements UserRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async create(input: CreateUserInput): Promise<UserRecord> {
    if (!input.username) throw new Error("username is required");
    const id = input.id ?? randomUUID();
    const role = input.role ?? "user";
    const now = input.createdAt ?? nowIso();
    this.db.run(
      `INSERT INTO users (${USER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.username,
      role,
      input.passwordHash,
      now,
      now,
    );
    const record = await this.findById(id);
    if (!record) throw new Error("Failed to read created user");
    return record;
  }

  async findByUsername(username: string): Promise<UserRecord | null> {
    const row = this.db.get<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE username = ?`,
      username,
    );
    return row ? mapUserRow(row) : null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    const row = this.db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, id);
    return row ? mapUserRow(row) : null;
  }

  async list(options: { limit?: number; offset?: number } = {}): Promise<UserRecord[]> {
    const limit = clampLimit(options.limit, 100, 1000);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const rows = this.db.all<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
    return rows.map(mapUserRow);
  }

  async updatePassword(id: string, passwordHash: string): Promise<boolean> {
    const result = this.db.run(
      "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
      passwordHash,
      nowIso(),
      id,
    );
    return result.changes > 0;
  }

  async updateRole(id: string, role: string): Promise<boolean> {
    const result = this.db.run(
      "UPDATE users SET role = ?, updated_at = ? WHERE id = ?",
      role,
      nowIso(),
      id,
    );
    return result.changes > 0;
  }

  async delete(id: string): Promise<boolean> {
    const result = this.db.run("DELETE FROM users WHERE id = ?", id);
    return result.changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionRecord {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  userAgent: string | null;
  revokedAt: string | null;
}

export interface CreateSessionInput {
  tokenHash: string;
  userId: string;
  expiresAt: string;
  createdAt?: string;
  lastSeenAt?: string | null;
  userAgent?: string | null;
}

export interface SessionRepository {
  create(input: CreateSessionInput): Promise<SessionRecord>;
  findByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  revoke(tokenHash: string, revokedAt?: string): Promise<boolean>;
  revokeAllForUser(userId: string, revokedAt?: string): Promise<number>;
  deleteExpired(now?: string): Promise<number>;
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string | null;
  user_agent: string | null;
  revoked_at: string | null;
}

const SESSION_COLUMNS =
  "token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, revoked_at";

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    tokenHash: asText(row.token_hash),
    userId: asText(row.user_id),
    createdAt: asText(row.created_at),
    expiresAt: asText(row.expires_at),
    lastSeenAt: asNullableText(row.last_seen_at),
    userAgent: asNullableText(row.user_agent),
    revokedAt: asNullableText(row.revoked_at),
  };
}

export class SqliteSessionRepository implements SessionRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async create(input: CreateSessionInput): Promise<SessionRecord> {
    if (!input.tokenHash) throw new Error("tokenHash is required");
    const createdAt = input.createdAt ?? nowIso();
    const lastSeenAt = input.lastSeenAt === undefined ? createdAt : input.lastSeenAt;
    this.db.run(
      `INSERT INTO sessions (${SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.tokenHash,
      input.userId,
      createdAt,
      input.expiresAt,
      lastSeenAt,
      input.userAgent ?? null,
      null,
    );
    const record = await this.findByTokenHash(input.tokenHash);
    if (!record) throw new Error("Failed to read created session");
    return record;
  }

  async findByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const row = this.db.get<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM sessions WHERE token_hash = ?`,
      tokenHash,
    );
    return row ? mapSessionRow(row) : null;
  }

  async revoke(tokenHash: string, revokedAt: string = nowIso()): Promise<boolean> {
    const result = this.db.run(
      "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      revokedAt,
      tokenHash,
    );
    return result.changes > 0;
  }

  async revokeAllForUser(userId: string, revokedAt: string = nowIso()): Promise<number> {
    const result = this.db.run(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      revokedAt,
      userId,
    );
    return result.changes;
  }

  async deleteExpired(now: string = nowIso()): Promise<number> {
    const result = this.db.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    return result.changes;
  }
}

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

export interface HostRecord {
  id: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version: string | null;
  endpoint: string | null;
  secretHash: string | null;
  desktopControlUserId: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  lastHeartbeatAt: string | null;
}

export interface CreateHostInput {
  id?: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version?: string | null;
  endpoint?: string | null;
  secretHash?: string | null;
  desktopControlUserId?: string | null;
  createdAt?: string;
}

export interface HostMemberRecord {
  hostId: string;
  userId: string;
  role: string;
  createdAt: string;
}

export interface HostRepository {
  create(input: CreateHostInput): Promise<HostRecord>;
  get(id: string): Promise<HostRecord | null>;
  listForUser(userId: string): Promise<HostRecord[]>;
  listAll(options?: { limit?: number; offset?: number }): Promise<HostRecord[]>;
  updateHeartbeat(id: string, at?: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  listMembers(hostId: string): Promise<HostMemberRecord[]>;
  upsertMember(hostId: string, userId: string, role: string): Promise<HostMemberRecord>;
  removeMember(hostId: string, userId: string): Promise<boolean>;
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
}

interface HostMemberRow {
  host_id: string;
  user_id: string;
  role: string;
  created_at: string;
}

const HOST_COLUMNS =
  "id, owner_user_id, name, platform, version, endpoint, secret_hash, desktop_control_user_id, created_at, last_seen_at, last_heartbeat_at";

function mapHostRow(row: HostRow): HostRecord {
  return {
    id: asText(row.id),
    ownerUserId: asText(row.owner_user_id),
    name: asText(row.name),
    platform: asText(row.platform),
    version: asNullableText(row.version),
    endpoint: asNullableText(row.endpoint),
    secretHash: asNullableText(row.secret_hash),
    desktopControlUserId: asNullableText(row.desktop_control_user_id),
    createdAt: asText(row.created_at),
    lastSeenAt: asNullableText(row.last_seen_at),
    lastHeartbeatAt: asNullableText(row.last_heartbeat_at),
  };
}

function mapHostMemberRow(row: HostMemberRow): HostMemberRecord {
  return {
    hostId: asText(row.host_id),
    userId: asText(row.user_id),
    role: asText(row.role),
    createdAt: asText(row.created_at),
  };
}

export class SqliteHostRepository implements HostRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async create(input: CreateHostInput): Promise<HostRecord> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? nowIso();
    this.db.run(
      `INSERT INTO hosts (id, owner_user_id, name, platform, version, endpoint, secret_hash, desktop_control_user_id, created_at, last_seen_at, last_heartbeat_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.ownerUserId,
      input.name,
      input.platform,
      input.version ?? null,
      input.endpoint ?? null,
      input.secretHash ?? null,
      input.desktopControlUserId ?? null,
      createdAt,
      null,
      null,
    );
    const record = await this.get(id);
    if (!record) throw new Error("Failed to read created host");
    return record;
  }

  async get(id: string): Promise<HostRecord | null> {
    const row = this.db.get<HostRow>(`SELECT ${HOST_COLUMNS} FROM hosts WHERE id = ?`, id);
    return row ? mapHostRow(row) : null;
  }

  async listForUser(userId: string): Promise<HostRecord[]> {
    const rows = this.db.all<HostRow>(
      `SELECT DISTINCT h.${HOST_COLUMNS.replaceAll(", ", ", h.")}
       FROM hosts h
       LEFT JOIN host_members m ON m.host_id = h.id AND m.user_id = ?
       WHERE h.owner_user_id = ? OR m.user_id IS NOT NULL
       ORDER BY h.created_at ASC, h.id ASC`,
      userId,
      userId,
    );
    return rows.map(mapHostRow);
  }

  async listAll(options: { limit?: number; offset?: number } = {}): Promise<HostRecord[]> {
    const limit = clampLimit(options.limit, 100, 1000);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const rows = this.db.all<HostRow>(
      `SELECT ${HOST_COLUMNS} FROM hosts ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
    return rows.map(mapHostRow);
  }

  async updateHeartbeat(id: string, at: string = nowIso()): Promise<boolean> {
    const result = this.db.run(
      "UPDATE hosts SET last_seen_at = ?, last_heartbeat_at = ? WHERE id = ?",
      at,
      at,
      id,
    );
    return result.changes > 0;
  }

  async remove(id: string): Promise<boolean> {
    const result = this.db.run("DELETE FROM hosts WHERE id = ?", id);
    return result.changes > 0;
  }

  async listMembers(hostId: string): Promise<HostMemberRecord[]> {
    const rows = this.db.all<HostMemberRow>(
      "SELECT host_id, user_id, role, created_at FROM host_members WHERE host_id = ? ORDER BY created_at ASC, user_id ASC",
      hostId,
    );
    return rows.map(mapHostMemberRow);
  }

  async upsertMember(hostId: string, userId: string, role: string): Promise<HostMemberRecord> {
    const createdAt = nowIso();
    this.db.run(
      `INSERT INTO host_members (host_id, user_id, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(host_id, user_id) DO UPDATE SET role = excluded.role`,
      hostId,
      userId,
      role,
      createdAt,
    );
    const row = this.db.get<HostMemberRow>(
      "SELECT host_id, user_id, role, created_at FROM host_members WHERE host_id = ? AND user_id = ?",
      hostId,
      userId,
    );
    if (!row) throw new Error("Failed to read upserted host member");
    return mapHostMemberRow(row);
  }

  async removeMember(hostId: string, userId: string): Promise<boolean> {
    const result = this.db.run(
      "DELETE FROM host_members WHERE host_id = ? AND user_id = ?",
      hostId,
      userId,
    );
    return result.changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Direct messages
// ---------------------------------------------------------------------------

export interface DmConversationRecord {
  id: string;
  userA: string;
  userB: string;
  createdAt: string;
  updatedAt: string;
}

export interface DmMessageRecord {
  id: string;
  conversationId: string;
  senderType: string;
  senderUserId: string | null;
  senderBotId: string | null;
  onBehalfOfUserId: string | null;
  content: string;
  clientMessageId: string | null;
  createdAt: string;
}

export interface DmReadRecord {
  conversationId: string;
  userId: string;
  lastReadMessageId: string | null;
  readAt: string;
}

export interface InsertDmMessageInput {
  id?: string;
  conversationId: string;
  senderType: string;
  senderUserId?: string | null;
  senderBotId?: string | null;
  onBehalfOfUserId?: string | null;
  content: string;
  clientMessageId?: string | null;
  createdAt?: string;
}

export interface DmListMessagesOptions {
  limit?: number;
  /** Return messages strictly older than this message id (cursor pagination). */
  before?: string;
}

export interface DmRepository {
  ensureConversation(
    userA: string,
    userB: string,
    options?: { id?: string; createdAt?: string },
  ): Promise<DmConversationRecord>;
  getConversation(id: string): Promise<DmConversationRecord | null>;
  listConversationsForUser(userId: string): Promise<DmConversationRecord[]>;
  /**
   * Insert a message. When clientMessageId is provided, an existing message with
   * the same (conversationId, clientMessageId) is returned instead of inserting a duplicate.
   */
  insertMessage(input: InsertDmMessageInput): Promise<DmMessageRecord>;
  /**
   * Return messages in chronological order (created_at ASC, id ASC) for the newest
   * window of `limit` messages older than `before` (a message id cursor).
   */
  listMessages(
    conversationId: string,
    options?: DmListMessagesOptions | number,
    before?: string,
  ): Promise<DmMessageRecord[]>;
  getRead(conversationId: string, userId: string): Promise<DmReadRecord | null>;
  markRead(
    conversationId: string,
    userId: string,
    lastReadMessageId: string | null,
    readAt?: string,
  ): Promise<DmReadRecord>;
  unreadCount(conversationId: string, userId: string): Promise<number>;
}

interface DmConversationRow {
  id: string;
  user_a: string;
  user_b: string;
  created_at: string;
  updated_at: string;
}

interface DmMessageRow {
  id: string;
  conversation_id: string;
  sender_type: string;
  sender_user_id: string | null;
  sender_bot_id: string | null;
  on_behalf_of_user_id: string | null;
  content: string;
  client_message_id: string | null;
  created_at: string;
}

interface DmReadRow {
  conversation_id: string;
  user_id: string;
  last_read_message_id: string | null;
  read_at: string;
}

interface CursorRow {
  id: string;
  created_at: string;
}

interface CountRow {
  count: number | bigint;
}

const DM_CONVERSATION_COLUMNS = "id, user_a, user_b, created_at, updated_at";
const DM_MESSAGE_COLUMNS =
  "id, conversation_id, sender_type, sender_user_id, sender_bot_id, on_behalf_of_user_id, content, client_message_id, created_at";

function mapConversationRow(row: DmConversationRow): DmConversationRecord {
  return {
    id: asText(row.id),
    userA: asText(row.user_a),
    userB: asText(row.user_b),
    createdAt: asText(row.created_at),
    updatedAt: asText(row.updated_at),
  };
}

function mapMessageRow(row: DmMessageRow): DmMessageRecord {
  return {
    id: asText(row.id),
    conversationId: asText(row.conversation_id),
    senderType: asText(row.sender_type),
    senderUserId: asNullableText(row.sender_user_id),
    senderBotId: asNullableText(row.sender_bot_id),
    onBehalfOfUserId: asNullableText(row.on_behalf_of_user_id),
    content: asText(row.content),
    clientMessageId: asNullableText(row.client_message_id),
    createdAt: asText(row.created_at),
  };
}

function mapReadRow(row: DmReadRow): DmReadRecord {
  return {
    conversationId: asText(row.conversation_id),
    userId: asText(row.user_id),
    lastReadMessageId: asNullableText(row.last_read_message_id),
    readAt: asText(row.read_at),
  };
}

export class SqliteDmRepository implements DmRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async ensureConversation(
    userA: string,
    userB: string,
    options: { id?: string; createdAt?: string } = {},
  ): Promise<DmConversationRecord> {
    if (!userA || !userB) throw new Error("Both participant ids are required");
    if (userA === userB) throw new Error("A direct message conversation requires two distinct users");
    const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
    const now = options.createdAt ?? nowIso();

    return this.db.transaction(() => {
      const existing = this.db.get<DmConversationRow>(
        `SELECT ${DM_CONVERSATION_COLUMNS} FROM dm_conversations
         WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)`,
        a,
        b,
        b,
        a,
      );
      if (existing) return mapConversationRow(existing);

      const id = options.id ?? randomUUID();
      this.db.run(
        `INSERT INTO dm_conversations (${DM_CONVERSATION_COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
        id,
        a,
        b,
        now,
        now,
      );
      const created = this.db.get<DmConversationRow>(
        `SELECT ${DM_CONVERSATION_COLUMNS} FROM dm_conversations WHERE id = ?`,
        id,
      );
      if (!created) throw new Error("Failed to read created DM conversation");
      return mapConversationRow(created);
    });
  }

  async getConversation(id: string): Promise<DmConversationRecord | null> {
    const row = this.db.get<DmConversationRow>(
      `SELECT ${DM_CONVERSATION_COLUMNS} FROM dm_conversations WHERE id = ?`,
      id,
    );
    return row ? mapConversationRow(row) : null;
  }

  async listConversationsForUser(userId: string): Promise<DmConversationRecord[]> {
    const rows = this.db.all<DmConversationRow>(
      `SELECT ${DM_CONVERSATION_COLUMNS} FROM dm_conversations
       WHERE user_a = ? OR user_b = ?
       ORDER BY updated_at DESC, id DESC`,
      userId,
      userId,
    );
    return rows.map(mapConversationRow);
  }

  async insertMessage(input: InsertDmMessageInput): Promise<DmMessageRecord> {
    const clientMessageId = input.clientMessageId ?? null;

    return this.db.transaction(() => {
      if (clientMessageId !== null) {
        const existing = this.db.get<DmMessageRow>(
          `SELECT ${DM_MESSAGE_COLUMNS} FROM dm_messages
           WHERE conversation_id = ? AND client_message_id = ?`,
          input.conversationId,
          clientMessageId,
        );
        if (existing) return mapMessageRow(existing);
      }

      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? nowIso();
      this.db.run(
        `INSERT INTO dm_messages (${DM_MESSAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.conversationId,
        input.senderType,
        input.senderUserId ?? null,
        input.senderBotId ?? null,
        input.onBehalfOfUserId ?? null,
        input.content,
        clientMessageId,
        createdAt,
      );
      this.db.run(
        `UPDATE dm_conversations
         SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
         WHERE id = ?`,
        createdAt,
        createdAt,
        input.conversationId,
      );

      const inserted = this.db.get<DmMessageRow>(
        `SELECT ${DM_MESSAGE_COLUMNS} FROM dm_messages WHERE id = ?`,
        id,
      );
      if (!inserted) throw new Error("Failed to read inserted DM message");
      return mapMessageRow(inserted);
    });
  }

  async listMessages(
    conversationId: string,
    options: DmListMessagesOptions | number = {},
    beforeArg?: string,
  ): Promise<DmMessageRecord[]> {
    const opts: DmListMessagesOptions =
      typeof options === "number" ? { limit: options, before: beforeArg } : options;
    const limit = clampLimit(opts.limit, 50, 500);

    let cursor: CursorRow | undefined;
    if (opts.before) {
      cursor = this.db.get<CursorRow>(
        "SELECT id, created_at FROM dm_messages WHERE id = ? AND conversation_id = ?",
        opts.before,
        conversationId,
      );
      if (!cursor) return [];
    }

    const params: SqlValue[] = [conversationId];
    let where = "conversation_id = ?";
    if (cursor) {
      where += " AND (created_at < ? OR (created_at = ? AND id < ?))";
      params.push(asText(cursor.created_at), asText(cursor.created_at), asText(cursor.id));
    }
    params.push(limit);

    const rows = this.db.all<DmMessageRow>(
      `SELECT ${DM_MESSAGE_COLUMNS} FROM dm_messages
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      ...params,
    );
    return rows.reverse().map(mapMessageRow);
  }

  async getRead(conversationId: string, userId: string): Promise<DmReadRecord | null> {
    const row = this.db.get<DmReadRow>(
      "SELECT conversation_id, user_id, last_read_message_id, read_at FROM dm_reads WHERE conversation_id = ? AND user_id = ?",
      conversationId,
      userId,
    );
    return row ? mapReadRow(row) : null;
  }

  async markRead(
    conversationId: string,
    userId: string,
    lastReadMessageId: string | null,
    readAt: string = nowIso(),
  ): Promise<DmReadRecord> {
    if (lastReadMessageId !== null) {
      const message = this.db.get<CursorRow>(
        "SELECT id, created_at FROM dm_messages WHERE id = ? AND conversation_id = ?",
        lastReadMessageId,
        conversationId,
      );
      if (!message) {
        throw new Error(
          `Message ${lastReadMessageId} does not belong to conversation ${conversationId}`,
        );
      }
    }
    this.db.run(
      `INSERT INTO dm_reads (conversation_id, user_id, last_read_message_id, read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         read_at = excluded.read_at`,
      conversationId,
      userId,
      lastReadMessageId,
      readAt,
    );
    const record = await this.getRead(conversationId, userId);
    if (!record) throw new Error("Failed to read updated DM read marker");
    return record;
  }

  async unreadCount(conversationId: string, userId: string): Promise<number> {
    const read = this.db.get<DmReadRow>(
      "SELECT conversation_id, user_id, last_read_message_id, read_at FROM dm_reads WHERE conversation_id = ? AND user_id = ?",
      conversationId,
      userId,
    );
    let cursor: CursorRow | undefined;
    if (read && read.last_read_message_id !== null) {
      cursor = this.db.get<CursorRow>(
        "SELECT id, created_at FROM dm_messages WHERE id = ? AND conversation_id = ?",
        asText(read.last_read_message_id),
        conversationId,
      );
    }

    const notOwn = "(sender_type <> 'user' OR sender_user_id IS NULL OR sender_user_id <> ?)";
    const params: SqlValue[] = [conversationId];
    let where = "conversation_id = ?";
    if (cursor) {
      where += " AND (created_at > ? OR (created_at = ? AND id > ?))";
      params.push(asText(cursor.created_at), asText(cursor.created_at), asText(cursor.id));
    }
    params.push(userId);
    const row = this.db.get<CountRow>(
      `SELECT COUNT(*) AS count FROM dm_messages WHERE ${where} AND ${notOwn}`,
      ...params,
    );
    return row ? asNumber(row.count) : 0;
  }
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

export interface OutboxEventRecord {
  seq: number;
  type: string;
  payloadJson: string;
  createdAt: string;
  dispatchedAt: string | null;
}

export interface AppendOutboxInput {
  type: string;
  payload: unknown;
  createdAt?: string;
}

export interface OutboxRepository {
  append(input: AppendOutboxInput): Promise<OutboxEventRecord>;
  pending(limit?: number): Promise<OutboxEventRecord[]>;
  markDispatched(seq: number, at?: string): Promise<boolean>;
}

interface OutboxRow {
  seq: number | bigint;
  type: string;
  payload_json: string;
  created_at: string;
  dispatched_at: string | null;
}

const OUTBOX_COLUMNS = "seq, type, payload_json, created_at, dispatched_at";

function mapOutboxRow(row: OutboxRow): OutboxEventRecord {
  return {
    seq: asNumber(row.seq),
    type: asText(row.type),
    payloadJson: asText(row.payload_json),
    createdAt: asText(row.created_at),
    dispatchedAt: asNullableText(row.dispatched_at),
  };
}

export class SqliteOutboxRepository implements OutboxRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  /**
   * Insert one outbox event inside a transaction. Safe to call inside an outer
   * SqliteDatabase.transaction as well (nested transaction uses a savepoint).
   */
  async append(input: AppendOutboxInput): Promise<OutboxEventRecord> {
    return this.db.transaction(() => this.appendSync(input));
  }

  /**
   * Synchronous insert for use inside SqliteDatabase.transaction alongside other
   * business writes that must commit or roll back together.
   */
  appendSync(input: AppendOutboxInput): OutboxEventRecord {
    if (!input.type) throw new Error("Outbox event type is required");
    const payloadJson = JSON.stringify(input.payload === undefined ? null : input.payload);
    if (payloadJson === undefined) {
      throw new Error("Outbox event payload is not JSON-serializable");
    }
    const createdAt = input.createdAt ?? nowIso();
    const result = this.db.run(
      `INSERT INTO outbox_events (type, payload_json, created_at, dispatched_at) VALUES (?, ?, ?, ?)`,
      input.type,
      payloadJson,
      createdAt,
      null,
    );
    const row = this.db.get<OutboxRow>(
      `SELECT ${OUTBOX_COLUMNS} FROM outbox_events WHERE seq = ?`,
      result.lastInsertRowid,
    );
    if (!row) throw new Error("Failed to read inserted outbox event");
    return mapOutboxRow(row);
  }

  async pending(limit: number = 100): Promise<OutboxEventRecord[]> {
    const safeLimit = clampLimit(limit, 100, 1000);
    const rows = this.db.all<OutboxRow>(
      `SELECT ${OUTBOX_COLUMNS} FROM outbox_events
       WHERE dispatched_at IS NULL
       ORDER BY seq ASC
       LIMIT ?`,
      safeLimit,
    );
    return rows.map(mapOutboxRow);
  }

  async markDispatched(seq: number, at: string = nowIso()): Promise<boolean> {
    const result = this.db.run(
      "UPDATE outbox_events SET dispatched_at = ? WHERE seq = ? AND dispatched_at IS NULL",
      at,
      seq,
    );
    return result.changes > 0;
  }
}
