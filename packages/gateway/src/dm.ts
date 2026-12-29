/**
 * Gateway 纯文字私聊（好友之间）：会话、消息、未读与已读游标、幂等发送、拉黑校验。
 * 第一阶段只支持一对一文字；图片/附件与 Bot 消息后续阶段接入。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BotDmMode, DmBotPolicyView, DmConversationView, DmMessageView } from "@hl/contracts";
import { HttpError, parseDmImageContent, parseDmVideoContent } from "@hl/contracts";
import type { GatewayAccounts } from "./accounts.ts";
import { JsonPersistQueue, loadJsonState, type GatewayLogger } from "./storage.ts";
import type { SocialStore } from "./social.ts";
import { SqliteDatabase } from "./storage/database.ts";
import { SqliteDmStore } from "./storage/sqlite-dm.ts";

export interface DmStoreOptions {
  database?: SqliteDatabase;
  logger?: GatewayLogger;
  /** 单会话消息保留上限；默认读取 HL_GATEWAY_DM_MAX_MESSAGES 或 2000 */
  maxMessagesPerConversation?: number;
  /** 主 Bot 回复默认冷却毫秒；默认读取 HL_GATEWAY_BOT_REPLY_COOLDOWN_MS 或 0 */
  defaultBotCooldownMs?: number;
  /** 主 Bot 每日默认回复上限；默认读取 HL_GATEWAY_BOT_REPLY_DAILY_LIMIT 或 0 */
  defaultBotDailyLimit?: number;
}

interface DmUserPrefs {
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
  /** 每个参与者的私聊助手授权；默认 botMode=off、allowBotReplies=true */
  prefs?: Record<string, DmUserPrefs>;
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

interface DmReadRecord {
  lastReadMessageId?: string;
  readAt: number;
}

interface DmState {
  conversations: DmConversationRecord[];
  messages: DmMessageRecord[];
  reads: Record<string, Record<string, DmReadRecord>>;
}

function pair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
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

export class DmStore {
  private readonly file: string;
  private readonly accounts: GatewayAccounts;
  private readonly social: SocialStore;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: GatewayLogger;
  private readonly sqlite?: SqliteDmStore;
  private state: DmState = { conversations: [], messages: [], reads: {} };
  private lastTimestamp = 0;
  private readonly maxMessagesPerConversation: number;
  private readonly defaultBotCooldownMs: number;
  private readonly defaultBotDailyLimit: number;

  constructor(
    dataDir: string,
    accounts: GatewayAccounts,
    social: SocialStore,
    loggerOrOptions?: GatewayLogger | DmStoreOptions | SqliteDatabase,
    options?: DmStoreOptions | SqliteDatabase | GatewayLogger,
  ) {
    let logger: GatewayLogger | undefined;
    let storeOptions: DmStoreOptions = {};
    const consume = (
      value: GatewayLogger | DmStoreOptions | SqliteDatabase | undefined,
    ): void => {
      if (!value) return;
      if (typeof value === "function") {
        logger = value;
        return;
      }
      if (value instanceof SqliteDatabase) {
        storeOptions = { ...storeOptions, database: value };
        return;
      }
      if (typeof value === "object") {
        const { logger: optionLogger, ...rest } = value as DmStoreOptions;
        if (typeof optionLogger === "function") logger = optionLogger;
        storeOptions = { ...storeOptions, ...rest };
      }
    };
    consume(loggerOrOptions);
    consume(options);

    this.file = path.join(dataDir, "gateway-dm.json");
    this.accounts = accounts;
    this.social = social;
    this.logger = logger;
    this.writer = new JsonPersistQueue(this.file, logger);
    const rawMax =
      storeOptions.maxMessagesPerConversation ??
      Number(process.env.HL_GATEWAY_DM_MAX_MESSAGES || 2000);
    this.maxMessagesPerConversation = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 2000;
    const rawCooldown =
      storeOptions.defaultBotCooldownMs ??
      Number(process.env.HL_GATEWAY_BOT_REPLY_COOLDOWN_MS || 0);
    this.defaultBotCooldownMs = Number.isFinite(rawCooldown) && rawCooldown > 0 ? Math.floor(rawCooldown) : 0;
    const rawDaily =
      storeOptions.defaultBotDailyLimit ??
      Number(process.env.HL_GATEWAY_BOT_REPLY_DAILY_LIMIT || 0);
    this.defaultBotDailyLimit = Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0;
    if (storeOptions.database) {
      this.sqlite = new SqliteDmStore(storeOptions.database, accounts, social, {
        maxMessagesPerConversation: this.maxMessagesPerConversation,
        defaultBotCooldownMs: this.defaultBotCooldownMs,
        defaultBotDailyLimit: this.defaultBotDailyLimit,
      });
    }
  }

