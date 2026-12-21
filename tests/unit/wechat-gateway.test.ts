import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerEvent } from "@hl/contracts";
import { WechatGateway, splitReplyIntoMessages, type WechatManager } from "@hl/host";

function makeManager() {
  let subscriber: ((event: ServerEvent) => void) | null = null;
  const starts: Array<{ botId: string; input: string; clientTurnId: string }> = [];
  const manager: WechatManager = {
    async startTurn(botId, input, clientTurnId) {
      starts.push({ botId, input, clientTurnId });
      return { turnId: "turn-1" };
    },
    async subscribe(_botId, _after, send) {
      subscriber = send;
      return () => {
        subscriber = null;
      };
    },
  };
  return { manager, starts, emit: (e: ServerEvent) => subscriber?.(e) };
}

test("wechat gateway: configure writes settings and view reflects state", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wx-gw-"));
  const { manager } = makeManager();
  const gw = new WechatGateway({ dataDir: dir, manager });
  await gw.init();
  let view = gw.view();
  assert.equal(view.enabled, false);
  assert.equal(view.status, "disabled");

  view = await gw.configure({ enabled: true, botId: "assistant" });
  assert.equal(view.enabled, true);
  assert.equal(view.botId, "assistant");
  // 未绑定微信：状态为 unbound，不启动
  assert.equal(view.status, "unbound");
  await gw.close();
});

test("wechat gateway: init backfills empty botId with default so the channel can start", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wx-gw-empty-bot-"));
  await mkdir(path.join(dir, "wechat"), { recursive: true });
  // 模拟线上故障配置：已启用、已扫码，但 botId 为空（界面漏选）
  await writeFile(
    path.join(dir, "wechat", "settings.json"),
    JSON.stringify({ schemaVersion: 1, enabled: true, botId: "", attachments: true }),
  );
  const { manager } = makeManager();
  const gw = new WechatGateway({ dataDir: dir, manager, defaultBotId: "main" });
  await gw.init();
  assert.equal(gw.view().botId, "main");
  const saved = JSON.parse(
    await readFile(path.join(dir, "wechat", "settings.json"), "utf8"),
  ) as { botId: string };
  assert.equal(saved.botId, "main");
  await gw.close();
});

