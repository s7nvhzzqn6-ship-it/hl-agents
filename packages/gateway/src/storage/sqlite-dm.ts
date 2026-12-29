/**
 * SQLite 版 DmStore 运行时适配器。
 *
 * 与 JSON DmStore 保持相同的公开语义（会话规范化/排序、消息幂等发送与保留上限、
 * 单调时间戳、已读游标与未读数、静音/归档/软删除恢复、主 Bot 授权/冷却/每日上限、
 * 账号清理），数据落在基线 dm_conversations / dm_messages / dm_reads 表以及
 * 迁移 4 新增的 dm_conversations.prefs_json 列中。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BotDmMode, DmBotPolicyView, DmConversationView, DmMessageView } from "@hl/contracts";
import { HttpError, parseDmImageContent, parseDmVideoContent } from "@hl/contracts";
import type { GatewayAccounts } from "../accounts.ts";
import type { SocialStore } from "../social.ts";
import type { SqliteDatabase } from "./database.ts";
import { gatewayDmMigrations } from "./dm-migrations.ts";
import { MigrationRunner } from "./migrations.ts";

export interface DmUserPrefs {
  botMode?: BotDmMode;
  allowBotReplies?: boolean;
  muted?: boolean;
  archived?: boolean;
  hidden?: boolean;
  botCooldownMs?: number;
  botDailyLimit?: number;
}

interface DmConversationRecord {
  id: string;
  userA: string;
  userB: string;
  createdAt: number;
  updatedAt: number;
  prefs: Record<string, DmUserPrefs>;
}

interface DmMessageRecord {
  id: string;
  conversationId: string;
  senderType: "user" | "bot";
  senderUserId?: string;
  senderBotId?: string;
  onBehalfOfUserId?: string;
  content: string;
  clientMessageId?: string;
  createdAt: number;
}

function pair(a: string, b: string): [string, string] {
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

function parsePrefs(raw: unknown): Record<string, DmUserPrefs> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, DmUserPrefs> = {};
    for (const [userId, value] of Object.entries(parsed)) {
      if (isRecord(value)) out[userId] = value as DmUserPrefs;
    }
    return out;
  } catch {
    return {};
  }
}

function messageView(record: DmMessageRecord): DmMessageView {
  const imageContent = parseDmImageContent(record.content);
  const videoContent = imageContent ? null : parseDmVideoContent(record.content);
  const mediaContent = imageContent ?? videoContent;
  return {
    id: record.id,
    conversationId: record.conversationId,
    senderType: record.senderType,
    ...(record.senderUserId ? { senderUserId: record.senderUserId } : {}),
    ...(record.senderBotId ? { senderBotId: record.senderBotId } : {}),
    ...(record.onBehalfOfUserId ? { onBehalfOfUserId: record.onBehalfOfUserId } : {}),
    content: mediaContent ? mediaContent.caption ?? "" : record.content,
    ...(imageContent ? { image: imageContent.image } : {}),
    ...(videoContent ? { video: videoContent.video } : {}),
    ...(record.clientMessageId ? { clientMessageId: record.clientMessageId } : {}),
    createdAt: record.createdAt,
  };
}

interface ConversationRow {
  id: string;
  user_a: string;
  user_b: string;
  created_at: string;
  updated_at: string;
  prefs_json: string | null;
}

interface MessageRow {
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

const CONVERSATION_COLUMNS =
  "id, user_a, user_b, created_at, updated_at, prefs_json";
const MESSAGE_COLUMNS =
  "id, conversation_id, sender_type, sender_user_id, sender_bot_id, on_behalf_of_user_id, content, client_message_id, created_at";

function mapConversationRow(row: ConversationRow): DmConversationRecord {
  return {
    id: String(row.id),
    userA: String(row.user_a),
    userB: String(row.user_b),
    createdAt: optionalTimestampMs(row.created_at) ?? 0,
    updatedAt: optionalTimestampMs(row.updated_at) ?? 0,
    prefs: parsePrefs(row.prefs_json),
  };
}

function mapMessageRow(row: MessageRow): DmMessageRecord {
  const senderUserId = row.sender_user_id ? String(row.sender_user_id) : undefined;
  const senderBotId = row.sender_bot_id ? String(row.sender_bot_id) : undefined;
  const onBehalfOfUserId = row.on_behalf_of_user_id ? String(row.on_behalf_of_user_id) : undefined;
  const clientMessageId = row.client_message_id ? String(row.client_message_id) : undefined;
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    senderType: row.sender_type === "bot" ? "bot" : "user",
    ...(senderUserId ? { senderUserId } : {}),
    ...(senderBotId ? { senderBotId } : {}),
    ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
    content: String(row.content),
    ...(clientMessageId ? { clientMessageId } : {}),
    createdAt: optionalTimestampMs(row.created_at) ?? 0,
  };
}

export interface SqliteDmStoreOptions {
  maxMessagesPerConversation?: number;
  defaultBotCooldownMs?: number;
  defaultBotDailyLimit?: number;
}

export class SqliteDmStore {
  private readonly db: SqliteDatabase;
  private readonly accounts: GatewayAccounts;
  private readonly social: SocialStore;
  private readonly maxMessagesPerConversation: number;
  private readonly defaultBotCooldownMs: number;
  private readonly defaultBotDailyLimit: number;
  private schemaReady = false;
  private lastTimestamp = 0;

  constructor(
    db: SqliteDatabase,
    accounts: GatewayAccounts,
    social: SocialStore,
    options: SqliteDmStoreOptions = {},
  ) {
    this.db = db;
    this.accounts = accounts;
    this.social = social;
    const rawMax =
      options.maxMessagesPerConversation ?? Number(process.env.HL_GATEWAY_DM_MAX_MESSAGES || 2000);
    this.maxMessagesPerConversation =
      Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 2000;
    const rawCooldown =
      options.defaultBotCooldownMs ?? Number(process.env.HL_GATEWAY_BOT_REPLY_COOLDOWN_MS || 0);
    this.defaultBotCooldownMs =
      Number.isFinite(rawCooldown) && rawCooldown > 0 ? Math.floor(rawCooldown) : 0;
    const rawDaily =
      options.defaultBotDailyLimit ?? Number(process.env.HL_GATEWAY_BOT_REPLY_DAILY_LIMIT || 0);
    this.defaultBotDailyLimit =
      Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    new MigrationRunner(this.db, gatewayDmMigrations).migrate();
    this.schemaReady = true;
    this.refreshLastTimestamp();
  }

  private refreshLastTimestamp(): void {
    const row = this.db.get<{ max_ts: string | null }>(
      "SELECT MAX(created_at) AS max_ts FROM dm_messages",
    );
    const parsed = optionalTimestampMs(row?.max_ts);
    if (parsed !== undefined && parsed > this.lastTimestamp) this.lastTimestamp = parsed;
  }

  private nextTimestamp(): number {
    this.refreshLastTimestamp();
    const now = Date.now();
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    return this.lastTimestamp;
  }

  async load(): Promise<void> {
    this.ensureSchema();
    this.refreshLastTimestamp();
    const rows = this.db.all<{ id: string }>(
      "SELECT id FROM dm_conversations ORDER BY rowid ASC",
    );
    if (rows.length === 0) return;
    this.db.transaction(() => {
      for (const row of rows) this.trimConversation(String(row.id));
    });
  }

  async flush(): Promise<void> {
    // SQLite 写入同步提交，无需额外刷盘。
  }

  private getConversationRow(conversationId: string): ConversationRow | undefined {
    return this.db.get<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM dm_conversations WHERE id = ?`,
      conversationId,
    );
  }

  private findConversation(conversationId: string): DmConversationRecord {
    this.ensureSchema();
    const row = this.getConversationRow(conversationId);
    if (!row) throw new HttpError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
    return mapConversationRow(row);
  }

  private requireParticipant(userId: string, conversationId: string): DmConversationRecord {
    const conversation = this.findConversation(conversationId);
    if (conversation.userA !== userId && conversation.userB !== userId) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该私聊");
    }
    return conversation;
  }

  private writePrefs(conversationId: string, prefs: Record<string, DmUserPrefs>): void {
    this.db.run(
      "UPDATE dm_conversations SET prefs_json = ? WHERE id = ?",
      JSON.stringify(prefs),
      conversationId,
    );
  }

  private prefsOf(
    conversation: DmConversationRecord,
    userId: string,
  ): DmUserPrefs & { botMode: BotDmMode; allowBotReplies: boolean } {
    const prefs = conversation.prefs[userId];
    return {
      ...(prefs ?? {}),
      botMode: prefs?.botMode ?? "off",
      allowBotReplies: prefs?.allowBotReplies ?? true,
    };
  }

  private policyView(conversation: DmConversationRecord, userId: string): DmBotPolicyView {
    const own = this.prefsOf(conversation, userId);
    const otherId = conversation.userA === userId ? conversation.userB : conversation.userA;
    const peer = this.prefsOf(conversation, otherId);
    return {
      mode: own.botMode,
      allowBotReplies: own.allowBotReplies,
      peerAllowsBotReplies: peer.allowBotReplies,
      ...(own.botCooldownMs !== undefined ? { botCooldownMs: own.botCooldownMs } : {}),
      ...(own.botDailyLimit !== undefined ? { botDailyLimit: own.botDailyLimit } : {}),
    };
  }

  private unreadCount(conversationId: string, userId: string): number {
    const read = this.db.get<{ last_read_message_id: string | null }>(
      "SELECT last_read_message_id FROM dm_reads WHERE conversation_id = ? AND user_id = ?",
      conversationId,
      userId,
    );
    let targetRowid: number | bigint | null = null;
    if (read?.last_read_message_id) {
      const cursor = this.db.get<{ rid: number | bigint }>(
        "SELECT rowid AS rid FROM dm_messages WHERE id = ? AND conversation_id = ?",
        String(read.last_read_message_id),
        conversationId,
      );
      if (cursor) targetRowid = cursor.rid;
    }
    const base =
      "SELECT COUNT(*) AS count FROM dm_messages WHERE conversation_id = ? AND (sender_user_id IS NULL OR sender_user_id <> ?)";
    const row =
      targetRowid !== null
        ? this.db.get<{ count: number | bigint }>(`${base} AND rowid > ?`, conversationId, userId, targetRowid)
        : this.db.get<{ count: number | bigint }>(base, conversationId, userId);
    return row ? Number(row.count) : 0;
  }

  private view(conversation: DmConversationRecord, userId: string): DmConversationView {
    const lastRow = this.db.get<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM dm_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
      conversation.id,
    );
    const last = lastRow ? mapMessageRow(lastRow) : undefined;
    const otherId = conversation.userA === userId ? conversation.userB : conversation.userA;
    const other = this.accounts.requireUserById(otherId);
    const self = this.accounts.requireUserById(userId);
    const prefs = this.prefsOf(conversation, userId);
    return {
      id: conversation.id,
      participants: [self, other],
      ...(last ? { lastMessage: messageView(last) } : {}),
      unread: this.unreadCount(conversation.id, userId),
      muted: prefs.muted === true,
      archived: prefs.archived === true,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      botPolicy: this.policyView(conversation, userId),
    };
  }

  private messageRows(conversationId: string): MessageRow[] {
    return this.db.all<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM dm_messages WHERE conversation_id = ? ORDER BY rowid ASC`,
      conversationId,
    );
  }

  private trimConversation(conversationId: string): boolean {
    const max = this.maxMessagesPerConversation;
    const countRow = this.db.get<{ count: number | bigint }>(
      "SELECT COUNT(*) AS count FROM dm_messages WHERE conversation_id = ?",
      conversationId,
    );
    const count = Number(countRow?.count ?? 0);
    if (count <= max) return false;
    const excess = count - max;
    const removedRows = this.db.all<{ id: string }>(
      "SELECT id FROM dm_messages WHERE conversation_id = ? ORDER BY rowid ASC LIMIT ?",
      conversationId,
      excess,
    );
    const removed = removedRows.map((row) => String(row.id));
    if (removed.length === 0) return false;
    for (let i = 0; i < removed.length; i += 500) {
      const chunk = removed.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      this.db.run(`DELETE FROM dm_messages WHERE id IN (${placeholders})`, ...chunk);
      this.db.run(
        `UPDATE dm_reads SET last_read_message_id = NULL
         WHERE conversation_id = ? AND last_read_message_id IN (${placeholders})`,
        conversationId,
        ...chunk,
      );
    }
    return true;
  }

  private upsertRead(
    conversationId: string,
    userId: string,
    lastReadMessageId: string | null,
    readAtMs: number,
  ): void {
    this.db.run(
      `INSERT INTO dm_reads (conversation_id, user_id, last_read_message_id, read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         read_at = excluded.read_at`,
      conversationId,
      userId,
      lastReadMessageId,
      isoFromMs(readAtMs),
    );
  }

  private insertMessage(record: DmMessageRecord): void {
    this.db.run(
      `INSERT INTO dm_messages (${MESSAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.conversationId,
      record.senderType,
      record.senderUserId ?? null,
      record.senderBotId ?? null,
      record.onBehalfOfUserId ?? null,
      record.content,
      record.clientMessageId ?? null,
      isoFromMs(record.createdAt),
    );
  }

  private clearRecipientFlags(
    conversation: DmConversationRecord,
    otherId: string,
  ): DmConversationRecord {
    const recipient = conversation.prefs[otherId];
    if (!recipient?.hidden && !recipient?.archived) return conversation;
    const nextRecipient: DmUserPrefs = { ...recipient };
    delete nextRecipient.hidden;
    delete nextRecipient.archived;
    const prefs: Record<string, DmUserPrefs> = {
      ...conversation.prefs,
      [otherId]: nextRecipient,
    };
    this.writePrefs(conversation.id, prefs);
    return { ...conversation, prefs };
  }

  getBotPolicy(userId: string, conversationId: string): DmBotPolicyView {
    this.ensureSchema();
    const conversation = this.requireParticipant(userId, conversationId);
    return this.policyView(conversation, userId);
  }

  async updateBotPolicy(
    userId: string,
    conversationId: string,
    input: { mode?: BotDmMode; allowBotReplies?: boolean; botCooldownMs?: number; botDailyLimit?: number },
  ): Promise<DmConversationView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const conversation = this.requireParticipant(userId, conversationId);
      const current = this.prefsOf(conversation, userId);
      const nextMode = input.mode ?? current.botMode;
      if (!["off", "listen", "draft", "reply"].includes(nextMode)) {
        throw new HttpError(422, "INVALID_BOT_MODE", "主 Bot 授权模式无效");
      }
      const nextAllow =
        typeof input.allowBotReplies === "boolean"
          ? input.allowBotReplies
          : current.allowBotReplies;
      let nextCooldown = current.botCooldownMs;
      if (input.botCooldownMs !== undefined) {
        if (
          typeof input.botCooldownMs !== "number" ||
          !Number.isFinite(input.botCooldownMs) ||
          input.botCooldownMs < 0 ||
          input.botCooldownMs > 3_600_000
        ) {
          throw new HttpError(422, "INVALID_BOT_COOLDOWN", "Bot 回复冷却时间需在 0~3600000 毫秒之间");
        }
        nextCooldown = Math.floor(input.botCooldownMs);
      }
      let nextDailyLimit = current.botDailyLimit;
      if (input.botDailyLimit !== undefined) {
        if (
          typeof input.botDailyLimit !== "number" ||
          !Number.isFinite(input.botDailyLimit) ||
          input.botDailyLimit < 0 ||
          input.botDailyLimit > 10_000
        ) {
          throw new HttpError(
            422,
            "INVALID_BOT_DAILY_LIMIT",
            "Bot 每日回复上限需在 0~10000 之间",
          );
        }
        nextDailyLimit = Math.floor(input.botDailyLimit);
      }
      const prefs: Record<string, DmUserPrefs> = { ...conversation.prefs };
      prefs[userId] = {
        ...(conversation.prefs[userId] ?? {}),
        botMode: nextMode,
        allowBotReplies: nextAllow,
        ...(nextCooldown !== undefined ? { botCooldownMs: nextCooldown } : {}),
        ...(nextDailyLimit !== undefined ? { botDailyLimit: nextDailyLimit } : {}),
      };
      this.writePrefs(conversationId, prefs);
      const updated = this.findConversation(conversationId);
      return this.view(updated, userId);
    });
  }

  async updateConversationPrefs(
    userId: string,
    conversationId: string,
    input: { muted?: boolean; archived?: boolean },
  ): Promise<DmConversationView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const conversation = this.requireParticipant(userId, conversationId);
      const prefs: Record<string, DmUserPrefs> = { ...conversation.prefs };
      const next: DmUserPrefs = { ...(prefs[userId] ?? {}) };
      if (typeof input.muted === "boolean") next.muted = input.muted;
      if (typeof input.archived === "boolean") next.archived = input.archived;
      prefs[userId] = next;
      this.writePrefs(conversationId, prefs);
      const updated = this.findConversation(conversationId);
      return this.view(updated, userId);
    });
  }

  async deleteConversationForUser(userId: string, conversationId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      const conversation = this.requireParticipant(userId, conversationId);
      const prefs: Record<string, DmUserPrefs> = { ...conversation.prefs };
      prefs[userId] = { ...(prefs[userId] ?? {}), hidden: true };
      this.writePrefs(conversationId, prefs);
    });
  }

  isMuted(userId: string, conversationId: string): boolean {
    this.ensureSchema();
    const conversation = this.findConversation(conversationId);
    if (conversation.userA !== userId && conversation.userB !== userId) return false;
    return this.prefsOf(conversation, userId).muted === true;
  }

  async openConversation(userId: string, peerUserId: string): Promise<DmConversationView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      if (userId === peerUserId) throw new HttpError(422, "SELF_DM", "不能和自己私聊");
      const peer = this.accounts.requireUserById(peerUserId);
      if (this.social.isBlockedBetween(userId, peerUserId)) {
        throw new HttpError(403, "BLOCKED", "无法与该用户私聊");
      }
      if (!this.social.areFriends(userId, peerUserId)) {
        throw new HttpError(403, "NOT_FRIENDS", "只能和好友私聊");
      }
      const [userA, userB] = pair(userId, peer.id);
      let row = this.db.get<ConversationRow>(
        `SELECT ${CONVERSATION_COLUMNS} FROM dm_conversations
         WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)
         ORDER BY rowid ASC LIMIT 1`,
        userA,
        userB,
        userB,
        userA,
      );
      if (!row) {
        const now = Date.now();
        const id = "dm-" + randomUUID();
        this.db.run(
          `INSERT INTO dm_conversations (id, user_a, user_b, created_at, updated_at, prefs_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
          id,
          userA,
          userB,
          isoFromMs(now),
          isoFromMs(now),
          null,
        );
        row = this.getConversationRow(id);
      } else {
        let conversation = mapConversationRow(row);
        if (conversation.prefs[userId]?.hidden) {
          const prefs: Record<string, DmUserPrefs> = { ...conversation.prefs };
          const next = { ...(prefs[userId] ?? {}) };
          delete next.hidden;
          prefs[userId] = next;
          this.writePrefs(conversation.id, prefs);
          row = this.getConversationRow(conversation.id);
        }
      }
      if (!row) throw new HttpError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
      return this.view(mapConversationRow(row), userId);
    });
  }

  findConversationBetween(userId: string, peerUserId: string): DmConversationView | null {
    this.ensureSchema();
    if (userId === peerUserId) return null;
    const [userA, userB] = pair(userId, peerUserId);
    const row = this.db.get<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM dm_conversations
       WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)
       ORDER BY rowid ASC LIMIT 1`,
      userA,
      userB,
      userB,
      userA,
    );
    return row ? this.view(mapConversationRow(row), userId) : null;
  }

  listConversations(
    userId: string,
    options: { includeArchived?: boolean } = {},
  ): DmConversationView[] {
    this.ensureSchema();
    const rows = this.db.all<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM dm_conversations
       WHERE user_a = ? OR user_b = ?
       ORDER BY rowid ASC`,
      userId,
      userId,
    );
    return rows
      .map(mapConversationRow)
      .filter((conversation) => {
        const prefs = conversation.prefs[userId];
        if (prefs?.hidden) return false;
        if (prefs?.archived && !options.includeArchived) return false;
        return true;
      })
      .map((conversation) => this.view(conversation, userId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getConversation(userId: string, conversationId: string): DmConversationView {
    this.ensureSchema();
    const conversation = this.requireParticipant(userId, conversationId);
    return this.view(conversation, userId);
  }

  listMessages(
    userId: string,
    conversationId: string,
    options: { limit?: number; before?: number } = {},
  ): { messages: DmMessageView[]; hasMore: boolean } {
    this.ensureSchema();
    const conversation = this.requireParticipant(userId, conversationId);
    const all = this.messageRows(conversation.id).map(mapMessageRow);
    const before = options.before;
    const candidates =
      typeof before === "number" ? all.filter((message) => message.createdAt < before) : all;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const start = Math.max(0, candidates.length - limit);
    return {
      messages: candidates.slice(start).map(messageView),
      hasMore: start > 0,
    };
  }

  async sendMessage(
    userId: string,
    conversationId: string,
    input: { content: string; clientMessageId?: string },
  ): Promise<{ message: DmMessageView; conversation: DmConversationView }> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const conversation = this.requireParticipant(userId, conversationId);
      const otherId = conversation.userA === userId ? conversation.userB : conversation.userA;
      if (this.social.isBlockedBetween(userId, otherId)) {
        throw new HttpError(403, "BLOCKED", "你已被对方拉黑或已拉黑对方");
      }
      if (!this.social.areFriends(userId, otherId)) {
        throw new HttpError(403, "NOT_FRIENDS", "好友关系已解除，无法继续发送私聊");
      }
      const content = input.content;
      if (typeof content !== "string") throw new HttpError(422, "INVALID_CONTENT", "消息内容无效");
      if (!content.trim()) throw new HttpError(422, "EMPTY_MESSAGE", "消息不能为空");
      if (content.length > 4000) {
        throw new HttpError(422, "MESSAGE_TOO_LONG", "单条消息不能超过 4000 字符");
      }
      const clientMessageId = input.clientMessageId?.trim().slice(0, 128);
      if (clientMessageId) {
        const existingRow = this.db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM dm_messages
           WHERE conversation_id = ? AND sender_type = 'user' AND sender_user_id = ? AND client_message_id = ?
           ORDER BY rowid ASC LIMIT 1`,
          conversationId,
          userId,
          clientMessageId,
        );
        if (existingRow) {
          return {
            message: messageView(mapMessageRow(existingRow)),
            conversation: this.view(conversation, userId),
          };
        }
      }
      const now = this.nextTimestamp();
      const record: DmMessageRecord = {
        id: randomUUID(),
        conversationId,
        senderType: "user",
        senderUserId: userId,
        content,
        ...(clientMessageId ? { clientMessageId } : {}),
        createdAt: now,
      };
      this.insertMessage(record);
      this.db.run(
        "UPDATE dm_conversations SET updated_at = ? WHERE id = ?",
        isoFromMs(now),
        conversationId,
      );
      // 对方发来新消息时，恢复被隐藏/归档的会话显示
      this.clearRecipientFlags(conversation, otherId);
      // 发送者自己已读到自己发出的位置
      this.upsertRead(conversationId, userId, record.id, now);
      this.trimConversation(conversationId);
      const updated = this.findConversation(conversationId);
      return {
        message: messageView(record),
        conversation: this.view(updated, userId),
      };
    });
  }

  async sendBotMessage(
    ownerUserId: string,
    input: { botId: string; conversationId: string; content: string; clientMessageId?: string },
  ): Promise<{ message: DmMessageView; conversation: DmConversationView }> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const conversation = this.requireParticipant(ownerUserId, input.conversationId);
      const otherId = conversation.userA === ownerUserId ? conversation.userB : conversation.userA;
      if (this.social.isBlockedBetween(ownerUserId, otherId)) {
        throw new HttpError(403, "BLOCKED", "已拉黑或已被对方拉黑");
      }
      if (!this.social.areFriends(ownerUserId, otherId)) {
        throw new HttpError(403, "NOT_FRIENDS", "好友关系已解除，不能代发消息");
      }
      const own = this.prefsOf(conversation, ownerUserId);
      if (own.botMode !== "reply") {
        throw new HttpError(403, "BOT_REPLY_NOT_AUTHORIZED", "当前会话尚未授权主 Bot 自动回复");
      }
      const peer = this.prefsOf(conversation, otherId);
      if (!peer.allowBotReplies) {
        throw new HttpError(403, "PEER_BOT_REPLIES_DISABLED", "对方已关闭接收 Bot 自动回复");
      }
      if (typeof input.content !== "string") {
        throw new HttpError(422, "INVALID_CONTENT", "消息内容无效");
      }
      if (!input.content.trim()) throw new HttpError(422, "EMPTY_MESSAGE", "消息不能为空");
      if (input.content.length > 4000) {
        throw new HttpError(422, "MESSAGE_TOO_LONG", "单条消息不能超过 4000 字符");
      }
      const clientMessageId = input.clientMessageId?.trim().slice(0, 128);
      if (clientMessageId) {
        const existingRow = this.db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM dm_messages
           WHERE conversation_id = ? AND sender_type = 'bot' AND sender_bot_id = ? AND client_message_id = ?
           ORDER BY rowid ASC LIMIT 1`,
          input.conversationId,
          input.botId,
          clientMessageId,
        );
        if (existingRow) {
          return {
            message: messageView(mapMessageRow(existingRow)),
            conversation: this.view(conversation, ownerUserId),
          };
        }
      }
      const cooldownMs = own.botCooldownMs ?? this.defaultBotCooldownMs;
      if (cooldownMs > 0) {
        const lastBotRow = this.db.get<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM dm_messages
           WHERE conversation_id = ? AND sender_type = 'bot' AND on_behalf_of_user_id = ?
           ORDER BY rowid DESC LIMIT 1`,
          input.conversationId,
          ownerUserId,
        );
        if (lastBotRow) {
          const lastBot = mapMessageRow(lastBotRow);
          const elapsed = Date.now() - lastBot.createdAt;
          if (elapsed < cooldownMs) {
            const waitSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
            throw new HttpError(
              429,
              "BOT_REPLY_COOLDOWN",
              `主 Bot 回复冷却中，请 ${waitSeconds} 秒后再试`,
            );
          }
        }
      }
      const dailyLimit = own.botDailyLimit ?? this.defaultBotDailyLimit;
      if (dailyLimit > 0) {
        const nowDate = new Date();
        const startOfDay = Date.UTC(
          nowDate.getUTCFullYear(),
          nowDate.getUTCMonth(),
          nowDate.getUTCDate(),
        );
        const countRow = this.db.get<{ count: number | bigint }>(
          `SELECT COUNT(*) AS count FROM dm_messages
           WHERE conversation_id = ? AND sender_type = 'bot' AND on_behalf_of_user_id = ? AND created_at >= ?`,
          input.conversationId,
          ownerUserId,
          isoFromMs(startOfDay),
        );
        if (Number(countRow?.count ?? 0) >= dailyLimit) {
          throw new HttpError(
            429,
            "BOT_REPLY_DAILY_LIMIT",
            `主 Bot 今日回复次数已达上限（${dailyLimit} 条）`,
          );
        }
      }
      const now = this.nextTimestamp();
      const record: DmMessageRecord = {
        id: randomUUID(),
        conversationId: input.conversationId,
        senderType: "bot",
        senderBotId: input.botId,
        onBehalfOfUserId: ownerUserId,
        content: input.content,
        ...(clientMessageId ? { clientMessageId } : {}),
        createdAt: now,
      };
      this.insertMessage(record);
      this.db.run(
        "UPDATE dm_conversations SET updated_at = ? WHERE id = ?",
        isoFromMs(now),
        input.conversationId,
      );
      this.clearRecipientFlags(conversation, otherId);
      this.upsertRead(input.conversationId, ownerUserId, record.id, now);
      this.trimConversation(input.conversationId);
      const updated = this.findConversation(input.conversationId);
      return {
        message: messageView(record),
        conversation: this.view(updated, ownerUserId),
      };
    });
  }

  async markRead(
    userId: string,
    conversationId: string,
    input: { messageId?: string } = {},
  ): Promise<DmConversationView> {
    this.ensureSchema();
    return this.db.transaction(() => {
      const conversation = this.requireParticipant(userId, conversationId);
      const messages = this.messageRows(conversationId).map(mapMessageRow);
      let targetId = input.messageId;
      if (targetId) {
        if (!messages.some((message) => message.id === targetId)) {
          throw new HttpError(404, "MESSAGE_NOT_FOUND", "消息不存在");
        }
      } else {
        targetId = messages[messages.length - 1]?.id;
      }
      this.upsertRead(conversationId, userId, targetId ?? null, Date.now());
      return this.view(conversation, userId);
    });
  }

  async cleanupUser(userId: string): Promise<void> {
    this.ensureSchema();
    this.db.transaction(() => {
      const rows = this.db.all<{ id: string }>(
        "SELECT id FROM dm_conversations WHERE user_a = ? OR user_b = ? ORDER BY rowid ASC",
        userId,
        userId,
      );
      this.db.run("DELETE FROM dm_reads WHERE user_id = ?", userId);
      for (const row of rows) {
        const conversationId = String(row.id);
        this.db.run("DELETE FROM dm_messages WHERE conversation_id = ?", conversationId);
        this.db.run("DELETE FROM dm_reads WHERE conversation_id = ?", conversationId);
        this.db.run("DELETE FROM dm_conversations WHERE id = ?", conversationId);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON gateway-dm.json → SQLite 的导入（仅在 SQLite dm_conversations 为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyDmImportResult {
  conversations: number;
  messages: number;
  reads: number;
  skipped: number;
}

/**
 * SQLite dm 表为空且 dataDir 下存在旧版 gateway-dm.json 时，导入会话、消息与已读游标。
 * 保留会话/消息/已读 ID、时间戳、clientMessageId 与参与者偏好；引用未知用户或未知会话的
 * 记录跳过并计数。
 */
