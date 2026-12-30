import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  DmBotPolicyView,
  DmConversationView,
  DmMessageView,
  FriendContactView,
  FriendGroupView,
  GatewayEvent,
  GatewayHostEvent,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayPushPayload } from "../../packages/gateway/src/push.ts";
import {
  createGatewayDmRoutes,
  handleGatewayDmRequest,
  type GatewayDmRouteContext,
} from "../../packages/gateway/src/modules/dm/routes.ts";

const OWNER: User = { id: "u-owner", name: "owner", role: "member" };
const PEER: User = { id: "u-peer", name: "peer", role: "member" };

function conversationView(
  id = "dm-1",
  participants: User[] = [OWNER, PEER],
  botPolicy: DmBotPolicyView = {
    mode: "off",
    allowBotReplies: true,
    peerAllowsBotReplies: true,
  },
): DmConversationView {
  return {
    id,
    participants,
    unread: 0,
    createdAt: 100,
    updatedAt: 200,
    muted: false,
    archived: false,
    botPolicy,
  };
}

function messageView(
  id = "m-1",
  conversationId = "dm-1",
  content = "hello",
): DmMessageView {
  return {
    id,
    conversationId,
    senderType: "user",
    senderUserId: OWNER.id,
    content,
    createdAt: 300,
  };
}

interface CapturedResponse {
  status: number;
  body: unknown;
}

interface PushCall {
  userIds: readonly string[];
  payload: GatewayPushPayload;
}

interface HarnessState {
  body: Record<string, unknown>;
  responses: CapturedResponse[];
  csrfCalls: number;
  rejectOrigin: boolean;
  cookies: Record<string, User>;
  usersById: Record<string, User>;
  conversation: DmConversationView;
  botPolicy: DmBotPolicyView;
  messagesResult: { messages: DmMessageView[]; hasMore: boolean };
  sendResult: { message: DmMessageView; conversation: DmConversationView };
  subscriberCounts: Record<string, number>;
  muted: Set<string>;
  homeHosts: Record<string, string | undefined>;
  hostSecrets: Record<string, string>;
  hostOwners: Record<string, string>;
  friends: FriendContactView[];
  groups: FriendGroupView[];
  foundConversation: DmConversationView | null;
  openError?: HttpError;
  sendError?: HttpError;
  prefError?: HttpError;
  deleteError?: HttpError;
  readError?: HttpError;
  policyError?: HttpError;
  deliverError?: HttpError;
  // call captures
  openCalls: Array<{ userId: string; peerUserId: string }>;
  listConversationCalls: Array<{ userId: string; includeArchived?: boolean }>;
  updatePrefsCalls: Array<{ userId: string; conversationId: string; input: Record<string, unknown> }>;
  deleteCalls: Array<{ userId: string; conversationId: string }>;
  listMessagesCalls: Array<{
    userId: string;
    conversationId: string;
    options: { limit?: number; before?: number };
  }>;
  sendMessageCalls: Array<{
    userId: string;
    conversationId: string;
    input: { content: string; clientMessageId?: string };
  }>;
  markReadCalls: Array<{ userId: string; conversationId: string; input: Record<string, unknown> }>;
  updateBotPolicyCalls: Array<{
    userId: string;
    conversationId: string;
    input: Record<string, unknown>;
  }>;
  getConversationCalls: Array<{ userId: string; conversationId: string }>;
  getBotPolicyCalls: Array<{ userId: string; conversationId: string }>;
  findConversationCalls: Array<{ userId: string; peerUserId: string }>;
  rateLimitCalls: string[];
  events: Array<{ kind: "publish" | "publishMany"; users: string[]; event: GatewayEvent }>;
  pushCalls: PushCall[];
  hostEvents: Array<{ hostId: string; event: GatewayHostEvent }>;
  deliverCalls: Array<{
    ownerUserId: string;
    input: { botId: string; conversationId: string; content: string; clientMessageId?: string };
  }>;
}

interface Harness {
  ctx: GatewayDmRouteContext;
  state: HarnessState;
}

