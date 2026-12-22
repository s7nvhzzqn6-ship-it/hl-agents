import { createHash, randomUUID } from "node:crypto";
import type { Message } from "@hl/ai";
import { redactSecrets } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import type {
  ConversationMeta,
  HostEvent,
  InboxEntryView,
  InboxView,
  ServerEvent,
  TurnView,
} from "@hl/contracts";
import { DEFAULT_BOT_ID, type BotRegistry } from "./bots.ts";
import type { ConversationState } from "@hl/domain-bots";
import { isLegacyInboxReply } from "./store.ts";
import type { InboxStore } from "./store.ts";

/** 与 server.ts 一致：多用户主 Bot id 规则。 */
function mainBotIdFor(ownerUserId?: string): string {
  if (!ownerUserId) return DEFAULT_BOT_ID;
  return "main-" + ownerUserId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
}

/** 收件箱视图与未读计数需要的 BotManager 能力。 */
interface Ctx {
  states: Map<string, ConversationState>;
  registry: BotRegistry;
  epoch: string;
  inbox: InboxStore;
  inboxUnread: Map<string, number>;
  broadcastHost(event: HostEvent): void;
  broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void;
  metaOf(state: ConversationState): ConversationMeta;
  activeTurnOf(state: ConversationState): TurnView | null;
  hasOwnRunningTurn(state: ConversationState): boolean;
  isNotificationMuted(text: string): Promise<boolean>;
  saveNow(state: ConversationState): Promise<void>;
  appendTurnEnd(state: ConversationState, turn: TurnView): Promise<void>;
  inboxView(allowedBotIds?: string[]): Promise<InboxView>;
  recomputeUnread(): Promise<void>;
}

