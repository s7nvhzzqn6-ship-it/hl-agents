import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendRequestView,
  GatewayEvent,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import {
  createGatewaySocialRoutes,
  handleGatewaySocialRequest,
  type GatewaySocialRouteContext,
} from "../../packages/gateway/src/modules/social/routes.ts";

const OWNER: User = { id: "u-owner", name: "owner", role: "member" };
const PEER: User = { id: "u-peer", name: "peer", role: "member" };

function contactView(user: User, extra: Partial<FriendContactView> = {}): FriendContactView {
  return { user, friendSince: 100, online: false, ...extra };
}

function requestView(
  id = "req-1",
  from: User = OWNER,
  to: User = PEER,
  status: FriendRequestView["status"] = "pending",
): FriendRequestView {
  return { id, from, to, status, createdAt: 100, updatedAt: 100 };
}

function groupView(id = "g-1", name = "Friends", order = 0): FriendGroupView {
  return { id, name, order, createdAt: 100, updatedAt: 100 };
}

const INVITE_VIEW: FriendInviteView = {
  id: "finv-1",
  token: "tok-abc",
  expiresAt: 5000,
  maxUses: 5,
  createdAt: 100,
};

const INVITE_SUMMARY: FriendInviteSummary = {
  id: "finv-1",
  createdBy: OWNER.id,
  createdAt: 100,
  expiresAt: 5000,
  maxUses: 5,
  usedCount: 0,
  status: "pending",
};

interface CapturedResponse {
  status: number;
  body: unknown;
}

interface HarnessState {
  body: Record<string, unknown>;
  responses: CapturedResponse[];
  csrfCalls: number;
  rejectOrigin: boolean;
  cookies: Record<string, User>;
  errors: Partial<Record<string, HttpError>>;
  // return values
  foundUser: User | null;
  friendList: FriendContactView[];
  peerFriendList: FriendContactView[];
  groups: FriendGroupView[];
  reorderedGroups: FriendGroupView[];
  requestsResult: { incoming: FriendRequestView[]; outgoing: FriendRequestView[] };
  sendResult: { request: FriendRequestView; autoAccepted?: FriendContactView };
  acceptRequestResult: FriendContactView;
  rejectResult: FriendRequestView;
  cancelResult: FriendRequestView;
  blocks: User[];
  updatedFriend: FriendContactView;
  createdGroup: FriendGroupView;
  renamedGroup: FriendGroupView;
  acceptedInvite: FriendContactView;
  // call captures
  searchCalls: Array<{ userId: string; handle: string }>;
  createInviteCalls: Array<{ userId: string; input: Record<string, unknown> }>;
  listInvitesCalls: string[];
  acceptInviteCalls: Array<{ userId: string; token: string }>;
  revokeInviteCalls: Array<{ userId: string; inviteId: string }>;
  listFriendsCalls: string[];
  listGroupsCalls: string[];
  listRequestsCalls: string[];
  sendRequestCalls: Array<{ userId: string; input: Record<string, unknown> }>;
  acceptRequestCalls: Array<{ userId: string; requestId: string }>;
  rejectRequestCalls: Array<{ userId: string; requestId: string }>;
  cancelRequestCalls: Array<{ userId: string; requestId: string }>;
  listBlocksCalls: string[];
  blockCalls: Array<{ userId: string; targetId: string }>;
  unblockCalls: Array<{ userId: string; targetId: string }>;
  updateContactCalls: Array<{ userId: string; friendId: string; input: Record<string, unknown> }>;
  removeFriendCalls: Array<{ userId: string; friendId: string }>;
  createGroupCalls: Array<{ userId: string; name: string }>;
  reorderGroupsCalls: Array<{ userId: string; groupIds: string[] }>;
  renameGroupCalls: Array<{ userId: string; groupId: string; name: string }>;
  deleteGroupCalls: Array<{ userId: string; groupId: string }>;
  friendRequestLimiterCalls: string[];
  friendInviteLimiterCalls: string[];
  events: Array<{ userId: string; event: GatewayEvent }>;
  auditCalls: unknown[];
}

interface Harness {
  ctx: GatewaySocialRouteContext;
  state: HarnessState;
}

