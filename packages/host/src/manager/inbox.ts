import { createHash, randomUUID } from "node:crypto";
import type { Message } from "@hl/ai";
import { redactSecrets } from "@hl/harness";
import type {
  ConversationMeta,
  HostEvent,
  InboxEntryView,
  InboxView,
  ServerEvent,
  TurnView,
} from "@hl/protocol";
import { DEFAULT_BOT_ID } from "../bots.ts";
import type { ConversationState } from "../manager.ts";
import { isLegacyInboxReply } from "../store.ts";
import type { InboxStore } from "../store.ts";

/** 收件箱视图与未读计数需要的 BotManager 能力。 */
interface Ctx {
  states: Map<string, ConversationState>;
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
  inboxView(): Promise<InboxView>;
  recomputeUnread(): Promise<void>;
}

export const inboxApi = {
  async inboxView(this: Ctx): Promise<InboxView> {
    const entries = (await this.inbox.list()).filter((entry) => !isLegacyInboxReply(entry));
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

  async markInboxRead(this: Ctx, id?: string, botId?: string): Promise<InboxView> {
    if (id) {
      await this.inbox.markRead(id);
    } else {
      await this.inbox.markAllRead(botId);
    }
    await this.recomputeUnread();
    this.broadcastHost({ type: "inbox.changed", id: id ?? botId ?? "*", action: "read" });
    return this.inboxView();
  },

  /**
   * 统一通知总线：任意 Bot 把需要用户知道的信息发布到主 Bot 收件箱。
   * 写入主 Bot 会 broadcast inbox.changed，桌面端据此弹窗；主 Bot 收件箱同时展示来源与详情。
   * dedupeKey 相同则只入箱一次，避免轮询任务每轮刷屏。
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
    if (await this.isNotificationMuted(title + "\n" + detail)) {
      return { id: "muted", deduped: true, muted: true };
    }
    const key = input.dedupeKey?.trim();
    const id = key
      ? "notice-" + createHash("sha256").update(key).digest("hex").slice(0, 24)
      : "notice-" + randomUUID();
    const existing = await this.inbox.list();
    if (existing.some((entry) => entry.id === id)) return { id, deduped: true };
    await this.inbox.append({
      id,
      botId: DEFAULT_BOT_ID,
      type: "notice",
      title,
      ...(detail ? { detail } : {}),
      createdAt: Date.now(),
      read: false,
    });

    // 同一条通知也落进主 Bot 对话：用户能直接在聊天界面看到，并针对它给出反馈。
    const main = this.states.get(DEFAULT_BOT_ID);
    if (main) {
      const now = Date.now();
      const text = "[" + source + " 上报] " + title + (detail ? "\n" + detail : "");
      const turn: TurnView = {
        id: "turn-" + randomUUID(),
        botId: DEFAULT_BOT_ID,
        clientTurnId: "notice-" + randomUUID(),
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
      this.broadcastHost({ type: "bot.changed", id: DEFAULT_BOT_ID, action: "turn.ended" });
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
    this.broadcastHost({ type: "inbox.changed", id: DEFAULT_BOT_ID, action: "appended" });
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
