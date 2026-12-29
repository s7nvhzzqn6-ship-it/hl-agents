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
    input: {
      fromBotId: string;
      title: string;
      detail?: string;
      dedupeKey?: string;
      /** 真实来源名称；缺省用来源 Bot 名。用于后台定时任务、事项汇总等 */
      sourceName?: string;
      /** 来源类型：默认 notice */
      sourceType?: InboxEntryView["sourceType"];
      /** 定时任务名称 */
      taskName?: string;
    },
  ): Promise<{ id: string; deduped: boolean; muted?: boolean }> {
    const rawTitle = redactSecrets(input.title.trim()).slice(0, 120);
    if (!rawTitle) throw new Error("title is required");
    // 收件箱保存完整正文供详情弹窗展示，不再在 2000 字处截断。
    const detail = redactSecrets((input.detail ?? "").trim()).slice(0, 20_000);
    const source =
      input.sourceName?.trim() ||
      this.states.get(input.fromBotId)?.profile.name?.trim() ||
      input.fromBotId;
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
    // 通知只进入收件箱 / “今天”的通知流，不再伪装成对话消息写进主 Bot 上下文。
    // 主 Bot 需要时可通过 Today / matter_list / inbox 视图查看，避免通知污染主对话与记忆。
    await this.inbox.append({
      id,
      botId: mainId,
      type: "notice",
      title,
      ...(detail ? { detail } : {}),
      sourceName: source,
      sourceType: input.sourceType ?? "notice",
      ...(input.taskName?.trim() ? { taskName: input.taskName.trim().slice(0, 120) } : {}),
      createdAt: Date.now(),
      read: false,
    });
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