function createHarness(): Harness {
  const peerContact = contactView(PEER);
  const ownerContact = contactView(OWNER);
  const state: HarnessState = {
    body: {},
    responses: [],
    csrfCalls: 0,
    rejectOrigin: false,
    cookies: {
      "cookie-owner": OWNER,
      "cookie-peer": PEER,
    },
    errors: {},
    foundUser: PEER,
    friendList: [peerContact],
    peerFriendList: [ownerContact],
    groups: [groupView()],
    reorderedGroups: [groupView("g-2", "Work", 0), groupView("g-1", "Friends", 1)],
    requestsResult: { incoming: [requestView()], outgoing: [] },
    sendResult: { request: requestView() },
    acceptRequestResult: peerContact,
    rejectResult: requestView("req-1", OWNER, PEER, "rejected"),
    cancelResult: requestView("req-1", OWNER, PEER, "cancelled"),
    blocks: [PEER],
    updatedFriend: contactView(PEER, { remark: "buddy", pinned: true }),
    createdGroup: groupView("g-new", "New"),
    renamedGroup: groupView("g-1", "Renamed"),
    acceptedInvite: peerContact,
    searchCalls: [],
    createInviteCalls: [],
    listInvitesCalls: [],
    acceptInviteCalls: [],
    revokeInviteCalls: [],
    listFriendsCalls: [],
    listGroupsCalls: [],
    listRequestsCalls: [],
    sendRequestCalls: [],
    acceptRequestCalls: [],
    rejectRequestCalls: [],
    cancelRequestCalls: [],
    listBlocksCalls: [],
    blockCalls: [],
    unblockCalls: [],
    updateContactCalls: [],
    removeFriendCalls: [],
    createGroupCalls: [],
    reorderGroupsCalls: [],
    renameGroupCalls: [],
    deleteGroupCalls: [],
    friendRequestLimiterCalls: [],
    friendInviteLimiterCalls: [],
    events: [],
    auditCalls: [],
  };

  const fail = (method: string): void => {
    const error = state.errors[method];
    if (error) throw error;
  };

  const ctx: GatewaySocialRouteContext = {
    accounts: {
      requireUser(cookieHeader) {
        const user = cookieHeader ? state.cookies[cookieHeader] : undefined;
        if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        return user;
      },
    },
    social: {
      searchByHandle(userId, handle) {
        state.searchCalls.push({ userId, handle });
        fail("searchByHandle");
        return state.foundUser;
      },
      async createFriendInvite(userId, input = {}) {
        state.createInviteCalls.push({ userId, input: input as Record<string, unknown> });
        fail("createFriendInvite");
        return INVITE_VIEW;
      },
      listFriendInvites(userId) {
        state.listInvitesCalls.push(userId);
        fail("listFriendInvites");
        return [INVITE_SUMMARY];
      },
      async acceptFriendInvite(userId, token) {
        state.acceptInviteCalls.push({ userId, token });
        fail("acceptFriendInvite");
        return state.acceptedInvite;
      },
      async revokeFriendInvite(userId, inviteId) {
        state.revokeInviteCalls.push({ userId, inviteId });
        fail("revokeFriendInvite");
        return INVITE_SUMMARY;
      },
      listFriends(userId) {
        state.listFriendsCalls.push(userId);
        fail("listFriends");
        return userId === PEER.id ? state.peerFriendList : state.friendList;
      },
      listGroups(userId) {
        state.listGroupsCalls.push(userId);
        fail("listGroups");
        return state.groups;
      },
      listRequests(userId) {
        state.listRequestsCalls.push(userId);
        fail("listRequests");
        return state.requestsResult;
      },
      async sendRequest(userId, input) {
        state.sendRequestCalls.push({ userId, input: input as Record<string, unknown> });
        fail("sendRequest");
        return state.sendResult;
      },
      async acceptRequest(userId, requestId) {
        state.acceptRequestCalls.push({ userId, requestId });
        fail("acceptRequest");
        return state.acceptRequestResult;
      },
      async rejectRequest(userId, requestId) {
        state.rejectRequestCalls.push({ userId, requestId });
        fail("rejectRequest");
        return state.rejectResult;
      },
      async cancelRequest(userId, requestId) {
        state.cancelRequestCalls.push({ userId, requestId });
        fail("cancelRequest");
        return state.cancelResult;
      },
      listBlocks(userId) {
        state.listBlocksCalls.push(userId);
        fail("listBlocks");
        return state.blocks;
      },
      async blockUser(userId, targetId) {
        state.blockCalls.push({ userId, targetId });
        fail("blockUser");
      },
      async unblockUser(userId, targetId) {
        state.unblockCalls.push({ userId, targetId });
        fail("unblockUser");
      },
      async updateContact(userId, friendId, input) {
        state.updateContactCalls.push({
          userId,
          friendId,
          input: input as Record<string, unknown>,
        });
        fail("updateContact");
        return state.updatedFriend;
      },
      async removeFriend(userId, friendId) {
        state.removeFriendCalls.push({ userId, friendId });
        fail("removeFriend");
      },
      async createGroup(userId, name) {
        state.createGroupCalls.push({ userId, name });
        fail("createGroup");
        return state.createdGroup;
      },
      async reorderGroups(userId, groupIds) {
        state.reorderGroupsCalls.push({ userId, groupIds });
        fail("reorderGroups");
        return state.reorderedGroups;
      },
      async renameGroup(userId, groupId, name) {
        state.renameGroupCalls.push({ userId, groupId, name });
        fail("renameGroup");
        return state.renamedGroup;
      },
      async deleteGroup(userId, groupId) {
        state.deleteGroupCalls.push({ userId, groupId });
        fail("deleteGroup");
      },
    },
    events: {
      publish(userId, event) {
        state.events.push({ userId, event });
      },
    },
    friendRequestRateLimit: {
      consume(userId) {
        state.friendRequestLimiterCalls.push(userId);
      },
    },
    friendInviteRateLimit: {
      consume(userId) {
        state.friendInviteLimiterCalls.push(userId);
      },
    },
    recordAudit(_req, input) {
      state.auditCalls.push(input);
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
  return handleGatewaySocialRequest(ctx, fakeReq(options.headers ?? {}), fakeRes, url, method);
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { cookie: "cookie-owner", ...extra };
}

function lastResponse(harness: Harness): CapturedResponse | undefined {
  return harness.state.responses.at(-1);
}

test("gateway social routes: unknown path returns false without auth or CSRF", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "POST", "/api/not-social", { body: {} });
  assert.equal(handled, false);
  assert.equal(harness.state.csrfCalls, 0);
  assert.equal(harness.state.responses.length, 0);

  const nested = await invoke(harness, "GET", "/api/friends/requests/unknown/path");
  assert.equal(nested, false);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway social routes: auth required, GET skips CSRF, mutating routes enforce CSRF", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => invoke(harness, "GET", "/api/users/search?handle=peer"),
    (error: unknown) =>
      error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
  );
  assert.equal(harness.state.csrfCalls, 0);

  await invoke(harness, "GET", "/api/users/search?handle=peer", { headers: authHeaders() });
  assert.equal(harness.state.csrfCalls, 0);

  harness.state.rejectOrigin = true;
  await assert.rejects(
    () => invoke(harness, "POST", "/api/friend-invites", { headers: authHeaders(), body: {} }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 1);
  assert.deepEqual(harness.state.friendInviteLimiterCalls, []);
  assert.equal(harness.state.createInviteCalls.length, 0);

  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/friends/requests", {
        headers: authHeaders(),
        body: { userId: PEER.id },
      }),
    (error: unknown) => error instanceof HttpError && error.code === "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 2);
  assert.deepEqual(harness.state.friendRequestLimiterCalls, []);
});

