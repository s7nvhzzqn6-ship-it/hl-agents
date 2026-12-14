import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InboxStore } from "../../packages/host/src/store.ts";
import { inboxApi } from "../../packages/host/src/manager/inbox.ts";
import { collaborationTools } from "../../packages/host/src/manager/tools/collaboration-tools.ts";
import { NotificationPreferenceStore } from "../../packages/host/src/notification-preferences.ts";

function makeCtx(root: string) {
  const events: unknown[] = [];
  const turns: unknown[] = [];
  const contextNotes: unknown[] = [];
  const conversations: unknown[] = [];
  const ctx = {
    states: new Map([
      ["worker", { record: { botId: "worker" }, profile: { name: "通信助手" } }],
      [
        "main",
        {
          record: { botId: "main", turns: [], messages: [], status: "idle", updatedAt: "" },
          profile: { name: "主 Bot" },
          runtime: { appendContextMessage: (note: unknown) => contextNotes.push(note) },
          seq: 1,
        },
      ],
    ]),
    epoch: "test",
    inbox: new InboxStore(root),
    inboxUnread: new Map<string, number>(),
    broadcastHost(event: unknown) {
      events.push(event);
    },
    broadcast: (_state: unknown, make: (seq: number) => unknown) => conversations.push(make(1)),
    metaOf: () => ({ botId: "main" }),
    activeTurnOf: () => null,
    hasOwnRunningTurn: () => false,
    isNotificationMuted: async (_text: string) => false,
    saveNow: async () => undefined,
    appendTurnEnd: async (_state: unknown, turn: unknown) => {
      turns.push(turn);
    },
    inboxView: () => inboxApi.inboxView.call(ctx as never),
    recomputeUnread: () => inboxApi.recomputeUnread.call(ctx as never),
    publishNotice: (
      input: { fromBotId: string; title: string; detail?: string; dedupeKey?: string },
    ) => inboxApi.publishNotice.call(ctx as never, input),
  };
  return { ctx, events, turns, contextNotes, conversations };
}