function createHarness(): Harness {
  const conversation = conversationView();
  const policy: DmBotPolicyView = {
    mode: "off",
    allowBotReplies: true,
    peerAllowsBotReplies: true,
  };
  const message = messageView();
  const state: HarnessState = {
    body: {},
    responses: [],
    csrfCalls: 0,
    rejectOrigin: false,
    cookies: {
      "cookie-owner": OWNER,
      "cookie-peer": PEER,
    },
    usersById: { [OWNER.id]: OWNER, [PEER.id]: PEER },
    conversation,
    botPolicy: policy,
    messagesResult: { messages: [message], hasMore: false },
    sendResult: { message, conversation },
    subscriberCounts: {},
    muted: new Set(),
    homeHosts: { [OWNER.id]: "host-owner", [PEER.id]: "host-peer" },
    hostSecrets: { "host-owner": "secret-owner", "host-peer": "secret-peer" },
    hostOwners: { "host-owner": OWNER.id, "host-peer": PEER.id },
    friends: [],
    groups: [],
    foundConversation: conversation,
    openCalls: [],
    listConversationCalls: [],
    updatePrefsCalls: [],
    deleteCalls: [],
    listMessagesCalls: [],
    sendMessageCalls: [],
    markReadCalls: [],
    updateBotPolicyCalls: [],
    getConversationCalls: [],
    getBotPolicyCalls: [],
    findConversationCalls: [],
    rateLimitCalls: [],
    events: [],
    pushCalls: [],
    hostEvents: [],
    deliverCalls: [],
  };

  const ctx: GatewayDmRouteContext = {
    accounts: {
      requireUser(cookieHeader) {
        const user = cookieHeader ? state.cookies[cookieHeader] : undefined;
        if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        return user;
      },
      requireUserById(userId) {
        const user = state.usersById[userId];
        if (!user) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
        return user;
      },
    },
    social: {
      listGroups() {
        return state.groups;
      },
      listFriends() {
        return state.friends;
      },
    },
    dm: {
      async openConversation(userId, peerUserId) {
        state.openCalls.push({ userId, peerUserId });
        if (state.openError) throw state.openError;
        return state.conversation;
      },
      listConversations(userId, options = {}) {
        state.listConversationCalls.push({
          userId,
          ...(options.includeArchived !== undefined
            ? { includeArchived: options.includeArchived }
            : {}),
        });
        return [state.conversation];
      },
      async updateConversationPrefs(userId, conversationId, input) {
        state.updatePrefsCalls.push({
          userId,
          conversationId,
          input: input as Record<string, unknown>,
        });
        if (state.prefError) throw state.prefError;
        return state.conversation;
      },
      async deleteConversationForUser(userId, conversationId) {
        state.deleteCalls.push({ userId, conversationId });
        if (state.deleteError) throw state.deleteError;
      },
      listMessages(userId, conversationId, options = {}) {
        state.listMessagesCalls.push({ userId, conversationId, options });
        return state.messagesResult;
      },
      async sendMessage(userId, conversationId, input) {
        state.sendMessageCalls.push({ userId, conversationId, input });
        if (state.sendError) throw state.sendError;
        return state.sendResult;
      },
      async markRead(userId, conversationId, input = {}) {
        state.markReadCalls.push({
          userId,
          conversationId,
          input: input as Record<string, unknown>,
        });
        if (state.readError) throw state.readError;
        return state.conversation;
      },
      async updateBotPolicy(userId, conversationId, input) {
        state.updateBotPolicyCalls.push({
          userId,
          conversationId,
          input: input as Record<string, unknown>,
        });
        if (state.policyError) throw state.policyError;
        return state.conversation;
      },
      getConversation(userId, conversationId) {
        state.getConversationCalls.push({ userId, conversationId });
        return state.conversation;
      },
      getBotPolicy(userId, conversationId) {
        state.getBotPolicyCalls.push({ userId, conversationId });
        return state.botPolicy;
      },
      isMuted(userId, conversationId) {
        return state.muted.has(`${userId}:${conversationId}`);
      },
      findConversationBetween(userId, peerUserId) {
        state.findConversationCalls.push({ userId, peerUserId });
        return state.foundConversation;
      },
    },
    events: {
      publish(userId, event) {
        state.events.push({ kind: "publish", users: [userId], event });
      },
      publishMany(userIds, event) {
        state.events.push({ kind: "publishMany", users: [...userIds], event });
      },
      subscriberCount(userId) {
        return state.subscriberCounts[userId] ?? 0;
      },
    },
    push: {
      async notifyUsers(userIds, payload) {
        state.pushCalls.push({ userIds: [...userIds], payload });
        return { sent: 0, failed: 0 };
      },
    },
    hosts: {
      homeHostId(userId) {
        return state.homeHosts[userId];
      },
      isHomeHost(userId, hostId) {
        return state.homeHosts[userId] === hostId;
      },
      verifyHostSecret(hostId, secret) {
        if (state.hostSecrets[hostId] !== secret) {
          throw new HttpError(401, "HOST_UNAUTHORIZED", "Host 凭证无效");
        }
        return { id: hostId, ownerUserId: state.hostOwners[hostId] ?? "" };
      },
    },
    hostEvents: {
      publish(hostId, event) {
        state.hostEvents.push({ hostId, event });
      },
    },
    dmSendRateLimit: {
      consume(userId) {
        state.rateLimitCalls.push(userId);
      },
    },
    async deliverBotMessage(ownerUserId, input) {
      state.deliverCalls.push({ ownerUserId, input });
      if (state.deliverError) throw state.deliverError;
      return state.sendResult;
    },
    assertSameOrigin() {
      state.csrfCalls += 1;
      if (state.rejectOrigin) {
        throw new HttpError(403, "CSRF_REJECTED", "请求来源不被允许");
      }
    },
    sendJson(res, status, body) {
      void res;
      state.responses.push({ status, body });
    },
    async readJson() {
      return state.body;
    },
    requireString(value, field, max = 4000) {
      if (typeof value !== "string") throw new HttpError(422, "INVALID_INPUT", `${field} 必须是字符串`);
      if (value.length > max) throw new HttpError(422, "INVALID_INPUT", `${field} 过长`);
      return value;
    },
  };
  return { ctx, state };
}

function fakeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const fakeRes = {} as ServerResponse;

async function invoke(
  harness: Harness,
  method: string,
  pathWithQuery: string,
  options: { headers?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<boolean> {
  const { ctx, state } = harness;
  state.body = options.body ?? {};
  const url = new URL(pathWithQuery, "http://localhost");
  return handleGatewayDmRequest(ctx, fakeReq(options.headers ?? {}), fakeRes, url, method);
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { cookie: "cookie-owner", ...extra };
}

test("gateway DM routes: unknown path returns false without auth or CSRF", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "POST", "/api/not-dm", { body: {} });
  assert.equal(handled, false);
  assert.equal(harness.state.csrfCalls, 0);
  assert.equal(harness.state.responses.length, 0);

  // Known path prefix with unknown nested route also returns false.
  const nested = await invoke(harness, "GET", "/api/dm/unknown/route");
  assert.equal(nested, false);
});

test("gateway DM routes: auth required and CSRF on mutating methods", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => invoke(harness, "GET", "/api/dm/conversations"),
    (error: unknown) => error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
  );

  // GET does not run CSRF.
  await invoke(harness, "GET", "/api/dm/conversations", { headers: authHeaders() });
  assert.equal(harness.state.csrfCalls, 0);

  harness.state.rejectOrigin = true;
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations", {
        headers: authHeaders(),
        body: { userId: PEER.id },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 1);
  assert.equal(harness.state.openCalls.length, 0);
});

test("gateway DM routes: create conversation and friend/block errors propagate", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "POST", "/api/dm/conversations", {
    headers: authHeaders(),
    body: { userId: PEER.id },
  });
  assert.equal(handled, true);
  assert.deepEqual(harness.state.openCalls, [{ userId: OWNER.id, peerUserId: PEER.id }]);
  assert.equal(harness.state.responses.at(-1)?.status, 200);
  assert.deepEqual(harness.state.responses.at(-1)?.body, { conversation: harness.state.conversation });

  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations", {
        headers: authHeaders(),
        body: { userId: 123 },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "userId 必须是字符串",
  );

  harness.state.openError = new HttpError(403, "BLOCKED", "无法与该用户私聊");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations", {
        headers: authHeaders(),
        body: { userId: PEER.id },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "BLOCKED",
  );

  harness.state.openError = new HttpError(403, "NOT_FRIENDS", "只能和好友私聊");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations", {
        headers: authHeaders(),
        body: { userId: PEER.id },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "NOT_FRIENDS",
  );
});