test("gateway social routes: users/search handle lookup and not-found error", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/users/search?handle=@peer", {
    headers: authHeaders(),
  });
  assert.equal(handled, true);
  assert.deepEqual(harness.state.searchCalls, [{ userId: OWNER.id, handle: "@peer" }]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { user: PEER });

  harness.state.foundUser = null;
  await assert.rejects(
    () => invoke(harness, "GET", "/api/users/search?handle=ghost", { headers: authHeaders() }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 404 &&
      error.code === "USER_NOT_FOUND" &&
      error.message === "未找到可添加的用户",
  );
  assert.deepEqual(harness.state.searchCalls.at(-1), { userId: OWNER.id, handle: "ghost" });

  // Missing handle falls back to empty string.
  await assert.rejects(
    () => invoke(harness, "GET", "/api/users/search", { headers: authHeaders() }),
    (error: unknown) => error instanceof HttpError && error.status === 404,
  );
  assert.deepEqual(harness.state.searchCalls.at(-1), { userId: OWNER.id, handle: "" });
});

test("gateway social routes: create and list friend invites", async () => {
  const harness = createHarness();
  await invoke(harness, "POST", "/api/friend-invites", {
    headers: authHeaders(),
    body: { expiresInMs: 9000, maxUses: 3, extra: "ignored" },
  });
  assert.deepEqual(harness.state.friendInviteLimiterCalls, [OWNER.id]);
  assert.deepEqual(harness.state.createInviteCalls, [
    { userId: OWNER.id, input: { expiresInMs: 9000, maxUses: 3 } },
  ]);
  assert.equal(lastResponse(harness)?.status, 201);
  assert.deepEqual(lastResponse(harness)?.body, { invite: INVITE_VIEW });

  // Non-number fields are omitted, not coerced.
  await invoke(harness, "POST", "/api/friend-invites", {
    headers: authHeaders(),
    body: { expiresInMs: "9000", maxUses: "3" },
  });
  assert.deepEqual(harness.state.createInviteCalls.at(-1), { userId: OWNER.id, input: {} });
  assert.equal(lastResponse(harness)?.status, 201);

  const handled = await invoke(harness, "GET", "/api/friend-invites", { headers: authHeaders() });
  assert.equal(handled, true);
  assert.deepEqual(harness.state.listInvitesCalls, [OWNER.id]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { invites: [INVITE_SUMMARY] });
});

