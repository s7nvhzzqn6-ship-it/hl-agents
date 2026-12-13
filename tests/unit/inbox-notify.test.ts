import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InboxStore } from "../../packages/host/src/store.ts";
import { inboxApi } from "../../packages/host/src/manager/inbox.ts";
import { collaborationTools } from "../../packages/host/src/manager/tools/collaboration-tools.ts";

function makeCtx(root: string) {
  const events: unknown[] = [];
  const ctx = {
    states: new Map([
      ["worker", { record: { botId: "worker" }, profile: { name: "通信助手" } }],
    ]),
    inbox: new InboxStore(root),
    inboxUnread: new Map<string, number>(),
    broadcastHost(event: unknown) {
      events.push(event);
    },
    inboxView: () => inboxApi.inboxView.call(ctx as never),
    recomputeUnread: () => inboxApi.recomputeUnread.call(ctx as never),
    publishNotice: (
      input: { fromBotId: string; title: string; detail?: string; dedupeKey?: string },
    ) => inboxApi.publishNotice.call(ctx as never, input),
  };
  return { ctx, events };
}

test("inbox: publishNotice 写入主 Bot 收件箱、广播未读并按 key 去重", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-inbox-notify-"));
  try {
    const { ctx, events } = makeCtx(root);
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
    assert.ok(
      events.some((event) => (event as { type?: string }).type === "inbox.changed"),
      "应广播 inbox.changed 让桌面弹窗",
    );

    const second = await ctx.publishNotice({
      fromBotId: "worker",
      title: "新邮件 / OA 待办",
      detail: "GitHub CI 失败；OA 需要重新过验证码。",
      dedupeKey: "mail-check-2026-12-13",
    });
    assert.equal(second.deduped, true, "同一 dedupeKey 不应重复入箱");
    assert.equal((await ctx.inboxView()).unreadTotal, 1);
    assert.equal(second.id, first.id);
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