test("gateway DM routes: list conversations includeArchived flag", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/dm/conversations", { headers: authHeaders() });
  await invoke(harness, "GET", "/api/dm/conversations?includeArchived=1", { headers: authHeaders() });
  await invoke(harness, "GET", "/api/dm/conversations?includeArchived=true", { headers: authHeaders() });
  await invoke(harness, "GET", "/api/dm/conversations?includeArchived=0", { headers: authHeaders() });
  assert.deepEqual(harness.state.listConversationCalls, [
    { userId: OWNER.id, includeArchived: false },
    { userId: OWNER.id, includeArchived: true },
    { userId: OWNER.id, includeArchived: true },
    { userId: OWNER.id, includeArchived: false },
  ]);
  assert.deepEqual(harness.state.responses.at(-1)?.body, {
    conversations: [harness.state.conversation],
  });
});

test("gateway DM routes: list messages validates limit and before query params", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/dm/conversations/dm-1/messages", {
    headers: authHeaders(),
  });
  await invoke(harness, "GET", "/api/dm/conversations/dm-1/messages?limit=abc", {
    headers: authHeaders(),
  });
  await invoke(
    harness,
    "GET",
    "/api/dm/conversations/dm-1/messages?limit=10&before=not-a-number",
    { headers: authHeaders() },
  );
  await invoke(harness, "GET", "/api/dm/conversations/dm-1/messages?limit=10&before=123", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.listMessagesCalls, [
    { userId: OWNER.id, conversationId: "dm-1", options: { limit: 50 } },
    { userId: OWNER.id, conversationId: "dm-1", options: { limit: 50 } },
    { userId: OWNER.id, conversationId: "dm-1", options: { limit: 10 } },
    { userId: OWNER.id, conversationId: "dm-1", options: { limit: 10, before: 123 } },
  ]);
  assert.deepEqual(harness.state.responses.at(-1)?.body, harness.state.messagesResult);
});

test("gateway DM routes: send message validates input, rate limits and emits side effects", async () => {
  const harness = createHarness();
  const { state } = harness;

  // Validation failure happens after rate limit consume but before send.
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations/dm-1/messages", {
        headers: authHeaders(),
        body: { content: 42 },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "content 必须是字符串",
  );
  assert.deepEqual(state.rateLimitCalls, [OWNER.id]);
  assert.equal(state.sendMessageCalls.length, 0);

  // Recipient offline and unmuted, bot policy off => push, no host event.
  await invoke(harness, "POST", "/api/dm/conversations/dm-1/messages", {
    headers: authHeaders(),
    body: { content: "hello", clientMessageId: "c-1" },
  });
  assert.equal(state.responses.at(-1)?.status, 201);
  assert.deepEqual(state.responses.at(-1)?.body, state.sendResult);
  assert.deepEqual(state.sendMessageCalls, [
    {
      userId: OWNER.id,
      conversationId: "dm-1",
      input: { content: "hello", clientMessageId: "c-1" },
    },
  ]);
  assert.equal(state.rateLimitCalls.length, 2);
  // Recipient event first, then sender event.
  assert.equal(state.events.length, 2);
  assert.deepEqual(state.events[0], {
    kind: "publish",
    users: [PEER.id],
    event: {
      type: "dm.message",
      conversationId: "dm-1",
      message: state.sendResult.message,
    },
  });
  assert.deepEqual(state.events[1], {
    kind: "publish",
    users: [OWNER.id],
    event: {
      type: "dm.message",
      conversationId: "dm-1",
      message: state.sendResult.message,
    },
  });
  assert.equal(state.pushCalls.length, 1);
  assert.deepEqual(state.pushCalls[0]?.userIds, [PEER.id]);
  assert.equal(state.pushCalls[0]?.payload.title, "hl · 新消息");
  assert.equal(state.pushCalls[0]?.payload.body, `owner: ${state.sendResult.message.content.slice(0, 120)}`);
  assert.equal(state.pushCalls[0]?.payload.url, `/?dm=${encodeURIComponent(OWNER.id)}`);
  assert.equal(state.pushCalls[0]?.payload.tag, "dm-dm-1");
  assert.equal(state.hostEvents.length, 0);

  // Recipient subscribed and muted, bot policy listen => no push, host event emitted.
  state.subscriberCounts[PEER.id] = 1;
  state.muted.add(`${PEER.id}:dm-1`);
  state.botPolicy = {
    mode: "listen",
    allowBotReplies: true,
    peerAllowsBotReplies: true,
  };
  state.events.length = 0;
  state.pushCalls.length = 0;
  state.hostEvents.length = 0;
  state.getConversationCalls.length = 0;
  await invoke(harness, "POST", "/api/dm/conversations/dm-1/messages", {
    headers: authHeaders(),
    body: { content: "second" },
  });
  assert.equal(state.pushCalls.length, 0);
  assert.equal(state.hostEvents.length, 1);
  assert.equal(state.hostEvents[0]?.hostId, "host-peer");
  assert.equal(state.hostEvents[0]?.event.type, "dm.message");
  assert.equal(state.hostEvents[0]?.event.ownerUserId, PEER.id);
  assert.equal(state.hostEvents[0]?.event.peerUserId, OWNER.id);
  assert.equal(state.hostEvents[0]?.event.botMode, "listen");
  assert.deepEqual(state.sendMessageCalls.at(-1)?.input, { content: "second" });

  // sendMessage errors propagate.
  state.sendError = new HttpError(422, "EMPTY_MESSAGE", "消息不能为空");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations/dm-1/messages", {
        headers: authHeaders(),
        body: { content: "x" },
      }),
    (error: unknown) => error instanceof HttpError && error.code === "EMPTY_MESSAGE",
  );
});