test("gateway social routes: accept and revoke friend invites with token decoding and event", async () => {
  const harness = createHarness();
  await invoke(harness, "POST", "/api/friend-invites/tok%2Fabc/accept", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.acceptInviteCalls, [{ userId: OWNER.id, token: "tok/abc" }]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { friend: contactView(PEER) });
  // Published to the inviter (friend.user.id === PEER) with owner's contact view if available.
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.accepted", friend: contactView(OWNER) },
    },
  ]);

  // Fallback to returned contact when listFriends cannot find the accepter.
  harness.state.events = [];
  harness.state.peerFriendList = [];
  await invoke(harness, "POST", "/api/friend-invites/tok%2Fabc/accept", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.accepted", friend: contactView(PEER) },
    },
  ]);

  harness.state.events = [];
  await invoke(harness, "DELETE", "/api/friend-invites/finv%2F1", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.revokeInviteCalls, [{ userId: OWNER.id, inviteId: "finv/1" }]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { invite: INVITE_SUMMARY });
  assert.deepEqual(harness.state.events, []);

  // Store errors propagate unchanged.
  harness.state.errors.acceptFriendInvite = new HttpError(409, "INVITE_USED", "邀请链接已用完");
  await assert.rejects(
    () => invoke(harness, "POST", "/api/friend-invites/tok/accept", { headers: authHeaders() }),
    (error: unknown) => error instanceof HttpError && error.code === "INVITE_USED",
  );
});

test("gateway social routes: friends list returns friends and groups", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/friends", { headers: authHeaders() });
  assert.equal(handled, true);
  assert.deepEqual(harness.state.listFriendsCalls, [OWNER.id]);
  assert.deepEqual(harness.state.listGroupsCalls, [OWNER.id]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, {
    friends: harness.state.friendList,
    groups: harness.state.groups,
  });
});

test("gateway social routes: friend requests list and create pending request", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/friends/requests", { headers: authHeaders() });
  assert.deepEqual(harness.state.listRequestsCalls, [OWNER.id]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, harness.state.requestsResult);

  harness.state.events = [];
  await invoke(harness, "POST", "/api/friends/requests", {
    headers: authHeaders(),
    body: { userId: "u-peer", handle: 123, message: "hi", ignored: true },
  });
  assert.deepEqual(harness.state.friendRequestLimiterCalls, [OWNER.id]);
  assert.deepEqual(harness.state.sendRequestCalls, [
    { userId: OWNER.id, input: { userId: "u-peer", message: "hi" } },
  ]);
  assert.equal(lastResponse(harness)?.status, 201);
  assert.deepEqual(lastResponse(harness)?.body, harness.state.sendResult);
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.request", request: harness.state.sendResult.request },
    },
  ]);
});

test("gateway social routes: friend request auto-accepted publishes to both users", async () => {
  const harness = createHarness();
  const autoAccepted = contactView(PEER);
  harness.state.sendResult = {
    request: requestView("req-1", PEER, OWNER, "accepted"),
    autoAccepted,
  };
  await invoke(harness, "POST", "/api/friends/requests", {
    headers: authHeaders(),
    body: { handle: "peer" },
  });
  // listFriends calls: targetId (PEER) then OWNER
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.accepted", friend: contactView(OWNER) },
    },
    {
      userId: OWNER.id,
      event: { type: "friend.accepted", friend: contactView(PEER) },
    },
  ]);
  assert.equal(lastResponse(harness)?.status, 201);

  // When the sender's contact view is missing, only the target receives an event.
  harness.state.events = [];
  harness.state.friendList = [];
  await invoke(harness, "POST", "/api/friends/requests", {
    headers: authHeaders(),
    body: { handle: "peer" },
  });
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.accepted", friend: contactView(OWNER) },
    },
  ]);
});