export function importLegacyDmJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacyDmImportResult | null {
  const { dataDir, db } = options;
  const file = path.join(dataDir, "gateway-dm.json");
  if (!existsSync(file)) return null;
  new MigrationRunner(db, gatewayDmMigrations).migrate();
  const countRow = db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM dm_conversations");
  if (Number(countRow?.count ?? 0) > 0) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Failed to read legacy gateway-dm.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) {
    throw new Error("Legacy gateway-dm.json must be a JSON object");
  }

  const result: LegacyDmImportResult = { conversations: 0, messages: 0, reads: 0, skipped: 0 };
  const knownUsers = new Set<string>(
    db.all<{ id: string }>("SELECT id FROM users").map((row) => String(row.id)),
  );
  const knownConversations = new Set<string>();
  const now = Date.now();

  db.transaction(() => {
    const conversationsRaw = Array.isArray(raw.conversations) ? raw.conversations : [];
    if (hasOwn(raw, "conversations") && !Array.isArray(raw.conversations)) result.skipped += 1;
    for (const entry of conversationsRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const rawUserA = nonEmptyString(entry.userA) ?? nonEmptyString(entry.user_a);
      const rawUserB = nonEmptyString(entry.userB) ?? nonEmptyString(entry.user_b);
      if (!id || !rawUserA || !rawUserB || rawUserA === rawUserB) {
        result.skipped += 1;
        continue;
      }
      if (!knownUsers.has(rawUserA) || !knownUsers.has(rawUserB)) {
        result.skipped += 1;
        continue;
      }
      const [userA, userB] = pair(rawUserA, rawUserB);
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const updatedAt =
        parseTimestampMs(entry.updatedAt) ?? parseTimestampMs(entry.updated_at) ?? createdAt;
      let prefsJson: string | null = null;
      if (isRecord(entry.prefs)) {
        const prefs: Record<string, DmUserPrefs> = {};
        for (const [userId, value] of Object.entries(entry.prefs)) {
          if (isRecord(value)) prefs[userId] = value as DmUserPrefs;
        }
        prefsJson = JSON.stringify(prefs);
      } else if (hasOwn(entry, "prefs") && entry.prefs !== undefined && entry.prefs !== null) {
        result.skipped += 1;
      }
      const changes = db.run(
        `INSERT OR IGNORE INTO dm_conversations (id, user_a, user_b, created_at, updated_at, prefs_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        userA,
        userB,
        isoFromMs(createdAt),
        isoFromMs(updatedAt),
        prefsJson,
      ).changes;
      if (changes > 0) {
        result.conversations += 1;
        knownConversations.add(id);
      } else {
        result.skipped += 1;
      }
    }

    const messagesRaw = Array.isArray(raw.messages) ? raw.messages : [];
    if (hasOwn(raw, "messages") && !Array.isArray(raw.messages)) result.skipped += 1;
    for (const entry of messagesRaw) {
      if (!isRecord(entry)) {
        result.skipped += 1;
        continue;
      }
      const id = nonEmptyString(entry.id);
      const conversationId =
        nonEmptyString(entry.conversationId) ?? nonEmptyString(entry.conversation_id);
      const senderType = nonEmptyString(entry.senderType) ?? nonEmptyString(entry.sender_type);
      const content = typeof entry.content === "string" ? entry.content : null;
      if (!id || !conversationId || !senderType || content === null) {
        result.skipped += 1;
        continue;
      }
      if ((senderType !== "user" && senderType !== "bot") || !knownConversations.has(conversationId)) {
        result.skipped += 1;
        continue;
      }
      const senderUserId =
        nonEmptyString(entry.senderUserId) ?? nonEmptyString(entry.sender_user_id);
      const senderBotId =
        nonEmptyString(entry.senderBotId) ?? nonEmptyString(entry.sender_bot_id);
      const onBehalfOfUserId =
        nonEmptyString(entry.onBehalfOfUserId) ?? nonEmptyString(entry.on_behalf_of_user_id);
      const clientMessageId =
        nonEmptyString(entry.clientMessageId) ?? nonEmptyString(entry.client_message_id);
      if (senderUserId && !knownUsers.has(senderUserId)) {
        result.skipped += 1;
        continue;
      }
      if (onBehalfOfUserId && !knownUsers.has(onBehalfOfUserId)) {
        result.skipped += 1;
        continue;
      }
      const createdAt =
        parseTimestampMs(entry.createdAt) ?? parseTimestampMs(entry.created_at) ?? now;
      const changes = db.run(
        `INSERT OR IGNORE INTO dm_messages (${MESSAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        conversationId,
        senderType,
        senderUserId,
        senderBotId,
        onBehalfOfUserId,
        content,
        clientMessageId,
        isoFromMs(createdAt),
      ).changes;
      if (changes > 0) result.messages += 1;
      else result.skipped += 1;
    }

    if (isRecord(raw.reads)) {
      for (const [conversationId, perUser] of Object.entries(raw.reads)) {
        if (!knownConversations.has(conversationId) || !isRecord(perUser)) {
          result.skipped += 1;
          continue;
        }
        for (const [userId, readRaw] of Object.entries(perUser)) {
          if (!isRecord(readRaw) || !knownUsers.has(userId)) {
            result.skipped += 1;
            continue;
          }
          const readAt =
            parseTimestampMs(readRaw.readAt) ??
            parseTimestampMs(readRaw.read_at) ??
            now;
          const lastReadMessageId =
            nonEmptyString(readRaw.lastReadMessageId) ??
            nonEmptyString(readRaw.last_read_message_id);
          const changes = db.run(
            `INSERT OR IGNORE INTO dm_reads (conversation_id, user_id, last_read_message_id, read_at)
             VALUES (?, ?, ?, ?)`,
            conversationId,
            userId,
            lastReadMessageId,
            isoFromMs(readAt),
          ).changes;
          if (changes > 0) result.reads += 1;
          else result.skipped += 1;
        }
      }
    } else if (hasOwn(raw, "reads") && raw.reads !== undefined && raw.reads !== null) {
      result.skipped += 1;
    }
  });

  return result;
}