test("gateway DM routes: read, prefs, bot-policy and delete return exact shapes", async () => {
  const harness = createHarness();
  const { state } = harness;

  // read
  await invoke(harness, "POST", "/api/dm/conversations/dm-1/read", {
    headers: authHeaders(),
    body: { messageId: "m-9" },
  });
  assert.deepEqual(state.markReadCalls, [
    { userId: OWNER.id, conversationId: "dm-1", input: { messageId: "m-9" } },
  ]);
  assert.deepEqual(state.responses.at(-1), {
    status: 200,
    body: { conversation: state.conversation },
  });
  const readEvent = state.events.at(-1);
  assert.equal(readEvent?.event.type, "dm.read");
  assert.equal(readEvent?.event.conversationId, "dm-1");
  assert.equal(readEvent?.event.userId, OWNER.id);
  assert.equal(readEvent?.users[0], PEER.id);

  // read without messageId omits field
  await invoke(harness, "POST", "/api/dm/conversations/dm-1/read", {
    headers: authHeaders(),
    body: {},
  });
  assert.deepEqual(state.markReadCalls.at(-1)?.input, {});

  // prefs: only booleans forwarded
  await invoke(harness, "PATCH", "/api/dm/conversations/dm-1/prefs", {
    headers: authHeaders(),
    body: { muted: true, archived: false, ignored: "x" },
  });
  assert.deepEqual(state.updatePrefsCalls.at(-1), {
    userId: OWNER.id,
    conversationId: "dm-1",
    input: { muted: true, archived: false },
  });
  assert.deepEqual(state.responses.at(-1), {
    status: 200,
    body: { conversation: state.conversation },
  });
  await invoke(harness, "PATCH", "/api/dm/conversations/dm-1/prefs", {
    headers: authHeaders(),
    body: { muted: "yes" },
  });
  assert.deepEqual(state.updatePrefsCalls.at(-1)?.input, {});
  assert.equal(state.csrfCalls, 4);

  // bot-policy: typed fields forwarded
  await invoke(harness, "PATCH", "/api/dm/conversations/dm-1/bot-policy", {
    headers: authHeaders(),
    body: {
      mode: "reply",
      allowBotReplies: false,
      botCooldownMs: 1000,
      botDailyLimit: 20,
      extra: true,
    },
  });
  assert.deepEqual(state.updateBotPolicyCalls.at(-1), {
    userId: OWNER.id,
    conversationId: "dm-1",
    input: {
      mode: "reply",
      allowBotReplies: false,
      botCooldownMs: 1000,
      botDailyLimit: 20,
    },
  });
  assert.deepEqual(state.responses.at(-1), {
    status: 200,
    body: { conversation: state.conversation },
  });
  await invoke(harness, "PATCH", "/api/dm/conversations/dm-1/bot-policy", {
    headers: authHeaders(),
    body: { mode: 5, botCooldownMs: "100", botDailyLimit: null },
  });
  assert.deepEqual(state.updateBotPolicyCalls.at(-1)?.input, {});

  // delete
  await invoke(harness, "DELETE", "/api/dm/conversations/dm-1", {
    headers: authHeaders(),
  });
  assert.deepEqual(state.deleteCalls, [{ userId: OWNER.id, conversationId: "dm-1" }]);
  assert.deepEqual(state.responses.at(-1), { status: 200, body: { ok: true } });

  // ownership errors from store propagate for all conversation-scoped routes
  state.prefError = new HttpError(403, "FORBIDDEN", "无权访问该私聊");
  await assert.rejects(
    () =>
      invoke(harness, "PATCH", "/api/dm/conversations/dm-1/prefs", {
        headers: authHeaders(),
        body: { muted: true },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "FORBIDDEN",
  );
  state.prefError = undefined;
  state.deleteError = new HttpError(403, "FORBIDDEN", "无权访问该私聊");
  await assert.rejects(
    () => invoke(harness, "DELETE", "/api/dm/conversations/dm-1", { headers: authHeaders() }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "FORBIDDEN",
  );
  state.deleteError = undefined;
  state.readError = new HttpError(403, "FORBIDDEN", "无权访问该私聊");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/dm/conversations/dm-1/read", {
        headers: authHeaders(),
        body: {},
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "FORBIDDEN",
  );
  state.readError = undefined;
  state.policyError = new HttpError(403, "FORBIDDEN", "无权访问该私聊");
  await assert.rejects(
    () =>
      invoke(harness, "PATCH", "/api/dm/conversations/dm-1/bot-policy", {
        headers: authHeaders(),
        body: { mode: "reply" },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "FORBIDDEN",
  );
  state.policyError = undefined;

  // decoded conversation id
  await invoke(harness, "DELETE", "/api/dm/conversations/dm%2F1", { headers: authHeaders() });
  assert.equal(state.deleteCalls.at(-1)?.conversationId, "dm/1");

  // createGatewayDmRoutes handler style also works.
  const direct = createGatewayDmRoutes(harness.ctx);
  const url = new URL("/api/dm/conversations", "http://localhost");
  const handledDirect = await direct(
    fakeReq(authHeaders()),
    fakeRes,
    url,
    url.pathname,
    "GET",
  );
  assert.equal(handledDirect, true);
  assert.equal(state.responses.at(-1)?.status, 200);
});

test("gateway DM routes: host dm messages verifies host secret and home-host ownership", async () => {
  const harness = createHarness();
  const { state } = harness;
  const hostOwnerHeaders = {
    "x-host-id": "host-owner",
    "x-host-secret": "secret-owner",
  };

  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/messages", {
        headers: { "x-host-secret": "secret-owner" },
        body: { ownerUserId: OWNER.id },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "x-host-id 必须是字符串",
  );

  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/messages", {
        headers: { "x-host-id": "host-owner", "x-host-secret": "wrong" },
        body: { ownerUserId: OWNER.id },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 401 && error.code === "HOST_UNAUTHORIZED",
  );

  // Peer host cannot act for owner.
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/messages", {
        headers: { "x-host-id": "host-peer", "x-host-secret": "secret-peer" },
        body: { ownerUserId: OWNER.id },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "NOT_HOME_HOST" &&
      error.message === "只有用户的主电脑可以操作主 Bot 社交能力",
  );

  const handled = await invoke(harness, "POST", "/api/host/dm/messages", {
    headers: hostOwnerHeaders,
    body: {
      ownerUserId: OWNER.id,
      botId: "bot-1",
      conversationId: "dm-1",
      content: "hi from bot",
      clientMessageId: "c-2",
    },
  });
  assert.equal(handled, true);
  assert.deepEqual(state.deliverCalls, [
    {
      ownerUserId: OWNER.id,
      input: {
        botId: "bot-1",
        conversationId: "dm-1",
        content: "hi from bot",
        clientMessageId: "c-2",
      },
    },
  ]);
  assert.equal(state.responses.at(-1)?.status, 201);
  assert.deepEqual(state.responses.at(-1)?.body, state.sendResult);

  state.deliverError = new HttpError(403, "BOT_REPLY_NOT_AUTHORIZED", "当前会话尚未授权主 Bot 自动回复");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/messages", {
        headers: hostOwnerHeaders,
        body: {
          ownerUserId: OWNER.id,
          botId: "bot-1",
          conversationId: "dm-1",
          content: "hi",
        },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.code === "BOT_REPLY_NOT_AUTHORIZED",
  );
});