test("gateway social routes: friend request accept, reject and cancel", async () => {
  const harness = createHarness();
  await invoke(harness, "POST", "/api/friends/requests/req%2F1/accept", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.acceptRequestCalls, [
    { userId: OWNER.id, requestId: "req/1" },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { friend: contactView(PEER) });
  // Event published to friend.user.id (PEER) using peer's contact view of OWNER.
  assert.deepEqual(harness.state.events, [
    {
      userId: PEER.id,
      event: { type: "friend.accepted", friend: contactView(OWNER) },
    },
  ]);

  harness.state.events = [];
  await invoke(harness, "POST", "/api/friends/requests/req-2/reject", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.rejectRequestCalls, [
    { userId: OWNER.id, requestId: "req-2" },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { request: harness.state.rejectResult });
  assert.deepEqual(harness.state.events, []);

  await invoke(harness, "POST", "/api/friends/requests/req-3/cancel", {
    headers: authHeaders(),
  });
  assert.deepEqual(harness.state.cancelRequestCalls, [
    { userId: OWNER.id, requestId: "req-3" },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { request: harness.state.cancelResult });
  assert.equal(harness.state.rejectRequestCalls.length, 1);
  assert.equal(harness.state.acceptRequestCalls.length, 1);
});

test("gateway social routes: request action regex rejects unknown action path", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "POST", "/api/friends/requests/req-1/unknown", {
    headers: authHeaders(),
    body: {},
  });
  assert.equal(handled, false);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway social routes: blocks list, add with validation, and remove", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/friends/blocks", { headers: authHeaders() });
  assert.deepEqual(harness.state.listBlocksCalls, [OWNER.id]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { blocks: [PEER] });

  await invoke(harness, "POST", "/api/friends/blocks", {
    headers: authHeaders(),
    body: { userId: PEER.id },
  });
  assert.deepEqual(harness.state.blockCalls, [{ userId: OWNER.id, targetId: PEER.id }]);
  assert.deepEqual(harness.state.events, [
    { userId: PEER.id, event: { type: "friend.blocked", userId: OWNER.id } },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });

  harness.state.events = [];
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/friends/blocks", {
        headers: authHeaders(),
        body: { userId: 42 },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "userId 必须是字符串",
  );
  assert.equal(harness.state.blockCalls.length, 1);

  await invoke(harness, "DELETE", "/api/friends/blocks/u%2Fpeer", { headers: authHeaders() });
  assert.deepEqual(harness.state.unblockCalls, [{ userId: OWNER.id, targetId: "u/peer" }]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });
  assert.deepEqual(harness.state.events, []);

  harness.state.errors.blockUser = new HttpError(422, "SELF_BLOCK", "不能拉黑自己");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/friends/blocks", {
        headers: authHeaders(),
        body: { userId: OWNER.id },
      }),
    (error: unknown) => error instanceof HttpError && error.code === "SELF_BLOCK",
  );
});

