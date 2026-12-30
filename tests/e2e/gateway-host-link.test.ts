import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";

async function withGateway(fn: (gateway: RunningGateway, base: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-link-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  try {
    await fn(gateway, gateway.url.replace(/\/$/, ""));
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

async function setup(base: string, gateway: RunningGateway) {
  const bootstrap = await api(base, "POST", "/api/bootstrap", {
    body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
  });
  assert.equal(bootstrap.status, 200);
  const owner = cookieOf(bootstrap.res);
  for (const name of ["alice", "bob"]) {
    const created = await api(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: name, password: name + "-pass", role: "member" },
    });
    assert.equal(created.status, 201);
  }
  const login = async (name: string) =>
    cookieOf((await api(base, "POST", "/api/auth/login", { body: { username: name, password: name + "-pass" } })).res);
  const alice = await login("alice");
  const bob = await login("bob");
  const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
  const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;
  const req = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
  await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
  const host = await api(base, "POST", "/api/hosts", {
    cookie: alice,
    body: { id: "alice-pc", name: "Alice 主电脑", platform: "win32" },
  });
  assert.equal(host.status, 201);
  const conversation = await api(base, "POST", "/api/dm/conversations", {
    cookie: alice,
    body: { userId: bobMe.id },
  });
  assert.equal(conversation.status, 200);
  return {
    alice,
    bob,
    aliceMe,
    bobMe,
    hostSecret: host.body.hostSecret as string,
    conversationId: conversation.body.conversation.id as string,
  };
}

function openSse(base: string, pathname: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const promise = fetch(base + pathname, { headers, signal: controller.signal }).then((res) => {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    return { res, reader, decoder };
  });
  return { controller, promise };
}

async function readUntil(
  stream: { reader: ReadableStreamDefaultReader<Uint8Array>; decoder: TextDecoder },
  predicate: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  let buffer = "";
  while (!predicate(buffer)) {
    const chunk = await Promise.race([
      stream.reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SSE timeout; buffer=" + buffer)), timeoutMs),
      ),
    ]);
    if (chunk.done) break;
    buffer += stream.decoder.decode(chunk.value, { stream: true });
  }
  return buffer;
}

function eventData(buffer: string, eventType: string): any {
  const block = buffer
    .split("\n\n")
    .find((part) => part.includes("event: " + eventType));
  assert.ok(block, "missing SSE event " + eventType + " in " + buffer);
  const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(dataLine);
  return JSON.parse(dataLine!.slice(6));
}