test("gateway DM routes: host social overview enriches friends and checks owner override", async () => {
  const harness = createHarness();
  const { state } = harness;
  const hostHeaders = {
    "x-host-id": "host-owner",
    "x-host-secret": "secret-owner",
  };
  const friend: FriendContactView = {
    user: PEER,
    friendSince: 10,
    groupId: "g-1",
    online: true,
  };
  state.friends = [friend];
  state.groups = [{ id: "g-1", name: "Work", order: 0, createdAt: 1, updatedAt: 2 }];
  state.foundConversation = conversationView("dm-1", [OWNER, PEER], {
    mode: "reply",
    allowBotReplies: true,
    peerAllowsBotReplies: true,
  });
  const conversationWithPolicy = conversationView("dm-1", [OWNER, PEER], {
    mode: "reply",
    allowBotReplies: true,
    peerAllowsBotReplies: true,
  });
  state.conversation = conversationWithPolicy;
  state.foundConversation = conversationWithPolicy;

  await invoke(harness, "GET", "/api/host/social/overview", {
    headers: hostHeaders,
  });
  assert.equal(state.responses.at(-1)?.status, 200);
  assert.deepEqual(state.responses.at(-1)?.body, {
    self: OWNER,
    friends: [
      {
        ...friend,
        groupName: "Work",
        conversationId: "dm-1",
        botMode: "reply",
        peerAllowsBotReplies: true,
        canBotMessage: true,
      },
    ],
    groups: state.groups,
  });
  assert.deepEqual(state.findConversationCalls, [
    { userId: OWNER.id, peerUserId: PEER.id },
  ]);

  // Peer bot mode => canBotMessage false
  state.botPolicy = {
    mode: "draft",
    allowBotReplies: true,
    peerAllowsBotReplies: false,
  };
  state.foundConversation = conversationView("dm-1", [OWNER, PEER], state.botPolicy);
  await invoke(harness, "GET", `/api/host/social/overview?ownerUserId=${OWNER.id}`, {
    headers: hostHeaders,
  });
  const body = state.responses.at(-1)?.body as {
    friends: Array<{
      conversationId?: string;
      botMode?: string;
      peerAllowsBotReplies?: boolean;
      canBotMessage: boolean;
    }>;
  };
  assert.equal(body.friends[0]?.botMode, "draft");
  assert.equal(body.friends[0]?.canBotMessage, false);

  // ownerUserId too long
  await assert.rejects(
    () =>
      invoke(harness, "GET", `/api/host/social/overview?ownerUserId=${"x".repeat(129)}`, {
        headers: hostHeaders,
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "ownerUserId 过长",
  );

  // Non-home host owner override rejected.
  await assert.rejects(
    () =>
      invoke(harness, "GET", `/api/host/social/overview?ownerUserId=${OWNER.id}`, {
        headers: { "x-host-id": "host-peer", "x-host-secret": "secret-peer" },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "NOT_HOME_HOST",
  );
});

test("gateway DM routes: host social dm enforces friend and bot reply authorization", async () => {
  const harness = createHarness();
  const { state } = harness;
  const hostHeaders = {
    "x-host-id": "host-owner",
    "x-host-secret": "secret-owner",
  };
  const friend: FriendContactView = { user: PEER, friendSince: 10, online: false };

  state.friends = [];
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/social/dm", {
        headers: hostHeaders,
        body: { friendUserId: PEER.id, botId: "b", content: "hi" },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "NOT_FRIENDS" &&
      error.message === "对方不是你的好友，无法发送私聊",
  );

  state.friends = [friend];
  state.foundConversation = null;
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/social/dm", {
        headers: hostHeaders,
        body: { friendUserId: PEER.id, botId: "b", content: "hi" },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "BOT_REPLY_NOT_AUTHORIZED",
  );

  state.foundConversation = state.conversation;
  const handled = await invoke(harness, "POST", "/api/host/social/dm", {
    headers: hostHeaders,
    body: {
      friendUserId: PEER.id,
      botId: "bot-1",
      content: "hello friend",
      clientMessageId: "c-3",
    },
  });
  assert.equal(handled, true);
  assert.deepEqual(state.deliverCalls.at(-1), {
    ownerUserId: OWNER.id,
    input: {
      botId: "bot-1",
      conversationId: "dm-1",
      content: "hello friend",
      clientMessageId: "c-3",
    },
  });
  assert.equal(state.responses.at(-1)?.status, 201);
  assert.deepEqual(state.responses.at(-1)?.body, {
    ...state.sendResult,
    friend,
  });

  // ownerUserId in body is honored when trimmed non-empty, and rejected if not home host.
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/social/dm", {
        headers: hostHeaders,
        body: {
          ownerUserId: PEER.id,
          friendUserId: OWNER.id,
          botId: "bot-1",
          content: "hi",
        },
      }),
    (error: unknown) => error instanceof HttpError && error.code === "NOT_HOME_HOST",
  );
});