test("gateway social routes: friend PATCH validates/coerces contact fields and DELETE emits event", async () => {
  const harness = createHarness();
  await invoke(harness, "PATCH", "/api/friends/u%2Fpeer", {
    headers: authHeaders(),
    body: { remark: 123, groupId: null, pinned: "yes", order: "7", ignored: true },
  });
  assert.deepEqual(harness.state.updateContactCalls, [
    {
      userId: OWNER.id,
      friendId: "u/peer",
      input: { remark: "123", groupId: null, order: 7 },
    },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { friend: harness.state.updatedFriend });

  await invoke(harness, "PATCH", "/api/friends/u-peer", {
    headers: authHeaders(),
    body: { remark: null, groupId: "g-1", pinned: true, order: null },
  });
  assert.deepEqual(harness.state.updateContactCalls.at(-1)?.input, {
    remark: null,
    groupId: "g-1",
    pinned: true,
    order: null,
  });

  await invoke(harness, "DELETE", "/api/friends/u%2Fpeer", { headers: authHeaders() });
  assert.deepEqual(harness.state.removeFriendCalls, [
    { userId: OWNER.id, friendId: "u/peer" },
  ]);
  assert.deepEqual(harness.state.events, [
    { userId: "u/peer", event: { type: "friend.removed", userId: OWNER.id } },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });

  harness.state.errors.updateContact = new HttpError(404, "NOT_FRIENDS", "对方不是你的好友");
  await assert.rejects(
    () => invoke(harness, "PATCH", "/api/friends/u-peer", { headers: authHeaders(), body: {} }),
    (error: unknown) => error instanceof HttpError && error.code === "NOT_FRIENDS",
  );
});

test("gateway social routes: friend groups list, create, rename and delete", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/friend-groups", { headers: authHeaders() });
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { groups: harness.state.groups });

  await invoke(harness, "POST", "/api/friend-groups", {
    headers: authHeaders(),
    body: { name: "New" },
  });
  assert.deepEqual(harness.state.createGroupCalls, [{ userId: OWNER.id, name: "New" }]);
  assert.equal(lastResponse(harness)?.status, 201);
  assert.deepEqual(lastResponse(harness)?.body, { group: harness.state.createdGroup });

  await assert.rejects(
    () => invoke(harness, "POST", "/api/friend-groups", { headers: authHeaders(), body: {} }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "name 必须是字符串",
  );
  assert.equal(harness.state.createGroupCalls.length, 1);

  await invoke(harness, "PATCH", "/api/friend-groups/g%2F1", {
    headers: authHeaders(),
    body: { name: "Renamed" },
  });
  assert.deepEqual(harness.state.renameGroupCalls, [
    { userId: OWNER.id, groupId: "g/1", name: "Renamed" },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { group: harness.state.renamedGroup });

  await invoke(harness, "DELETE", "/api/friend-groups/g%2F1", { headers: authHeaders() });
  assert.deepEqual(harness.state.deleteGroupCalls, [{ userId: OWNER.id, groupId: "g/1" }]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });
});

test("gateway social routes: friend groups reorder validates input and precedes group id route", async () => {
  const harness = createHarness();
  await invoke(harness, "POST", "/api/friend-groups/reorder", {
    headers: authHeaders(),
    body: { groupIds: ["g-2", "g-1"] },
  });
  assert.deepEqual(harness.state.reorderGroupsCalls, [
    { userId: OWNER.id, groupIds: ["g-2", "g-1"] },
  ]);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { groups: harness.state.reorderedGroups });
  assert.equal(harness.state.renameGroupCalls.length, 0);
  assert.equal(harness.state.deleteGroupCalls.length, 0);

  for (const groupIds of ["not-array", [1, 2], null]) {
    await assert.rejects(
      () =>
        invoke(harness, "POST", "/api/friend-groups/reorder", {
          headers: authHeaders(),
          body: { groupIds },
        }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 422 &&
        error.code === "INVALID_GROUP_ORDER" &&
        error.message === "groupIds 必须是字符串数组",
    );
  }
  assert.equal(harness.state.reorderGroupsCalls.length, 1);

  // Invalid order that reaches the store also propagates.
  harness.state.errors.reorderGroups = new HttpError(422, "INVALID_GROUP_ORDER", "分组顺序不完整");
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/friend-groups/reorder", {
        headers: authHeaders(),
        body: { groupIds: [] },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.code === "INVALID_GROUP_ORDER" &&
      error.message === "分组顺序不完整",
  );
});

test("gateway social routes: trailing slashes normalize and group id route requires auth", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/friend-groups/", {
    headers: authHeaders(),
  });
  assert.equal(handled, true);
  assert.equal(lastResponse(harness)?.status, 200);
  assert.deepEqual(lastResponse(harness)?.body, { groups: harness.state.groups });

  // /api/friend-groups/:id always authenticates before method dispatch, then falls through.
  await assert.rejects(
    () => invoke(harness, "GET", "/api/friend-groups/g-1"),
    (error: unknown) =>
      error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
  );
  const unsupported = await invoke(harness, "GET", "/api/friend-groups/g-1", {
    headers: authHeaders(),
  });
  assert.equal(unsupported, false);
});

test("gateway social routes: create() handler supports explicit pathname and shared exports", async () => {
  const harness = createHarness();
  const handler = createGatewaySocialRoutes(harness.ctx);
  const url = new URL("http://localhost/ignored?handle=peer");
  const result = await handler(
    fakeReq(authHeaders()),
    fakeRes,
    url,
    "/api/users/search/",
    "GET",
  );
  assert.equal(result, true);
  assert.deepEqual(lastResponse(harness)?.body, { user: PEER });
  assert.equal(harness.state.csrfCalls, 0);
});