test("Gateway 私聊 Bot 授权：默认 off、listen/draft/reply、Host 通道与对方拒收", async () => {
  await withGateway(async (gateway, base) => {
    const s = await setup(base, gateway);
    const hostHeaders = { "x-host-id": "alice-pc", "x-host-secret": s.hostSecret };

    // 建立主电脑 Host 事件通道
    const hostSse = openSse(base, "/api/host/events", hostHeaders);
    const hostStream = await hostSse.promise;
    await hostStream.reader.read(); // 连接注释

    // 默认 off：Bob 发第一条消息，主电脑不应收到事件
    const first = await api(base, "POST", `/api/dm/conversations/${s.conversationId}/messages`, {
      cookie: s.bob,
      body: { content: "第一条：默认不监听", clientMessageId: "b1" },
    });
    assert.equal(first.status, 201);
    const defaultConv = await api(base, "GET", "/api/dm/conversations", { cookie: s.alice });
    assert.equal(defaultConv.body.conversations[0].botPolicy.mode, "off");
    assert.equal(defaultConv.body.conversations[0].botPolicy.allowBotReplies, true);
    assert.equal(defaultConv.body.conversations[0].botPolicy.peerAllowsBotReplies, true);

    // Alice 开启 listen；Bob 发第二条 → 主电脑只收到第二条
    const listen = await api(base, "PATCH", `/api/dm/conversations/${s.conversationId}/bot-policy`, {
      cookie: s.alice,
      body: { mode: "listen" },
    });
    assert.equal(listen.status, 200);
    assert.equal(listen.body.conversation.botPolicy.mode, "listen");
    const second = await api(base, "POST", `/api/dm/conversations/${s.conversationId}/messages`, {
      cookie: s.bob,
      body: { content: "第二条：请监听", clientMessageId: "b2" },
    });
    assert.equal(second.status, 201);
    const hostBuffer = await readUntil(hostStream, (text) => text.includes("event: dm.message"));
    const hostEvent = eventData(hostBuffer, "dm.message");
    assert.equal(hostEvent.ownerUserId, s.aliceMe.id);
    assert.equal(hostEvent.peerUserId, s.bobMe.id);
    assert.equal(hostEvent.botMode, "listen");
    assert.equal(hostEvent.message.content, "第二条：请监听");
    // recentMessages 携带该会话最近历史供私聊助手参考，包含未开启监听前的第一条用户消息；
    // 默认 off 时不投递事件由上面的 botMode/message 断言保证。
    assert.ok(Array.isArray(hostEvent.recentMessages));
    assert.equal(hostEvent.recentMessages.at(-1)?.content, "第二条：请监听");
    assert.ok(hostEvent.recentMessages.some((message: any) => message.content === "第一条：默认不监听"));

    // listen 模式不允许直接代发
    const deniedReply = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "未授权回复",
      },
    });
    assert.equal(deniedReply.status, 403);
    assert.equal(deniedReply.body.error.code, "BOT_REPLY_NOT_AUTHORIZED");

    // 错误 hostSecret 拒绝
    const badHost = await api(base, "POST", "/api/host/dm/messages", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": "wrong" },
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "x",
      },
    });
    assert.equal(badHost.status, 401);

    // 授权 reply 后 Host 代发；Bob 收到带 Bot 身份的消息
    await api(base, "PATCH", `/api/dm/conversations/${s.conversationId}/bot-policy`, {
      cookie: s.alice,
      body: { mode: "reply" },
    });
    const reply = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "你好，我是 Alice 的助手",
        clientMessageId: "bot-reply-1",
      },
    });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.message.senderType, "bot");
    assert.equal(reply.body.message.senderBotId, "main-alice");
    assert.equal(reply.body.message.onBehalfOfUserId, s.aliceMe.id);
    // 幂等重试不重复发送
    const replay = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "重复内容",
        clientMessageId: "bot-reply-1",
      },
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.message.id, reply.body.message.id);
    const bobHistory = await api(base, "GET", `/api/dm/conversations/${s.conversationId}/messages?limit=20`, {
      cookie: s.bob,
    });
    const botMessages = bobHistory.body.messages.filter((m: any) => m.senderType === "bot");
    assert.equal(botMessages.length, 1);
    assert.equal(botMessages[0].content, "你好，我是 Alice 的助手");

    // 非主电脑不能代发
    await api(base, "POST", "/api/hosts", {
      cookie: s.alice,
      body: { id: "alice-laptop", name: "Alice 笔记本", platform: "win32" },
    });
    const laptopHost = await api(base, "POST", "/api/hosts", {
      cookie: s.alice,
      body: { id: "alice-laptop-2", name: "Alice 二号本" },
    });
    const notHome = await api(base, "POST", "/api/host/dm/messages", {
      headers: { "x-host-id": "alice-laptop-2", "x-host-secret": laptopHost.body.hostSecret },
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "from non-home",
      },
    });
    assert.equal(notHome.status, 403);
    assert.equal(notHome.body.error.code, "NOT_HOME_HOST");

    // Bob 关闭接收对方 Bot 自动回复 → 代发被拒
    const deny = await api(base, "PATCH", `/api/dm/conversations/${s.conversationId}/bot-policy`, {
      cookie: s.bob,
      body: { allowBotReplies: false },
    });
    assert.equal(deny.status, 200);
    assert.equal(deny.body.conversation.botPolicy.allowBotReplies, false);
    const blockedReply = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "被拒收",
      },
    });
    assert.equal(blockedReply.status, 403);
    assert.equal(blockedReply.body.error.code, "PEER_BOT_REPLIES_DISABLED");

    // draft 模式：Host 生成草稿，只推送给主人设备，不写入会话消息
    await api(base, "PATCH", `/api/dm/conversations/${s.conversationId}/bot-policy`, {
      cookie: s.alice,
      body: { mode: "draft" },
    });
    const userSse = openSse(base, "/api/events", { cookie: s.alice });
    const userStream = await userSse.promise;
    await userStream.reader.read();
    const draft = await api(base, "POST", "/api/host/dm/drafts", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "候选草稿回复",
      },
    });
    assert.equal(draft.status, 201);
    const draftBuffer = await readUntil(userStream, (text) => text.includes("event: dm.bot_draft"));
    const draftEvent = eventData(draftBuffer, "dm.bot_draft");
    assert.equal(draftEvent.message.content, "候选草稿回复");
    assert.equal(draftEvent.ownerUserId, s.aliceMe.id);
    const afterDraft = await api(base, "GET", `/api/dm/conversations/${s.conversationId}/messages?limit=20`, {
      cookie: s.alice,
    });
    assert.ok(!afterDraft.body.messages.some((m: any) => m.content === "候选草稿回复"));

    // listen 模式下 draft 接口拒绝
    await api(base, "PATCH", `/api/dm/conversations/${s.conversationId}/bot-policy`, {
      cookie: s.alice,
      body: { mode: "listen" },
    });
    const draftDenied = await api(base, "POST", "/api/host/dm/drafts", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        conversationId: s.conversationId,
        content: "未授权草稿",
      },
    });
    assert.equal(draftDenied.status, 403);
    assert.equal(draftDenied.body.error.code, "BOT_DRAFT_NOT_AUTHORIZED");

    hostSse.controller.abort();
    userSse.controller.abort();
  });
});
