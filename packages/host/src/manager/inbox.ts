import type { HostEvent, InboxEntryView, InboxView, TurnView } from "@hl/protocol";
import type { ConversationState } from "../manager.ts";
import { isLegacyInboxReply } from "../store.ts";
import type { InboxStore } from "../store.ts";

/** 收件箱视图与未读计数需要的 BotManager 能力。 */
interface Ctx {
  states: Map<string, ConversationState>;
  inbox: InboxStore;
  inboxUnread: Map<string, number>;
  broadcastHost(event: HostEvent): void;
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
   * Turn 结束时只把失败/中断写进 Inbox：这些需要用户处理。
   * 正常回复已在对话历史里，不再复制一份到收件箱。
   */
  async appendInboxTurnEnd(
    this: Ctx,
    state: ConversationState,
    turn: TurnView,
  ): Promise<void> {
    // 内部轮与委托目标轮的结果都会回到发起方对话，不该再制造未读
    if (turn.internal || turn.forwardedBy) return;
    if (turn.status === "done") return;
    const botName = state.profile.name;
    const title = `${botName} 未能完成回复（${turn.errorCode ?? turn.status}）`;
    try {
      await this.inbox.append({
        id: "inbox-" + turn.id,
        botId: turn.botId,
        type: "failure",
        title,
        turnId: turn.id,
        createdAt: turn.endedAt ?? Date.now(),
        read: false,
      });
    } catch {
      // Inbox 落盘失败时不能只加内存计数，否则会出现没有条目的“幽灵未读”
      return;
    }
    this.inboxUnread.set(turn.botId, (this.inboxUnread.get(turn.botId) ?? 0) + 1);
    this.broadcastHost({
      type: "inbox.changed",
      id: turn.botId,
      action: "appended",
    });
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
