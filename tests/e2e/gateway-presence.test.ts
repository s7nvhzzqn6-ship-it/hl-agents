import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function withGateway(fn: (gateway: RunningGateway, base: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-presence-"));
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

interface Stream {
  controller: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
}

async function openSse(base: string, pathname: string, headers: Record<string, string>): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(base + pathname, { headers, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream");
  const stream: Stream = {
    controller,
    reader: res.body!.getReader(),
    decoder: new TextDecoder(),
    buffer: "",
  };
  // 先读掉连接注释，确保服务端已登记订阅
  await waitForText(stream, (text) => text.includes(": connected"));
  return stream;
}

async function waitForText(
  stream: Stream,
  predicate: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  while (!predicate(stream.buffer)) {
    const chunk = await Promise.race([
      stream.reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SSE text timeout; buffer=" + stream.buffer)), timeoutMs),
      ),
    ]);
    if (chunk.done) break;
    stream.buffer += stream.decoder.decode(chunk.value, { stream: true });
  }
  const text = stream.buffer;
  stream.buffer = "";
  return text;
}

/** 等待指定类型事件，跳过其它事件；返回解析后的 data */
async function waitForEvent(
  stream: Stream,
  eventType: string,
  predicate: (data: any) => boolean = () => true,
  timeoutMs = 3000,
): Promise<any> {
  while (true) {
    const boundary = stream.buffer.indexOf("\n\n");
    if (boundary >= 0) {
      const block = stream.buffer.slice(0, boundary);
      stream.buffer = stream.buffer.slice(boundary + 2);
      const eventLine = block.split("\n").find((line) => line.startsWith("event: "));
      if (eventLine && eventLine.slice(7).trim() === eventType) {
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine) {
          const data = JSON.parse(dataLine.slice(6));
          if (predicate(data)) return data;
        }
      }
      continue;
    }
    const chunk = await Promise.race([
      stream.reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SSE event timeout: " + eventType + "; buffer=" + stream.buffer)), timeoutMs),
      ),
    ]);
    if (chunk.done) throw new Error("SSE closed while waiting for " + eventType);
    stream.buffer += stream.decoder.decode(chunk.value, { stream: true });
  }
}

async function closeSse(stream: Stream): Promise<void> {
  stream.controller.abort();
  await stream.reader.cancel().catch(() => undefined);
}

async function setup(base: string, gateway: RunningGateway) {
  const bootstrap = await api(base, "POST", "/api/bootstrap", {
    body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
  });
  assert.equal(bootstrap.status, 200);
  const owner = cookieOf(bootstrap.res);
  for (const name of ["alice", "bob", "carol"]) {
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
  const carol = await login("carol");
  const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
  const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;
  const carolMe = (await api(base, "GET", "/api/auth/me", { cookie: carol })).body.user;
  const req = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
  await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
  return { owner, alice, bob, carol, aliceMe, bobMe, carolMe };
}

test("Gateway 在线状态：用户/主电脑连接驱动 online，隐私 showOnline 生效且实时推送 friend.presence", async () => {
  await withGateway(async (gateway, base) => {
    const s = await setup(base, gateway);
    const aliceEvents = await openSse(base, "/api/events", { cookie: s.alice });

    const initial = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.friends.length, 1);
    assert.equal(initial.body.friends[0].online, false);

    // Bob 打开用户事件流 → 在线，Alice 收到 friend.presence
    const bobEvents = await openSse(base, "/api/events", { cookie: s.bob });
    const onlineEvent = await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === true,
    );
    assert.equal(onlineEvent.online, true);
    const afterOnline = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(afterOnline.body.friends[0].online, true);

    // Bob 关闭连接 → 离线
    await closeSse(bobEvents);
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === false,
    );
    const afterOffline = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(afterOffline.body.friends[0].online, false);

    // 主电脑 Host 事件通道在线也算在线（主 Bot 可达）
    const host = await api(base, "POST", "/api/hosts", {
      cookie: s.bob,
      body: { id: "bob-pc", name: "Bob 主电脑", platform: "win32" },
    });
    assert.equal(host.status, 201);
    const hostHeaders = { "x-host-id": "bob-pc", "x-host-secret": host.body.hostSecret as string };
    const bobHost = await openSse(base, "/api/host/events", hostHeaders);
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === true,
    );
    const afterHostOnline = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(afterHostOnline.body.friends[0].online, true);
    await closeSse(bobHost);
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === false,
    );

    // 隐私：Bob 关闭 showOnline → Alice 立即看到 false；重新打开后恢复真实在线态
    const bobEvents2 = await openSse(base, "/api/events", { cookie: s.bob });
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === true,
    );
    const hide = await api(base, "PATCH", "/api/me/privacy", { cookie: s.bob, body: { showOnline: false } });
    assert.equal(hide.status, 200);
    assert.equal(hide.body.privacy.showOnline, false);
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === false,
    );
    const hiddenList = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(hiddenList.body.friends[0].online, false);

    // 隐藏期间断开不向好友广播任何在线变化（短暂等待确认没有新事件到达）
    await closeSse(bobEvents2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!aliceEvents.buffer.includes("event: friend.presence"), "隐藏期间不应推送在线变化");

    // 重新打开展示：Bob 此时离线，保持 false；再上线后好友看到 true
    await api(base, "PATCH", "/api/me/privacy", { cookie: s.bob, body: { showOnline: true } });
    const bobEvents3 = await openSse(base, "/api/events", { cookie: s.bob });
    await waitForEvent(
      aliceEvents,
      "friend.presence",
      (data) => data.userId === s.bobMe.id && data.online === true,
    );
    const visibleAgain = await api(base, "GET", "/api/friends", { cookie: s.alice });
    assert.equal(visibleAgain.body.friends[0].online, true);

    await closeSse(bobEvents3);
    await closeSse(aliceEvents);
  });
});

