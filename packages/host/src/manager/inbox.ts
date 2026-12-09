import type { HostEvent, InboxEntryView, InboxView, TurnView } from "@hl/protocol";
import type { ConversationState } from "../manager.ts";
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
    const entries = await this.inbox.list();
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

  /** Turn 结束时写入用户 Inbox：完成 → 回复；失败/中断 → 失败送达 */
  async appendInboxTurnEnd(
    this: Ctx,
    state: ConversationState,
    turn: TurnView,
    options: { read?: boolean } = {},
  ): Promise<void> {
    // 内部轮与委托目标轮的结果都会回到发起方对话，不该再制造未读
    if (turn.internal || turn.forwardedBy) return;
    const read = options.read ?? false;
    const botName = state.profile.name;
    const isFailure = turn.status !== "done";
    const title = isFailure
      ? `${botName} 未能完成回复（${turn.errorCode ?? turn.status}）`
      : `${botName}：${(turn.assistant?.content ?? "").trim().split("\n")[0].slice(0, 60) || "已回复"}`;
    let appended = false;
    try {
      await this.inbox.append({
        id: "inbox-" + turn.id,
        botId: turn.botId,
        type: isFailure ? "failure" : "reply",
        title,
        turnId: turn.id,
        createdAt: turn.endedAt ?? Date.now(),
        read,
      });
      appended = true;
    } catch {
      // Inbox 落盘失败时不能只加内存计数，否则会出现没有条目的“幽灵未读”
    }
    if (!appended) return;
    if (!read) {
      this.inboxUnread.set(turn.botId, (this.inboxUnread.get(turn.botId) ?? 0) + 1);
    }
    this.broadcastHost({
      type: "inbox.changed",
      id: turn.botId,
      action: read ? "read" : "appended",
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