test("inbox: publishNotice 写入主 Bot 收件箱、广播未读并按 key 去重", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-notify-"));
  try {
    const { ctx, events, turns, contextNotes, conversations } = makeCtx(root);
    const first = await ctx.publishNotice({
      fromBotId: "worker",
      title: "新邮件 / OA 待办",
      detail: "GitHub CI 失败；OA 需要重新过验证码。",
      dedupeKey: "mail-check-2026-12-13",
    });
    assert.equal(first.deduped, false);

    const view = await ctx.inboxView();
    assert.equal(view.unreadTotal, 1);
    const entry = view.entries[0]!;
    assert.equal(entry.botId, "main", "通知应归属主 Bot");
    assert.equal(entry.type, "notice");
    assert.match(entry.title, /通信助手.*新邮件/, "标题应带来源 Bot");
    assert.match(entry.detail ?? "", /GitHub CI 失败/);
    assert.ok(entry.turnId, "通知条目应带 turnId，收件箱「查看」可定位到聊天卡片");
    assert.ok(
      events.some((event) => (event as { type?: string }).type === "inbox.changed"),
      "应广播 inbox.changed 让桌面弹窗",
    );
    assert.equal(turns.length, 1, "通知也应写入主 Bot 对话");
    const turn = turns[0] as { kind?: string; assistant?: { content?: string } };
    assert.equal(turn.kind, "notice", "聊天里的通知轮次应标记 kind，便于紧凑展示");
    assert.match(turn.assistant?.content ?? "", /通信助手.*新邮件[\s\S]*GitHub CI 失败/);
    assert.doesNotMatch(turn.assistant?.content ?? "", /\[通信助手\s*上报\]/, "正文不应重复来源前缀");
    assert.ok(contextNotes.length > 0, "通知应进入主 Bot 上下文，便于后续反馈");
    assert.ok(conversations.length > 0, "应广播会话快照让聊天界面刷新");

    const second = await ctx.publishNotice({
      fromBotId: "worker",
      title: "新邮件 / OA 待办",
      detail: "GitHub CI 失败；OA 需要重新过验证码。",
      dedupeKey: "mail-check-2026-12-13",
    });
    assert.equal(second.deduped, true, "同一 dedupeKey 不应重复入箱");
    assert.equal((await ctx.inboxView()).unreadTotal, 1);
    assert.equal(second.id, first.id);
    assert.equal(turns.length, 1, "去重后不应重复写入聊天");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("inbox: 固定 dedupeKey 下出现新信息仍会重新弹窗，完全相同才去重", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-notify-fixedkey-"));
  try {
    const { ctx, events, turns } = makeCtx(root);
    const first = await ctx.publishNotice({
      fromBotId: "worker",
      title: "邮件巡检",
      detail: "未读 0 封。",
      dedupeKey: "mail-check",
    });
    assert.equal(first.deduped, false);

    const second = await ctx.publishNotice({
      fromBotId: "worker",
      title: "邮件巡检",
      detail: "未读 4 封；12306 候补订单兑现成功。",
      dedupeKey: "mail-check",
    });
    assert.equal(second.deduped, false, "固定 key 不应吞掉新信息");
    assert.notEqual(second.id, first.id);
    assert.equal((await ctx.inboxView()).unreadTotal, 2);
    assert.equal(turns.length, 2);
    assert.ok(
      events.filter((event) => (event as { type?: string }).type === "inbox.changed").length >= 2,
      "新信息应再次广播 inbox.changed 触发桌面弹窗",
    );

    const third = await ctx.publishNotice({
      fromBotId: "worker",
      title: "邮件巡检",
      detail: "未读 4 封；12306 候补订单兑现成功。",
      dedupeKey: "mail-check",
    });
    assert.equal(third.deduped, true, "完全相同的报告仍应去重");
    assert.equal((await ctx.inboxView()).unreadTotal, 2);
    assert.equal(turns.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("inbox: 用户静默偏好命中时不再入箱也不再进聊天", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-muted-"));
  try {
    const { ctx, turns } = makeCtx(root);
    ctx.isNotificationMuted = async (_text: string) => true;
    const result = await ctx.publishNotice({
      fromBotId: "worker",
      title: "订阅周报",
      detail: "自动周报，无需动作",
    });
    assert.equal(result.muted, true);
    assert.equal((await ctx.inboxView()).unreadTotal, 0);
    assert.equal(turns.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("inbox: bot_notify_main 工具调用统一通知总线", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-tool-"));
  try {
    const { ctx } = makeCtx(root);
    const tools = collaborationTools.buildNoticeTools.call(ctx as never, "worker");
    const tool = tools.find((item) => item.name === "bot_notify_main");
    assert.ok(tool, "所有 Bot 都应拿到 bot_notify_main");

    const result = (await tool!.run(
      { title: "OA 待办", detail: "一条审批待处理" },
      {} as never,
    )) as {
      ok?: boolean;
      content?: string;
    };
    assert.equal(result.ok, true);
    const view = await ctx.inboxView();
    assert.equal(view.unreadTotal, 1);
    assert.equal(view.entries[0]?.botId, "main");
    assert.match(view.entries[0]?.detail ?? "", /审批待处理/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("notification preferences: 关键词全部命中才静默，且可移除", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-notify-pref-"));
  try {
    const store = new NotificationPreferenceStore(root);
    const rule = await store.add({
      keywords: ["GitHub", "CI"],
      reason: "CI 通知不用提醒",
      createdBy: "main",
    });
    assert.equal(await store.isMuted("GitHub CI failed"), true);
    assert.equal(await store.isMuted("GitHub only"), false, "只命中部分词不应静默");
    assert.equal(await store.remove(rule.id), true);
    assert.equal(await store.isMuted("GitHub CI failed"), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