test("wechat gateway: unbound channel ignores inbound messages", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wx-gw-unbound-"));
  const { manager, starts } = makeManager();
  const gw = new WechatGateway({ dataDir: dir, manager });
  await gw.init();
  await gw.configure({ enabled: true, botId: "assistant" });
  assert.equal(starts.length, 0);
  await gw.close();
  await rm(dir, { recursive: true, force: true });
});

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("wechat gateway: routes inbound text to configured bot and delivers reply on turn.end", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wx-gw-route-"));
  const { manager, starts, emit } = makeManager();
  const originalFetch = globalThis.fetch;
  let pollCount = 0;
  let closing = false;
  const outbound: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/ilink/bot/getupdates")) {
      pollCount += 1;
      if (pollCount === 1) {
        return jsonResponse({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: [
            {
              message_id: 1001,
              message_type: 1,
              message_state: 2,
              from_user_id: "user@im.wechat",
              to_user_id: "bot@im.bot",
              context_token: "ctx-1",
              item_list: [{ type: 1, text_item: { text: "帮我总结会议" } }],
            },
          ],
        });
      }
      // 后续空轮询给一点间隔，避免忙循环；close 后立即返回
      if (!closing) await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ ret: 0, get_updates_buf: `cursor-${pollCount}` });
    }
    if (url.includes("/ilink/bot/getconfig")) return jsonResponse({ ret: 0, typing_ticket: "ticket-1" });
    if (url.includes("/ilink/bot/sendtyping")) return jsonResponse({ ret: 0 });
    if (url.includes("/ilink/bot/sendmessage")) {
      outbound.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ ret: 0 });
    }
    throw new Error("unexpected url: " + url);
  }) as typeof fetch;

  const gw = new WechatGateway({ dataDir: dir, manager });
  try {
    await gw.init();
    await gw.configure({ enabled: true, botId: "assistant" });
    // 网关只从 state.json 恢复绑定状态
    await writeFile(
      path.join(dir, "wechat", "state.json"),
      JSON.stringify({
        schemaVersion: 1,
        credentials: {
          token: "t",
          baseUrl: "https://ilink.test",
          accountId: "bot@im.bot",
          userId: "user@im.wechat",
          savedAt: Date.now(),
        },
        getUpdatesBuf: "",
        contextTokens: {},
        typingTickets: {},
      }),
    );
    await gw.restore();

    await waitFor(() => starts.length === 1);
    assert.equal(starts[0].botId, "assistant");
    assert.match(starts[0].input, /帮我总结会议/);

    emit({
      type: "run",
      turnId: "turn-1",
      event: { type: "text", delta: "会议纪要：三项行动" },
      seq: 1,
    });
    emit({ type: "turn.end", turnId: "turn-1", status: "done", seq: 2 });

    await waitFor(() => outbound.length >= 1);
    const msg = outbound[0].msg as Record<string, unknown>;
    assert.equal(msg.message_type, 2);
    assert.equal(msg.context_token, "ctx-1");
    const items = msg.item_list as Array<{ text_item?: { text?: string } }>;
    assert.equal(items[0].text_item?.text, "会议纪要：三项行动");
  } finally {
    closing = true;
    await gw.close();
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test("wechat gateway: reply splits by paragraph, keeps code fences and respects the piece cap", () => {
  assert.deepEqual(splitReplyIntoMessages("   "), []);
  assert.deepEqual(splitReplyIntoMessages("只有一段"), ["只有一段"]);
  assert.deepEqual(splitReplyIntoMessages("第一段\n\n第二段\n\n第三段"), [
    "第一段",
    "第二段",
    "第三段",
  ]);
  // 代码块内的空行不拆
  const withCode = "说明\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾";
  assert.deepEqual(splitReplyIntoMessages(withCode), [
    "说明",
    "```js\nconst a = 1;\n\nconst b = 2;\n```",
    "结尾",
  ]);
  // 超过上限时合并最短相邻段，总数收敛到 6 且内容不丢
  const many = Array.from({ length: 12 }, (_, i) => `段落${i}`).join("\n\n");
  const pieces = splitReplyIntoMessages(many);
  assert.equal(pieces.length, 6);
  const flattened = pieces.flatMap((piece) => piece.split("\n\n"));
  assert.deepEqual(flattened, Array.from({ length: 12 }, (_, i) => `段落${i}`));
});

test("wechat gateway: delegation backfill is delivered to the bound user's latest context", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wx-gw-backfill-"));
  const { manager } = makeManager();
  const originalFetch = globalThis.fetch;
  const outbound: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/ilink/bot/sendmessage")) {
      outbound.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ ret: 0 });
    }
    throw new Error("unexpected url: " + url);
  }) as typeof fetch;

  const gw = new WechatGateway({ dataDir: dir, manager, defaultBotId: "main" });
  try {
    await gw.init();
    await mkdir(path.join(dir, "wechat"), { recursive: true });
    await writeFile(
      path.join(dir, "wechat", "state.json"),
      JSON.stringify({
        schemaVersion: 1,
        credentials: {
          token: "t",
          baseUrl: "https://ilink.test",
          accountId: "bot@im.bot",
          userId: "user@im.wechat",
          savedAt: Date.now(),
        },
        getUpdatesBuf: "",
        contextTokens: { "user@im.wechat": "ctx-latest" },
        typingTickets: {},
      }),
    );
    // restore 让 client 读取刚写入的凭证，但不拉起长轮询（未启用）
    await gw.restore();
    await gw.configure({ enabled: true });

    gw.deliverBackfill("main", "第一段结果\n\n第二段结果", "done");
    await waitFor(() => outbound.length >= 2);
    for (const body of outbound) {
      const msg = body.msg as Record<string, unknown>;
      assert.equal(msg.to_user_id, "user@im.wechat");
      assert.equal(msg.context_token, "ctx-latest");
    }
    const texts = outbound.map((body) => {
      const msg = body.msg as Record<string, unknown>;
      const items = msg.item_list as Array<{ text_item?: { text?: string } }>;
      return items[0].text_item?.text;
    });
    assert.deepEqual(texts, ["第一段结果", "第二段结果"]);

    // 路由到其他 Bot 的回填不投给微信
    gw.deliverBackfill("other-bot", "不该出现", "done");
    assert.equal(outbound.length, 2);
  } finally {
    await gw.close();
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