test("gateway DM routes: host drafts validates ownership/mode and emits event + push", async () => {
  const harness = createHarness();
  const { state } = harness;
  const hostHeaders = {
    "x-host-id": "host-owner",
    "x-host-secret": "secret-owner",
  };
  state.botPolicy = { mode: "draft", allowBotReplies: true, peerAllowsBotReplies: true };

  // Wrong home host
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/drafts", {
        headers: { "x-host-id": "host-peer", "x-host-secret": "secret-peer" },
        body: { ownerUserId: OWNER.id, conversationId: "dm-1", content: "draft", botId: "bot-1" },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "NOT_HOME_HOST" &&
      error.message === "只有用户的主电脑可以生成主 Bot 私聊草稿",
  );

  // Policy not draft
  state.botPolicy = { mode: "reply", allowBotReplies: true, peerAllowsBotReplies: true };
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/dm/drafts", {
        headers: hostHeaders,
        body: { ownerUserId: OWNER.id, conversationId: "dm-1", content: "draft", botId: "bot-1" },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "BOT_DRAFT_NOT_AUTHORIZED" &&
      error.message === "当前会话未开启主 Bot 草稿模式",
  );

  // Success with offline subscriber => event + push
  state.botPolicy = { mode: "draft", allowBotReplies: true, peerAllowsBotReplies: true };
  const handled = await invoke(harness, "POST", "/api/host/dm/drafts", {
    headers: hostHeaders,
    body: { ownerUserId: OWNER.id, conversationId: "dm-1", content: "hello draft", botId: "bot-1" },
  });
  assert.equal(handled, true);
  assert.equal(state.responses.at(-1)?.status, 201);
  assert.deepEqual(state.responses.at(-1)?.body, { ok: true });
  assert.equal(state.events.length, 1);
  const event = state.events[0]!.event;
  assert.equal(event.type, "dm.bot_draft");
  if (event.type === "dm.bot_draft") {
    assert.equal(event.conversationId, "dm-1");
    assert.equal(event.ownerUserId, OWNER.id);
    assert.equal(event.message.senderType, "bot");
    assert.equal(event.message.senderBotId, "bot-1");
    assert.equal(event.message.onBehalfOfUserId, OWNER.id);
    assert.equal(event.message.content, "hello draft");
    assert.ok(event.message.id.startsWith("draft-"));
  }
  assert.equal(state.pushCalls.length, 1);
  assert.deepEqual(state.pushCalls[0]?.userIds, [OWNER.id]);
  assert.equal(state.pushCalls[0]?.payload.title, "hl · 主 Bot 草稿");
  assert.equal(state.pushCalls[0]?.payload.body, "hello draft");
  assert.equal(state.pushCalls[0]?.payload.url, `/?dm=${encodeURIComponent(PEER.id)}`);
  assert.equal(state.pushCalls[0]?.payload.tag, "draft-dm-1");

  // Subscribed user => no push
  state.subscriberCounts[OWNER.id] = 1;
  state.events.length = 0;
  state.pushCalls.length = 0;
  await invoke(harness, "POST", "/api/host/dm/drafts", {
    headers: hostHeaders,
    body: { ownerUserId: OWNER.id, conversationId: "dm-1", content: "quiet", botId: "bot-1" },
  });
  assert.equal(state.events.length, 1);
  assert.equal(state.pushCalls.length, 0);

  // Muted => no push
  state.subscriberCounts[OWNER.id] = 0;
  state.muted.add(`${OWNER.id}:dm-1`);
  state.pushCalls.length = 0;
  await invoke(harness, "POST", "/api/host/dm/drafts", {
    headers: hostHeaders,
    body: { ownerUserId: OWNER.id, conversationId: "dm-1", content: "muted", botId: "bot-1" },
  });
  assert.equal(state.pushCalls.length, 0);
});