  async load(): Promise<void> {
    if (this.sqlite) {
      await this.sqlite.load();
      return;
    }
    const loaded = await loadJsonState<Partial<DmState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<DmState>) : null),
      { logger: this.logger },
    );
    const raw = loaded.data;
    this.state = {
      conversations: Array.isArray(raw?.conversations) ? raw!.conversations : [],
      messages: Array.isArray(raw?.messages) ? raw!.messages : [],
      reads: raw?.reads && typeof raw.reads === "object" ? raw.reads : {},
    };
    this.lastTimestamp = this.state.messages.reduce(
      (max, message) => Math.max(max, message.createdAt),
      0,
    );
    let trimmed = false;
    for (const conversation of this.state.conversations) {
      if (this.trimConversation(conversation.id)) trimmed = true;
    }
    if (trimmed) await this.persist();
  }

  /** 单会话消息保留上限（默认 2000 条，HL_GATEWAY_DM_MAX_MESSAGES 可调），避免 JSON 无限增长 */
  private trimConversation(conversationId: string): boolean {
    const max = this.maxMessagesPerConversation;
    const messages = this.state.messages.filter((message) => message.conversationId === conversationId);
    if (messages.length <= max) return false;
    const removed = new Set(messages.slice(0, messages.length - max).map((message) => message.id));
    this.state.messages = this.state.messages.filter((message) => !removed.has(message.id));
    const reads = this.state.reads[conversationId];
    if (reads) {
      for (const read of Object.values(reads)) {
        if (read.lastReadMessageId && removed.has(read.lastReadMessageId)) delete read.lastReadMessageId;
      }
    }
    return true;
  }

  private async persist(): Promise<void> {
    await this.writer.persist(this.state);
  }

  flush(): Promise<void> {
    if (this.sqlite) return this.sqlite.flush();
    return this.writer.flush();
  }

  private nextTimestamp(): number {
    const now = Date.now();
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    return this.lastTimestamp;
  }

  private findConversation(conversationId: string): DmConversationRecord {
    const conversation = this.state.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) throw new HttpError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
    return conversation;
  }

  private requireParticipant(userId: string, conversationId: string): DmConversationRecord {
    const conversation = this.findConversation(conversationId);
    if (conversation.userA !== userId && conversation.userB !== userId) {
      throw new HttpError(403, "FORBIDDEN", "无权访问该私聊");
    }
    return conversation;
  }

  private conversationMessages(conversationId: string): DmMessageRecord[] {
    return this.state.messages.filter((message) => message.conversationId === conversationId);
  }

  private unreadCount(conversation: DmConversationRecord, userId: string): number {
    const read = this.state.reads[conversation.id]?.[userId];
    const messages = this.conversationMessages(conversation.id);
    let startIndex = 0;
    if (read?.lastReadMessageId) {
      const index = messages.findIndex((message) => message.id === read.lastReadMessageId);
      if (index >= 0) startIndex = index + 1;
    }
    return messages
      .slice(startIndex)
      .filter((message) => message.senderUserId !== userId).length;
  }

  private prefsOf(conversation: DmConversationRecord, userId: string): DmUserPrefs & { botMode: BotDmMode; allowBotReplies: boolean } {
    const prefs = conversation.prefs?.[userId];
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

  private view(conversation: DmConversationRecord, userId: string): DmConversationView {
    const messages = this.conversationMessages(conversation.id);
    const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
    const otherId = conversation.userA === userId ? conversation.userB : conversation.userA;
    const other = this.accounts.requireUserById(otherId);
    const self = this.accounts.requireUserById(userId);
    const prefs = this.prefsOf(conversation, userId);
    return {
      id: conversation.id,
      participants: [self, other],
      ...(last ? { lastMessage: messageView(last) } : {}),
      unread: this.unreadCount(conversation, userId),
      muted: prefs.muted === true,
      archived: prefs.archived === true,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      botPolicy: this.policyView(conversation, userId),
    };
  }

  getBotPolicy(userId: string, conversationId: string): DmBotPolicyView {
    if (this.sqlite) return this.sqlite.getBotPolicy(userId, conversationId);
    const conversation = this.requireParticipant(userId, conversationId);
    return this.policyView(conversation, userId);
  }

  async updateBotPolicy(
    userId: string,
    conversationId: string,
    input: { mode?: BotDmMode; allowBotReplies?: boolean; botCooldownMs?: number; botDailyLimit?: number },
  ): Promise<DmConversationView> {
    if (this.sqlite) return this.sqlite.updateBotPolicy(userId, conversationId, input);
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
      if (typeof input.botCooldownMs !== "number" || !Number.isFinite(input.botCooldownMs) || input.botCooldownMs < 0 || input.botCooldownMs > 3_600_000) {
        throw new HttpError(422, "INVALID_BOT_COOLDOWN", "Bot 回复冷却时间需在 0~3600000 毫秒之间");
      }
      nextCooldown = Math.floor(input.botCooldownMs);
    }
    let nextDailyLimit = current.botDailyLimit;
    if (input.botDailyLimit !== undefined) {
      if (typeof input.botDailyLimit !== "number" || !Number.isFinite(input.botDailyLimit) || input.botDailyLimit < 0 || input.botDailyLimit > 10_000) {
        throw new HttpError(422, "INVALID_BOT_DAILY_LIMIT", "Bot 每日回复上限需在 0~10000 之间");
      }
      nextDailyLimit = Math.floor(input.botDailyLimit);
    }
    conversation.prefs = conversation.prefs ?? {};
    conversation.prefs[userId] = {
      ...(conversation.prefs[userId] ?? {}),
      botMode: nextMode,
      allowBotReplies: nextAllow,
      ...(nextCooldown !== undefined ? { botCooldownMs: nextCooldown } : {}),
      ...(nextDailyLimit !== undefined ? { botDailyLimit: nextDailyLimit } : {}),
    };
    await this.persist();
    return this.view(conversation, userId);
  }

  /** 会话级偏好：静音、归档（仅影响当前用户视图/通知，不影响对方） */
  async updateConversationPrefs(
    userId: string,
    conversationId: string,
    input: { muted?: boolean; archived?: boolean },
  ): Promise<DmConversationView> {
    if (this.sqlite) return this.sqlite.updateConversationPrefs(userId, conversationId, input);
    const conversation = this.requireParticipant(userId, conversationId);
    conversation.prefs = conversation.prefs ?? {};
    const next: DmUserPrefs = { ...(conversation.prefs[userId] ?? {}) };
    if (typeof input.muted === "boolean") next.muted = input.muted;
    if (typeof input.archived === "boolean") next.archived = input.archived;
    conversation.prefs[userId] = next;
    await this.persist();
    return this.view(conversation, userId);
  }

  /** 从当前用户的会话列表隐藏（软删除）；对方发来新消息或再次打开会话时恢复显示 */
  async deleteConversationForUser(userId: string, conversationId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.deleteConversationForUser(userId, conversationId);
    const conversation = this.requireParticipant(userId, conversationId);
    conversation.prefs = conversation.prefs ?? {};
    conversation.prefs[userId] = { ...(conversation.prefs[userId] ?? {}), hidden: true };
    await this.persist();
  }

  isMuted(userId: string, conversationId: string): boolean {
    if (this.sqlite) return this.sqlite.isMuted(userId, conversationId);
    const conversation = this.findConversation(conversationId);
    if (conversation.userA !== userId && conversation.userB !== userId) return false;
    return this.prefsOf(conversation, userId).muted === true;
  }

  /** 获取或创建与好友的一对一会话；非好友或已拉黑拒绝 */
  async openConversation(userId: string, peerUserId: string): Promise<DmConversationView> {
    if (this.sqlite) return this.sqlite.openConversation(userId, peerUserId);
    if (userId === peerUserId) throw new HttpError(422, "SELF_DM", "不能和自己私聊");
    const peer = this.accounts.requireUserById(peerUserId);
    if (this.social.isBlockedBetween(userId, peerUserId)) {
      throw new HttpError(403, "BLOCKED", "无法与该用户私聊");
    }
    if (!this.social.areFriends(userId, peerUserId)) {
      throw new HttpError(403, "NOT_FRIENDS", "只能和好友私聊");
    }
    const [userA, userB] = pair(userId, peer.id);
    let conversation = this.state.conversations.find(
      (entry) => entry.userA === userA && entry.userB === userB,
    );
    if (!conversation) {
      const now = Date.now();
      conversation = { id: "dm-" + randomUUID(), userA, userB, createdAt: now, updatedAt: now };
      this.state.conversations.push(conversation);
      await this.persist();
    } else if (conversation.prefs?.[userId]?.hidden) {
      delete conversation.prefs[userId]!.hidden;
      await this.persist();
    }
    return this.view(conversation, userId);
  }

  /** 查找已存在的一对一会话（不创建）；不存在或已不是好友/被拉黑时返回 null */
  findConversationBetween(userId: string, peerUserId: string): DmConversationView | null {
    if (this.sqlite) return this.sqlite.findConversationBetween(userId, peerUserId);
    if (userId === peerUserId) return null;
    const [userA, userB] = pair(userId, peerUserId);
    const conversation = this.state.conversations.find(
      (entry) => entry.userA === userA && entry.userB === userB,
    );
    return conversation ? this.view(conversation, userId) : null;
  }

  listConversations(userId: string, options: { includeArchived?: boolean } = {}): DmConversationView[] {
    if (this.sqlite) return this.sqlite.listConversations(userId, options);
    return this.state.conversations
      .filter((conversation) => conversation.userA === userId || conversation.userB === userId)
      .filter((conversation) => {
        const prefs = conversation.prefs?.[userId];
        if (prefs?.hidden) return false;
        if (prefs?.archived && !options.includeArchived) return false;
        return true;
      })
      .map((conversation) => this.view(conversation, userId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getConversation(userId: string, conversationId: string): DmConversationView {
    if (this.sqlite) return this.sqlite.getConversation(userId, conversationId);
    const conversation = this.requireParticipant(userId, conversationId);
    return this.view(conversation, userId);
  }

  listMessages(
    userId: string,
    conversationId: string,
    options: { limit?: number; before?: number } = {},
  ): { messages: DmMessageView[]; hasMore: boolean } {
    if (this.sqlite) return this.sqlite.listMessages(userId, conversationId, options);
    const conversation = this.requireParticipant(userId, conversationId);
    const all = this.conversationMessages(conversation.id);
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
    if (this.sqlite) return this.sqlite.sendMessage(userId, conversationId, input);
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
    if (content.length > 4000) throw new HttpError(422, "MESSAGE_TOO_LONG", "单条消息不能超过 4000 字符");
    const clientMessageId = input.clientMessageId?.trim().slice(0, 128);
    if (clientMessageId) {
      const existing = this.state.messages.find(
        (message) =>
          message.conversationId === conversationId &&
          message.senderUserId === userId &&
          message.clientMessageId === clientMessageId,
      );
      if (existing) {
        return { message: messageView(existing), conversation: this.view(conversation, userId) };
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
    this.state.messages.push(record);
    conversation.updatedAt = now;
    // 对方发来新消息时，恢复被隐藏/归档的会话显示
    const recipientPrefs = conversation.prefs?.[otherId];
    if (recipientPrefs?.hidden) delete recipientPrefs.hidden;
    if (recipientPrefs?.archived) delete recipientPrefs.archived;
    // 发送者自己已读到自己发出的位置
    this.state.reads[conversationId] = this.state.reads[conversationId] ?? {};
    this.state.reads[conversationId]![userId] = {
      lastReadMessageId: record.id,
      readAt: now,
    };
    this.trimConversation(conversationId);
    await this.persist();
    return {
      message: messageView(record),
      conversation: this.view(conversation, userId),
    };
  }

  /** 主 Bot 在已授予 reply 权限的会话中代主人发送消息（必须由主电脑 Host 凭据调用） */
  async sendBotMessage(
    ownerUserId: string,
    input: { botId: string; conversationId: string; content: string; clientMessageId?: string },
  ): Promise<{ message: DmMessageView; conversation: DmConversationView }> {
    if (this.sqlite) return this.sqlite.sendBotMessage(ownerUserId, input);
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
    if (typeof input.content !== "string") throw new HttpError(422, "INVALID_CONTENT", "消息内容无效");
    if (!input.content.trim()) throw new HttpError(422, "EMPTY_MESSAGE", "消息不能为空");
    if (input.content.length > 4000) throw new HttpError(422, "MESSAGE_TOO_LONG", "单条消息不能超过 4000 字符");
    const clientMessageId = input.clientMessageId?.trim().slice(0, 128);
    if (clientMessageId) {
      const existing = this.state.messages.find(
        (message) =>
          message.conversationId === input.conversationId &&
          message.senderType === "bot" &&
          message.senderBotId === input.botId &&
          message.clientMessageId === clientMessageId,
      );
      if (existing) {
        return { message: messageView(existing), conversation: this.view(conversation, ownerUserId) };
      }
    }
    const cooldownMs = own.botCooldownMs ?? this.defaultBotCooldownMs;
    if (cooldownMs > 0) {
      const lastBot = [...this.state.messages]
        .reverse()
        .find(
          (message) =>
            message.conversationId === input.conversationId &&
            message.senderType === "bot" &&
            message.onBehalfOfUserId === ownerUserId,
        );
      if (lastBot) {
        const elapsed = Date.now() - lastBot.createdAt;
        if (elapsed < cooldownMs) {
          const waitSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
          throw new HttpError(429, "BOT_REPLY_COOLDOWN", `主 Bot 回复冷却中，请 ${waitSeconds} 秒后再试`);
        }
      }
    }
    const dailyLimit = own.botDailyLimit ?? this.defaultBotDailyLimit;
    if (dailyLimit > 0) {
      const nowDate = new Date();
      const startOfDay = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
      let count = 0;
      for (const message of this.state.messages) {
        if (
          message.conversationId === input.conversationId &&
          message.senderType === "bot" &&
          message.onBehalfOfUserId === ownerUserId &&
          message.createdAt >= startOfDay
        ) {
          count += 1;
        }
      }
      if (count >= dailyLimit) {
        throw new HttpError(429, "BOT_REPLY_DAILY_LIMIT", `主 Bot 今日回复次数已达上限（${dailyLimit} 条）`);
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
    this.state.messages.push(record);
    conversation.updatedAt = now;
    const recipientPrefs = conversation.prefs?.[otherId];
    if (recipientPrefs?.hidden) delete recipientPrefs.hidden;
    if (recipientPrefs?.archived) delete recipientPrefs.archived;
    this.state.reads[input.conversationId] = this.state.reads[input.conversationId] ?? {};
    this.state.reads[input.conversationId]![ownerUserId] = {
      lastReadMessageId: record.id,
      readAt: now,
    };
    this.trimConversation(input.conversationId);
    await this.persist();
    return { message: messageView(record), conversation: this.view(conversation, ownerUserId) };
  }

  async markRead(
    userId: string,
    conversationId: string,
    input: { messageId?: string } = {},
  ): Promise<DmConversationView> {
    if (this.sqlite) return this.sqlite.markRead(userId, conversationId, input);
    const conversation = this.requireParticipant(userId, conversationId);
    const messages = this.conversationMessages(conversationId);
    let targetId = input.messageId;
    if (targetId) {
      if (!messages.some((message) => message.id === targetId)) {
        throw new HttpError(404, "MESSAGE_NOT_FOUND", "消息不存在");
      }
    } else {
      targetId = messages[messages.length - 1]?.id;
    }
    this.state.reads[conversationId] = this.state.reads[conversationId] ?? {};
    this.state.reads[conversationId]![userId] = {
      ...(targetId ? { lastReadMessageId: targetId } : {}),
      readAt: Date.now(),
    };
    await this.persist();
    return this.view(conversation, userId);
  }

  async cleanupUser(userId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.cleanupUser(userId);
    // 账号删除：该用户参与的私聊会话一并移除，避免另一方会话列表因找不到参与者而报错
    const removedIds = new Set(
      this.state.conversations
        .filter((conversation) => conversation.userA === userId || conversation.userB === userId)
        .map((conversation) => conversation.id),
    );
    for (const reads of Object.values(this.state.reads)) delete reads[userId];
    if (removedIds.size > 0) {
      this.state.conversations = this.state.conversations.filter((conversation) => !removedIds.has(conversation.id));
      this.state.messages = this.state.messages.filter((message) => !removedIds.has(message.conversationId));
      for (const conversationId of removedIds) delete this.state.reads[conversationId];
    }
    await this.persist();
  }
}