test("Gateway 同源代理：关闭 /gateway-api/api/events SSE 后释放在线订阅，不再残留在线态", async () => {
  await withGateway(async (gateway, base) => {
    const s = await setup(base, gateway);
    const dir = await mkdtemp(path.join(os.tmpdir(), "hl-presence-proxy-"));
    let host: RunningWebServer | undefined;
    try {
      host = await startWebServer({
        config: {
          apiKey: "fake",
          baseUrl: "http://fake",
          model: "fake",
          workspace: path.join(dir, "workspace"),
          maxSteps: 4,
          maxToolCalls: 4,
          configPath: null,
        },
        provider: new FakeProvider([]),
        allowBash: false,
        dataDir: path.join(dir, "data"),
        botsDir: path.join(dir, "bots"),
        skillsDir: path.join(dir, "skills"),
        port: 0,
        gatewayUrl: base,
      });
      const hostBase = host.url.replace(/\/$/, "");
      // Host 登录绑定给其他账号，避免 Bob 自身的主电脑影响在线判定
      const bind = await api(hostBase, "POST", "/api/auth/login", {
        body: { username: "admin", password: "admin-pass" },
      });
      assert.equal(bind.status, 200);

      const before = await api(base, "GET", "/api/friends", { cookie: s.alice });
      assert.equal(before.body.friends[0].online, false);

      // Bob 经 Host 同源代理订阅 Gateway 用户事件流；先建立 Alice 事件流以接收在线态变化
      const aliceEvents = await openSse(base, "/api/events", { cookie: s.alice });
      const proxied = await openSse(hostBase, "/gateway-api/api/events", { cookie: s.bob });
      await waitForEvent(
        aliceEvents,
        "friend.presence",
        (data) => data.userId === s.bobMe.id && data.online === true,
      );

      // 模拟关闭页面/刷新导致 SSE 断开；Host 代理必须同时断开上游连接
      await closeSse(proxied);
      await waitForEvent(
        aliceEvents,
        "friend.presence",
        (data) => data.userId === s.bobMe.id && data.online === false,
      );
      const after = await api(base, "GET", "/api/friends", { cookie: s.alice });
      assert.equal(after.body.friends[0].online, false);
      await closeSse(aliceEvents);
    } finally {
      await host?.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

test("Gateway Host 社交接口：主电脑鉴权、好友在线概览、以主 Bot 身份发私聊与授权校验", async () => {
  await withGateway(async (gateway, base) => {
    const s = await setup(base, gateway);
    const hostRes = await api(base, "POST", "/api/hosts", {
      cookie: s.alice,
      body: { id: "alice-pc", name: "Alice 主电脑", platform: "win32" },
    });
    assert.equal(hostRes.status, 201);
    const hostSecret = hostRes.body.hostSecret as string;
    const hostHeaders = { "x-host-id": "alice-pc", "x-host-secret": hostSecret };
    const conversation = await api(base, "POST", "/api/dm/conversations", {
      cookie: s.alice,
      body: { userId: s.bobMe.id },
    });
    assert.equal(conversation.status, 200);
    const conversationId = conversation.body.conversation.id as string;

    // 未授权主 Bot 时概览与发送都反映不可发
    const overviewOff = await api(base, "GET", `/api/host/social/overview?ownerUserId=${s.aliceMe.id}`, {
      headers: hostHeaders,
    });
    assert.equal(overviewOff.status, 200);
    assert.equal(overviewOff.body.self.id, s.aliceMe.id);
    assert.equal(overviewOff.body.friends.length, 1);
    const bobFriend = overviewOff.body.friends[0];
    assert.equal(bobFriend.user.id, s.bobMe.id);
    assert.equal(bobFriend.online, false);
    assert.equal(bobFriend.conversationId, conversationId);
    assert.equal(bobFriend.canBotMessage, false);
    assert.equal(bobFriend.botMode, "off");
    // 省略 ownerUserId 默认取 Host 所有者
    const overviewDefault = await api(base, "GET", "/api/host/social/overview", { headers: hostHeaders });
    assert.equal(overviewDefault.status, 200);
    assert.equal(overviewDefault.body.self.id, s.aliceMe.id);

    // 凭证错误 / 非主电脑 / 非好友均被拒
    const badSecret = await api(base, "GET", "/api/host/social/overview", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": "wrong" },
    });
    assert.equal(badSecret.status, 401);
    const second = await api(base, "POST", "/api/hosts", {
      cookie: s.alice,
      body: { id: "alice-laptop", name: "Alice 笔记本", platform: "win32" },
    });
    const notHome = await api(base, "GET", `/api/host/social/overview?ownerUserId=${s.aliceMe.id}`, {
      headers: { "x-host-id": "alice-laptop", "x-host-secret": second.body.hostSecret as string },
    });
    assert.equal(notHome.status, 403);
    assert.equal(notHome.body.error.code, "NOT_HOME_HOST");

    // 默认 off：发送被拒并提示授权
    const denied = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        friendUserId: s.bobMe.id,
        content: "未授权",
      },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, "BOT_REPLY_NOT_AUTHORIZED");

    // 非好友发送被拒
    const notFriend = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        friendUserId: s.carolMe.id,
        content: "x",
      },
    });
    assert.equal(notFriend.status, 403);
    assert.equal(notFriend.body.error.code, "NOT_FRIENDS");

    // 授权 reply 后：概览 canBotMessage=true，发送成功并且 Bob 实时收到 bot 消息
    await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: s.alice,
      body: { mode: "reply" },
    });
    const overviewReply = await api(base, "GET", `/api/host/social/overview?ownerUserId=${s.aliceMe.id}`, {
      headers: hostHeaders,
    });
    assert.equal(overviewReply.body.friends[0].canBotMessage, true);
    assert.equal(overviewReply.body.friends[0].botMode, "reply");

    const bobEvents = await openSse(base, "/api/events", { cookie: s.bob });
    const sent = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        friendUserId: s.bobMe.id,
        content: "你好，我是 Alice 的助手",
        clientMessageId: "host-social-1",
      },
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.message.senderType, "bot");
    assert.equal(sent.body.message.senderBotId, "main-alice");
    assert.equal(sent.body.message.onBehalfOfUserId, s.aliceMe.id);
    assert.equal(sent.body.friend.user.id, s.bobMe.id);
    const dmEvent = await waitForEvent(
      bobEvents,
      "dm.message",
      (data) => data.message?.content === "你好，我是 Alice 的助手",
    );
    assert.equal(dmEvent.message.conversationId, conversationId);

    // 幂等重试不重复写入
    const replay = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        friendUserId: s.bobMe.id,
        content: "重复内容",
        clientMessageId: "host-social-1",
      },
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.message.id, sent.body.message.id);

    // 对方关闭接收 Bot 回复 → 概览 canBotMessage=false，发送被拒
    await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: s.bob,
      body: { allowBotReplies: false },
    });
    const overviewDenied = await api(base, "GET", `/api/host/social/overview?ownerUserId=${s.aliceMe.id}`, {
      headers: hostHeaders,
    });
    assert.equal(overviewDenied.body.friends[0].canBotMessage, false);
    assert.equal(overviewDenied.body.friends[0].peerAllowsBotReplies, false);
    const peerDenied = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        ownerUserId: s.aliceMe.id,
        botId: "main-alice",
        friendUserId: s.bobMe.id,
        content: "被拒收",
      },
    });
    assert.equal(peerDenied.status, 403);
    assert.equal(peerDenied.body.error.code, "PEER_BOT_REPLIES_DISABLED");

    await closeSse(bobEvents);
  });
});
