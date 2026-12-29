import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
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
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res, text };
}

test("Gateway DM 路由模块接线：用户私聊与主机社交接口行为保持一致", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-dm-wired-"));
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const admin = cookieOf(adminLogin.res);

    for (const name of ["alice", "bob"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const login = async (name: string) =>
      cookieOf(
        (
          await api(base, "POST", "/api/auth/login", {
            body: { username: name, password: `${name}-pass` },
          })
        ).res,
      );
    const alice = await login("alice");
    const bob = await login("bob");
    const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
    const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;

    const friendReq = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { handle: "bob" },
    });
    assert.equal(friendReq.status, 201);
    const accepted = await api(
      base,
      "POST",
      `/api/friends/requests/${friendReq.body.request.id}/accept`,
      { cookie: bob },
    );
    assert.equal(accepted.status, 200);

    // CSRF、未认证与输入校验
    const csrf = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      headers: { origin: "https://evil.example" },
      body: { userId: bobMe.id },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error.code, "CSRF_REJECTED");

    const unauthenticated = await api(base, "GET", "/api/dm/conversations");
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.body.error.code, "UNAUTHENTICATED");

    const badInput = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: 123 },
    });
    assert.equal(badInput.status, 422);
    assert.equal(badInput.body.error.code, "INVALID_INPUT");
    assert.equal(badInput.body.error.message, "userId 必须是字符串");

    const selfDm = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: aliceMe.id },
    });
    assert.equal(selfDm.status, 422);
    assert.equal(selfDm.body.error.code, "SELF_DM");

    const opened = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: bobMe.id },
    });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id as string;
    assert.deepEqual(
      opened.body.conversation.participants.map((p: any) => p.id).sort(),
      [aliceMe.id, bobMe.id].sort(),
    );

    const sendPath = `/api/dm/conversations/${conversationId}/messages`;
    const first = await api(base, "POST", sendPath, {
      cookie: alice,
      body: { content: "first", clientMessageId: "c-1" },
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.message.content, "first");

    // clientMessageId 幂等：重复发送返回同一条消息
    const duplicate = await api(base, "POST", sendPath, {
      cookie: alice,
      body: { content: "first", clientMessageId: "c-1" },
    });
    assert.equal(duplicate.status, 201);
    assert.equal(duplicate.body.message.id, first.body.message.id);

    const second = await api(base, "POST", sendPath, {
      cookie: alice,
      body: { content: "second" },
    });
    assert.equal(second.status, 201);
    const third = await api(base, "POST", sendPath, {
      cookie: alice,
      body: { content: "third" },
    });
    assert.equal(third.status, 201);

    const badContent = await api(base, "POST", sendPath, {
      cookie: alice,
      body: { content: 42 },
    });
    assert.equal(badContent.status, 422);
    assert.equal(badContent.body.error.code, "INVALID_INPUT");

    // 消息分页
    const page1 = await api(base, "GET", `${sendPath}?limit=2`, { cookie: bob });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.messages.length, 2);
    assert.equal(page1.body.hasMore, true);
    assert.deepEqual(
      page1.body.messages.map((m: any) => m.content),
      ["second", "third"],
    );
    const older = await api(
      base,
      "GET",
      `${sendPath}?limit=2&before=${page1.body.messages[0].createdAt}`,
      { cookie: bob },
    );
    assert.equal(older.status, 200);
    assert.deepEqual(
      older.body.messages.map((m: any) => m.content),
      ["first"],
    );
    assert.equal(older.body.hasMore, false);
    const fallbackLimit = await api(base, "GET", `${sendPath}?limit=abc&before=nope`, {
      cookie: bob,
    });
    assert.equal(fallbackLimit.status, 200);
    assert.equal(fallbackLimit.body.messages.length, 3);

    // 未读与已读游标
    const beforeRead = (
      await api(base, "GET", "/api/dm/conversations", { cookie: bob })
    ).body.conversations.find((c: any) => c.id === conversationId);
    assert.equal(beforeRead.unread, 3);
    const read = await api(base, "POST", `/api/dm/conversations/${conversationId}/read`, {
      cookie: bob,
      body: { messageId: third.body.message.id },
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.conversation.unread, 0);
    const afterRead = (
      await api(base, "GET", "/api/dm/conversations", { cookie: bob })
    ).body.conversations.find((c: any) => c.id === conversationId);
    assert.equal(afterRead.unread, 0);

    // 会话偏好：静音 + 归档（默认列表隐藏、includeArchived 可见）
    const prefs = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/prefs`, {
      cookie: alice,
      body: { muted: true, archived: true, ignored: "x" },
    });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.body.conversation.muted, true);
    assert.equal(prefs.body.conversation.archived, true);
    assert.equal(
      (
        await api(base, "GET", "/api/dm/conversations", { cookie: alice })
      ).body.conversations.some((c: any) => c.id === conversationId),
      false,
    );
    assert.equal(
      (
        await api(base, "GET", "/api/dm/conversations?includeArchived=1", { cookie: alice })
      ).body.conversations.some((c: any) => c.id === conversationId),
      true,
    );
    const restored = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/prefs`, {
      cookie: alice,
      body: { muted: false, archived: false },
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.conversation.archived, false);

    // 主 Bot 授权策略
    const badPolicy = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: alice,
      body: { mode: "bogus" },
    });
    assert.equal(badPolicy.status, 422);
    assert.equal(badPolicy.body.error.code, "INVALID_BOT_MODE");
    const policy = await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: alice,
      body: { mode: "reply", allowBotReplies: true },
    });
    assert.equal(policy.status, 200);
    assert.equal(policy.body.conversation.botPolicy.mode, "reply");

    // 主机注册与主机社交接口
    const hostRes = await api(base, "POST", "/api/hosts", {
      cookie: alice,
      body: { id: "alice-pc", name: "Alice PC", platform: "win32" },
    });
    assert.equal(hostRes.status, 201);
    const hostHeaders = {
      "x-host-id": "alice-pc",
      "x-host-secret": hostRes.body.hostSecret as string,
    };

    const badSecret = await api(base, "GET", "/api/host/social/overview", {
      headers: { "x-host-id": "alice-pc", "x-host-secret": "wrong" },
    });
    assert.equal(badSecret.status, 401);
    assert.equal(badSecret.body.error.code, "INVALID_HOST_SECRET");

    const notHome = await api(
      base,
      "GET",
      `/api/host/social/overview?ownerUserId=${encodeURIComponent(bobMe.id)}`,
      { headers: hostHeaders },
    );
    assert.equal(notHome.status, 403);
    assert.equal(notHome.body.error.code, "NOT_HOME_HOST");

    const overview = await api(base, "GET", "/api/host/social/overview", {
      headers: hostHeaders,
    });
    assert.equal(overview.status, 200);
    assert.equal(overview.body.self.id, aliceMe.id);
    assert.equal(overview.body.friends.length, 1);
    assert.equal(overview.body.friends[0].user.id, bobMe.id);
    assert.equal(overview.body.friends[0].conversationId, conversationId);
    assert.equal(overview.body.friends[0].canBotMessage, true);

    const notFriends = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: { friendUserId: aliceMe.id, botId: "bot-1", content: "hi" },
    });
    assert.equal(notFriends.status, 403);
    assert.equal(notFriends.body.error.code, "NOT_FRIENDS");

    const botSend = await api(base, "POST", "/api/host/social/dm", {
      headers: hostHeaders,
      body: {
        friendUserId: bobMe.id,
        botId: "bot-1",
        content: "bot hello",
        clientMessageId: "bot-c1",
      },
    });
    assert.equal(botSend.status, 201);
    assert.equal(botSend.body.message.senderType, "bot");
    assert.equal(botSend.body.message.content, "bot hello");
    assert.equal(botSend.body.friend.user.id, bobMe.id);

    const hostDm = await api(base, "POST", "/api/host/dm/messages", {
      headers: hostHeaders,
      body: {
        ownerUserId: aliceMe.id,
        botId: "bot-1",
        conversationId,
        content: "host dm hi",
        clientMessageId: "host-c1",
      },
    });
    assert.equal(hostDm.status, 201);
    assert.equal(hostDm.body.message.content, "host dm hi");
    assert.equal(hostDm.body.message.senderType, "bot");

    const missingHostHeader = await api(base, "POST", "/api/host/dm/messages", {
      headers: { "x-host-secret": "x" },
      body: {
        ownerUserId: aliceMe.id,
        botId: "bot-1",
        conversationId,
        content: "hi",
      },
    });
    assert.equal(missingHostHeader.status, 422);
    assert.equal(missingHostHeader.body.error.code, "INVALID_INPUT");

    const draftDenied = await api(base, "POST", "/api/host/dm/drafts", {
      headers: hostHeaders,
      body: {
        ownerUserId: aliceMe.id,
        conversationId,
        content: "draft text",
        botId: "bot-1",
      },
    });
    assert.equal(draftDenied.status, 403);
    assert.equal(draftDenied.body.error.code, "BOT_DRAFT_NOT_AUTHORIZED");

    const draftPolicy = await api(
      base,
      "PATCH",
      `/api/dm/conversations/${conversationId}/bot-policy`,
      { cookie: alice, body: { mode: "draft" } },
    );
    assert.equal(draftPolicy.status, 200);
    const draft = await api(base, "POST", "/api/host/dm/drafts", {
      headers: hostHeaders,
      body: {
        ownerUserId: aliceMe.id,
        conversationId,
        content: "draft text",
        botId: "bot-1",
      },
    });
    assert.equal(draft.status, 201);
    assert.deepEqual(draft.body, { ok: true });
    const messagesAfterDraft = await api(base, "GET", `${sendPath}?limit=50`, { cookie: bob });
    assert.equal(
      messagesAfterDraft.body.messages.some((m: any) => m.content === "draft text"),
      false,
    );

    // 软删除仅对当前用户隐藏；重新打开会话恢复
    const deleted = await api(base, "DELETE", `/api/dm/conversations/${conversationId}`, {
      cookie: alice,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });
    assert.equal(
      (
        await api(base, "GET", "/api/dm/conversations", { cookie: alice })
      ).body.conversations.some((c: any) => c.id === conversationId),
      false,
    );
    assert.equal(
      (
        await api(base, "GET", "/api/dm/conversations", { cookie: bob })
      ).body.conversations.some((c: any) => c.id === conversationId),
      true,
    );
    const reopened = await api(base, "POST", "/api/dm/conversations", {
      cookie: alice,
      body: { userId: bobMe.id },
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.conversation.id, conversationId);
    assert.equal(
      (
        await api(base, "GET", "/api/dm/conversations", { cookie: alice })
      ).body.conversations.some((c: any) => c.id === conversationId),
      true,
    );

    // 发送频率限制：超过 120 条/分钟后返回 429 DM_RATE_LIMITED
    let rateLimited: Awaited<ReturnType<typeof api>> | undefined;
    let burstSent = 0;
    for (let index = 0; index < 140; index += 1) {
      const response = await api(base, "POST", sendPath, {
        cookie: alice,
        body: { content: `burst-${index}`, clientMessageId: `burst-${index}` },
      });
      if (response.status === 429) {
        rateLimited = response;
        break;
      }
      assert.equal(response.status, 201);
      burstSent += 1;
    }
    assert.ok(rateLimited, "expected DM_RATE_LIMITED response");
    assert.equal(rateLimited!.body.error.code, "DM_RATE_LIMITED");
    assert.ok(burstSent > 0);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
