/**
 * Gateway 纯文字私聊（好友之间）：会话、消息、未读与已读游标、幂等发送、拉黑校验。
 * 第一阶段只支持一对一文字；图片/附件与 Bot 消息后续阶段接入。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DmConversationView, DmMessageView, User } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";
import type { GatewayAccounts } from "./accounts.ts";
import type { SocialStore } from "./social.ts";

interface DmConversationRecord {
  id: string;
  userA: string;
  userB: string;
  createdAt: number;
  updatedAt: number;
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
  return {
    id: record.id,
    conversationId: record.conversationId,
    senderType: record.senderType,
    ...(record.senderUserId ? { senderUserId: record.senderUserId } : {}),
    ...(record.senderBotId ? { senderBotId: record.senderBotId } : {}),
    ...(record.onBehalfOfUserId ? { onBehalfOfUserId: record.onBehalfOfUserId } : {}),
    content: record.content,
    ...(record.clientMessageId ? { clientMessageId: record.clientMessageId } : {}),
    createdAt: record.createdAt,
  };
}

export class DmStore {
  private readonly file: string;
  private readonly accounts: GatewayAccounts;
  private readonly social: SocialStore;
  private state: DmState = { conversations: [], messages: [], reads: {} };
  private lastTimestamp = 0;

  constructor(dataDir: string, accounts: GatewayAccounts, social: SocialStore) {
    this.file = path.join(dataDir, "gateway-dm.json");
    this.accounts = accounts;
    this.social = social;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<DmState>;
      this.state = {
        conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
        messages: Array.isArray(raw.messages) ? raw.messages : [],
        reads: raw.reads && typeof raw.reads === "object" ? raw.reads : {},
      };
      this.lastTimestamp = this.state.messages.reduce(
        (max, message) => Math.max(max, message.createdAt),
        0,
      );
    } catch {
      this.state = { conversations: [], messages: [], reads: {} };
    }
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.state);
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

  private view(conversation: DmConversationRecord, userId: string): DmConversationView {
    const messages = this.conversationMessages(conversation.id);
    const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
    const otherId = conversation.userA === userId ? conversation.userB : conversation.userA;
    const other = this.accounts.requireUserById(otherId);
    const self = this.accounts.requireUserById(userId);
    return {
      id: conversation.id,
      participants: [self, other],
      ...(last ? { lastMessage: messageView(last) } : {}),
      unread: this.unreadCount(conversation, userId),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  /** 获取或创建与好友的一对一会话；非好友或已拉黑拒绝 */
  async openConversation(userId: string, peerUserId: string): Promise<DmConversationView> {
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
    }
    return this.view(conversation, userId);
  }

  listConversations(userId: string): DmConversationView[] {
    return this.state.conversations
      .filter((conversation) => conversation.userA === userId || conversation.userB === userId)
      .map((conversation) => this.view(conversation, userId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getConversation(userId: string, conversationId: string): DmConversationView {
    const conversation = this.requireParticipant(userId, conversationId);
    return this.view(conversation, userId);
  }

  listMessages(
    userId: string,
    conversationId: string,
    options: { limit?: number; before?: number } = {},
  ): { messages: DmMessageView[]; hasMore: boolean } {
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
    // 发送者自己已读到自己发出的位置
    this.state.reads[conversationId] = this.state.reads[conversationId] ?? {};
    this.state.reads[conversationId]![userId] = {
      lastReadMessageId: record.id,
      readAt: now,
    };
    await this.persist();
    return {
      message: messageView(record),
      conversation: this.view(conversation, userId),
    };
  }

  async markRead(
    userId: string,
    conversationId: string,
    input: { messageId?: string } = {},
  ): Promise<DmConversationView> {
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
    // 账号删除时保留对方仍需看到的会话与消息；仅删除该用户的已读游标，避免消息消失
    for (const reads of Object.values(this.state.reads)) delete reads[userId];
    await this.persist();
  }
}
