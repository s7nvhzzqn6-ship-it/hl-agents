import { createHash, randomUUID } from "node:crypto";
import { redactSecrets } from "@hl/harness";
import type { HostEvent, InboxEntryView, InboxView, TurnView } from "@hl/protocol";
import { DEFAULT_BOT_ID } from "../bots.ts";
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

/**
 * 系统级 / 用户主动造成的失败：在 web.turn.error 日志里已有完整记录，
 * 不需要占用面向用户的收件箱。让用户看到的应当是「任务没做完」这类需要处置的事，
 * 而不是内容被拦、用户自己点了中止这类噪声。
 */
// 只静默两类「无需用户处置」的失败；PROVIDER_ERROR 等真实故障仍进收件箱，
// 因为那恰恰是需要用户修环境/配置的信号，且是「失败要提醒」语义的测试基准。
const SILENT_TURN_ERRORS = new Set([
  "CONTENT_BLOCKED", // 网关内容审核拦截，原因已在 web.turn.error 的 blockedDetail 里
  "ABORTED", // 用户主动中止
]);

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
    // 系统级/用户主动失败不刷收件箱；完整原因仍由 web.turn.error 日志记录。
    if (turn.status === "aborted" || SILENT_TURN_ERRORS.has(turn.errorCode ?? "")) return;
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

  /**
   * 统一通知总线：任意 Bot 把需要用户知道的信息发布到主 Bot 收件箱。
   * 写入主 Bot 会 broadcast inbox.changed，桌面端据此弹窗；主 Bot 收件箱同时展示来源与详情。
   * dedupeKey 相同则只入箱一次，避免轮询任务每轮刷屏。
   */
  async publishNotice(
    this: Ctx,
    input: { fromBotId: string; title: string; detail?: string; dedupeKey?: string },
  ): Promise<{ id: string; deduped: boolean }> {
    const rawTitle = redactSecrets(input.title.trim()).slice(0, 120);
    if (!rawTitle) throw new Error("title is required");
    const detail = redactSecrets((input.detail ?? "").trim()).slice(0, 2_000);
    const source = this.states.get(input.fromBotId)?.profile.name?.trim() || input.fromBotId;
    const title = (source + "：" + rawTitle).slice(0, 120);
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