export const inboxApi = {
  async inboxView(this: Ctx, allowedBotIds?: string[]): Promise<InboxView> {
    const allowed = allowedBotIds ? new Set(allowedBotIds) : null;
    const entries = (await this.inbox.list()).filter(
      (entry) => !isLegacyInboxReply(entry) && (!allowed || allowed.has(entry.botId)),
    );
    const unread: Record<string, number> = {};
    let unreadTotal = 0;
    for (const entry of entries) {
      if (entry.read) continue;
      unread[entry.botId] = (unread[entry.botId] ?? 0) + 1;
      unreadTotal += 1;
    }
    const views: InboxEntryView[] = entries.map((entry) => ({
      ...entry,
      botName: this.states.get(entry.botId)?.profile.name,
    }));
    return { entries: views, unread, unreadTotal };
  },

  async markInboxRead(this: Ctx, id?: string, botId?: string, allowedBotIds?: string[]): Promise<InboxView> {
    const allowed = allowedBotIds ? new Set(allowedBotIds) : null;
    const entries = await this.inbox.list();
    if (id) {
      const entry = entries.find((item) => item.id === id);
      if (!entry || (allowed && !allowed.has(entry.botId))) {
        throw new HttpError(403, "FORBIDDEN", "inbox entry not visible");
      }
      await this.inbox.markRead(id);
      this.broadcastHost({ type: "inbox.changed", id: entry.botId, action: "read" });
    } else {
      const target = botId ?? "*";
      if (botId && allowed && !allowed.has(botId)) {
        throw new HttpError(403, "FORBIDDEN", "bot not visible");
      }
      await this.inbox.markAllRead(botId);
      this.broadcastHost({ type: "inbox.changed", id: target, action: "read" });
    }
    await this.recomputeUnread();
    return this.inboxView(allowedBotIds);
  },

  /**
   * 统一通知总线：任意 Bot 把需要用户知道的信息发布到主 Bot 收件箱。
   * 写入主 Bot 会 broadcast inbox.changed，桌面端据此弹窗；主 Bot 收件箱同时展示来源与详情。
   * dedupeKey 只划定去重范围：同一 key 且标题/详情完全相同才去重；内容有变化（出现新信息）
   * 仍会生成新通知。这样固定 key 的轮询任务不会因为首条占位而把后续批次全部吞掉。
   */
  async publishNotice(
    this: Ctx,
    input: { fromBotId: string; title: string; detail?: string; dedupeKey?: string },
  ): Promise<{ id: string; deduped: boolean; muted?: boolean }> {
    const rawTitle = redactSecrets(input.title.trim()).slice(0, 120);
    if (!rawTitle) throw new Error("title is required");
    const detail = redactSecrets((input.detail ?? "").trim()).slice(0, 2_000);
    const source = this.states.get(input.fromBotId)?.profile.name?.trim() || input.fromBotId;
    const title = (source + "：" + rawTitle).slice(0, 120);
    const mainId = mainBotIdFor((await this.registry?.get(input.fromBotId))?.ownerUserId);
    if (await this.isNotificationMuted(title + "\n" + detail)) {
      return { id: "muted", deduped: true, muted: true };
    }
    const key = input.dedupeKey?.trim();
    // 去重身份 = dedupeKey + 实际内容。内容完全相同才命中旧条目；出现新信息则换 ID 正常弹窗。
    const id = key
      ? "notice-" +
        createHash("sha256")
          .update(key + "\n" + title + "\n" + detail)
          .digest("hex")
          .slice(0, 24)
      : "notice-" + randomUUID();
    const existing = await this.inbox.list();
    if (existing.some((entry) => entry.id === id)) return { id, deduped: true };
    const noticeTurnId = "turn-" + randomUUID();
    await this.inbox.append({
      id,
      botId: mainId,
      type: "notice",
      title,
      ...(detail ? { detail } : {}),
      createdAt: Date.now(),
      read: false,
      turnId: noticeTurnId,
    });

    // 同一条通知也落进主 Bot 对话：用户能直接在聊天界面看到，并针对它给出反馈。
    const main = this.states.get(mainId);
    if (main) {
      const now = Date.now();
      // 标题已带来源 Bot 名，正文不再重复「[xx 上报]」前缀，避免聊天里出现双重来源。
      const text = title + (detail ? "\n" + detail : "");
      const turn: TurnView = {
        id: noticeTurnId,
        botId: mainId,
        clientTurnId: "notice-" + randomUUID(),
        kind: "notice",
        status: "done",
        startedAt: now,
        endedAt: now,
        user: { id: "msg-" + randomUUID(), role: "user", content: "", createdAt: now },
        assistant: {
          id: "msg-" + randomUUID(),
          role: "assistant",
          content: text,
          deliveryStatus: "delivered",
          createdAt: now,
        },
        tools: [],
      };
      main.record.turns.push(turn);
      const note: Message = { role: "user", content: text };
      main.runtime.appendContextMessage(note);
      main.record.messages.push(note);
      if (!this.hasOwnRunningTurn(main)) main.record.status = "idle";
      main.record.updatedAt = new Date().toISOString();
      await this.saveNow(main);
      await this.appendTurnEnd(main, turn);
      this.broadcastHost({ type: "bot.changed", id: mainId, action: "turn.ended" });
      this.broadcast(main, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(main),
        activeTurn: this.activeTurnOf(main),
        lastSeq: main.seq,
        epoch: this.epoch,
        seq,
      }));
    }

    await this.recomputeUnread();
    this.broadcastHost({ type: "inbox.changed", id: mainId, action: "appended" });
    return { id, deduped: false };
  },

  async recomputeUnread(this: Ctx): Promise<void> {
    const view = await this.inboxView();
    this.inboxUnread.clear();
    for (const [botId, count] of Object.entries(view.unread)) {
      this.inboxUnread.set(botId, count);
    }
  },
};

export type InboxApi = {
  [K in keyof typeof inboxApi]: (
    ...args: Parameters<(typeof inboxApi)[K]>
  ) => ReturnType<(typeof inboxApi)[K]>;
};
