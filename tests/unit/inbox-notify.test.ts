import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InboxStore } from "@hl/domain-bots";
import { inboxApi } from "@hl/domain-bots";
import { collaborationTools } from "@hl/domain-bots";
import { createDelegationBackfill } from "@hl/domain-bots";
import { NotificationPreferenceStore } from "@hl/domain-intelligence";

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
    publishNotice: (input: {
      fromBotId: string;
      title: string;
      detail?: string;
      dedupeKey?: string;
      sourceName?: string;
      sourceType?: "notice" | "scheduled" | "delegation" | "proactive" | "failure" | "reply" | "question";
      taskName?: string;
    }) => inboxApi.publishNotice.call(ctx as never, input),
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
    assert.equal(entry.turnId, undefined, "通知只进入收件箱/今天通知流，不再伪装成对话 Turn");
    assert.ok(
      events.some((event) => (event as { type?: string }).type === "inbox.changed"),
      "应广播 inbox.changed 让桌面弹窗",
    );
    assert.equal(turns.length, 0, "通知不应写入主 Bot 对话");
    assert.equal(contextNotes.length, 0, "通知不应进入主 Bot 上下文");
    assert.equal(conversations.length, 0, "通知不改变会话快照");

    const second = await ctx.publishNotice({
      fromBotId: "worker",
      title: "新邮件 / OA 待办",
      detail: "GitHub CI 失败；OA 需要重新过验证码。",
      dedupeKey: "mail-check-2026-12-13",
    });
    assert.equal(second.deduped, true, "同一 dedupeKey 不应重复入箱");
    assert.equal((await ctx.inboxView()).unreadTotal, 1);
    assert.equal(second.id, first.id);
    assert.equal(turns.length, 0, "去重后不产生任何对话记录");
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
    assert.equal(turns.length, 0, "通知不写入主 Bot 对话");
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
    assert.equal(turns.length, 0);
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

test("inbox: publishNotice 保存完整正文与来源类型，供详情弹窗展示", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-detail-"));
  try {
    const { ctx } = makeCtx(root);
    const longDetail = "第一段\n" + "详情".repeat(1500);
    await ctx.publishNotice({
      fromBotId: "worker",
      title: "长报告",
      detail: longDetail,
      sourceType: "scheduled",
      taskName: "巡检任务",
    });
    const entry = (await ctx.inboxView()).entries[0]!;
    assert.equal(entry.sourceName, "通信助手");
    assert.equal(entry.sourceType, "scheduled");
    assert.equal(entry.taskName, "巡检任务");
    assert.ok((entry.detail ?? "").length > 2000, "正文不应在 2000 字处截断");
    assert.ok(entry.detail?.startsWith("第一段"));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("inbox: 后台委派结果只进收件箱，不写回来源对话", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-delegation-"));
  try {
    const { ctx } = makeCtx(root);
    const main = {
      record: { botId: "main", turns: [] as unknown[], messages: [] as unknown[] },
      profile: { name: "主 Bot" },
      runtime: { appendContextMessage: () => undefined },
    };
    const backfillCtx = {
      states: new Map([["main", main]]),
      registry: { get: async () => ({ status: "active" }) },
      inbox: (ctx as unknown as { inbox: unknown }).inbox,
      inboxUnread: new Map<string, number>(),
      store: { root },
      activeDelegations: new Set<string>(),
      epoch: "test",
      ensureState: async () => main,
      saveNow: async () => undefined,
      collectDelegationFiles: async () => [],
      appendTurnEnd: async () => undefined,
      broadcastHost: () => undefined,
      broadcast: () => undefined,
      metaOf: () => ({ botId: "main" }),
      activeTurnOf: () => null,
      hasOwnRunningTurn: () => false,
      linkedWorkspacePaths: () => [],
      turnFilesNote: () => "",
      publishNotice: (input: {
        fromBotId: string;
        title: string;
        detail?: string;
        dedupeKey?: string;
        sourceName?: string;
        sourceType?: "notice" | "scheduled" | "delegation" | "proactive" | "failure" | "reply" | "question";
        taskName?: string;
      }) => inboxApi.publishNotice.call(ctx as never, input),
    };
    const book = createDelegationBackfill();
    const targetTurn = {
      id: "turn-target",
      botId: "worker",
      clientTurnId: "c1",
      status: "done",
      startedAt: Date.now() - 1000,
      endedAt: Date.now(),
      user: { id: "u1", role: "user", content: "巡检", createdAt: Date.now() - 1000 },
      assistant: { id: "a1", role: "assistant", content: "发现 2 台设备重启", deliveryStatus: "delivered", createdAt: Date.now() },
      tools: [],
    } as never;
    book.pending.set("turn-target", {
      kind: "tool",
      fromBotId: "main",
      targetId: "worker",
      targetName: "通信助手",
      task: "巡检设备",
      startedAt: Date.now() - 1000,
      background: true,
    });
    await book.complete(backfillCtx as never, targetTurn);
    assert.equal(main.record.turns.length, 0, "后台委派结果不应写回主对话 Turn");
    const view = await inboxApi.inboxView.call(ctx as never);
    assert.equal(view.unreadTotal, 1);
    const entry = view.entries[0]!;
    assert.equal(entry.sourceName, "通信助手");
    assert.equal(entry.sourceType, "delegation");
    assert.match(entry.detail ?? "", /发现 2 台设备重启/);
    assert.match(entry.title, /巡检设备/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
