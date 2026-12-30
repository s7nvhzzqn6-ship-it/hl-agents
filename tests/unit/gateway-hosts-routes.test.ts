import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  GatewayHostView,
  HostBotSummary,
  HostInviteSummary,
  HostInviteView,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import {
  handleGatewayHostsRequest,
  type GatewayHostSelfView,
  type GatewayHostsRouteContext,
} from "../../packages/gateway/src/modules/hosts/routes.ts";

const OWNER: User = { id: "u-owner", name: "owner", role: "member" };
const MEMBER: User = { id: "u-member", name: "member", role: "member" };
const ADMIN: User = { id: "u-admin", name: "admin", role: "admin" };

const BOTS: HostBotSummary[] = [{ id: "bot-1", name: "Main Bot", primary: true }];

function hostView(overrides: Partial<GatewayHostView> = {}): GatewayHostView {
  return {
    id: "h-1",
    ownerUserId: OWNER.id,
    name: "Owner PC",
    platform: "win32",
    status: "online",
    desktopControlUserId: OWNER.id,
    createdAt: 100,
    role: "owner",
    isHome: true,
    members: [{ userId: OWNER.id, name: OWNER.name, role: "owner" }],
    bots: BOTS,
    ...overrides,
  };
}

const INVITE_VIEW: HostInviteView = {
  id: "inv-1",
  token: "tok-abc",
  hostId: "h-1",
  role: "member",
  expiresAt: 5000,
  createdAt: 100,
};

const INVITE_SUMMARY: HostInviteSummary = {
  id: "inv-1",
  hostId: "h-1",
  role: "member",
  createdBy: OWNER.id,
  createdAt: 100,
  expiresAt: 5000,
  status: "pending",
};

interface CapturedResponse {
  status: number;
  body: unknown;
}

interface HarnessState {
  body: Record<string, unknown>;
  readJsonError: Error | null;
  responses: CapturedResponse[];
  redirects: Array<{ status: number; headers: Record<string, string | string[] | number | undefined>; ended: boolean }>;
  csrfCalls: number;
  rejectOrigin: boolean;
  cookies: Record<string, User>;
  adminCookies: Record<string, User>;
  auditCalls: Array<Record<string, unknown>>;
  registerLimiterCalls: string[];
  notifyLimiterCalls: string[];
  teardownCalls: Array<{ hostId: string; reason: string }>;
  presenceCalls: string[];
  pushCalls: Array<{ userIds: string[]; payload: Record<string, unknown> }>;
  onlineIds: Set<string>;
  hostSecrets: Record<string, string>;
  errors: Partial<Record<string, HttpError>>;
  // host store fixtures
  hostViews: GatewayHostView[];
  ownedCount: number;
  homeHostId: string | undefined;
  hostViewResult: GatewayHostView;
  updatedHost: GatewayHostView;
  removedId: string;
  homeHostResult: GatewayHostView;
  registerResult: { host: GatewayHostView; hostSecret: string };
  rotateResult: { host: GatewayHostView; hostSecret: string };
  inviteResult: HostInviteView;
  inviteSummaries: HostInviteSummary[];
  revokeResult: HostInviteSummary;
  acceptedHost: GatewayHostView;
  memberUpdatedHost: GatewayHostView;
  desktopHost: GatewayHostView;
  hostSelfResult: GatewayHostSelfView | null;
  memberIds: string[];
  botHosts: Array<{
    id: string;
    name: string;
    platform: string;
    status: "online" | "offline";
    isHome: boolean;
    endpoint?: string;
    bots: HostBotSummary[];
  }>;
  adminHosts: Array<{
    id: string;
    ownerUserId: string;
    name: string;
    platform: string;
    status: "online" | "offline";
    desktopControlUserId: string;
    createdAt: number;
    bots: HostBotSummary[];
    members: Array<{ userId: string; name: string; role: "owner" | "admin" | "member" | "viewer" }>;
  }>;
  // call captures
  registerCalls: Array<{ userId: string; input: Record<string, unknown> }>;
  updateHostCalls: Array<{ userId: string; hostId: string; input: Record<string, unknown> }>;
  removeHostCalls: Array<{ userId: string; hostId: string }>;
  setHomeCalls: Array<{ userId: string; hostId: string }>;
  inviteCalls: Array<{ userId: string; hostId: string; input: Record<string, unknown> }>;
  listInvitesCalls: Array<{ userId: string; hostId: string }>;
  revokeInviteCalls: Array<{ userId: string; inviteId: string }>;
  acceptInviteCalls: Array<{ userId: string; token: string }>;
  updateMemberCalls: Array<{ userId: string; hostId: string; targetId: string; role: unknown }>;
  removeMemberCalls: Array<{ userId: string; hostId: string; targetId: string }>;
  desktopCalls: Array<{ userId: string; hostId: string; targetId: string }>;
  rotateCalls: Array<{ userId: string; hostId: string }>;
  heartbeatCalls: Array<{ hostId: string; secret: string; bots: unknown; endpoint: unknown }>;
  verifyHostCalls: Array<{ hostId: string; secret: string }>;
  memberIdsCalls: string[];
  botsForUserCalls: string[];
  getHostViewCalls: Array<{ userId: string; hostId: string }>;
  adminListCalls: number;
  liveHostCalls: Array<{ id: string; status: "online" | "offline" }>;
}

interface Harness {
  ctx: GatewayHostsRouteContext;
  state: HarnessState;
}

function createHarness(options: { withCustomLiveHost?: boolean } = {}): Harness {
  const state: HarnessState = {
    body: {},
    readJsonError: null,
    responses: [],
    redirects: [],
    csrfCalls: 0,
    rejectOrigin: false,
    cookies: { "cookie-owner": OWNER, "cookie-member": MEMBER },
    adminCookies: { "cookie-admin": ADMIN },
    auditCalls: [],
    registerLimiterCalls: [],
    notifyLimiterCalls: [],
    teardownCalls: [],
    presenceCalls: [],
    pushCalls: [],
    onlineIds: new Set(["h-1"]),
    hostSecrets: { "h-1": "secret-1" },
    errors: {},
    hostViews: [hostView()],
    ownedCount: 1,
    homeHostId: "h-1",
    hostViewResult: hostView(),
    updatedHost: hostView({ name: "Renamed PC" }),
    removedId: "h-1",
    homeHostResult: hostView({ isHome: true }),
    registerResult: { host: hostView({ id: "h-new" }), hostSecret: "brand-new-secret" },
    rotateResult: { host: hostView({ status: "offline" }), hostSecret: "rotated-secret" },
    inviteResult: INVITE_VIEW,
    inviteSummaries: [INVITE_SUMMARY],
    revokeResult: { ...INVITE_SUMMARY, status: "revoked", revokedAt: 1500 },
    acceptedHost: hostView({ role: "member" }),
    memberUpdatedHost: hostView(),
    desktopHost: hostView({ desktopControlUserId: MEMBER.id }),
    hostSelfResult: {
      ...hostView(),
      memberUserIds: [OWNER.id, MEMBER.id],
    },
    memberIds: [OWNER.id, MEMBER.id],
    botHosts: [
      {
        id: "h-1",
        name: "Owner PC",
        platform: "win32",
        status: "offline",
        isHome: true,
        bots: BOTS,
      },
    ],
    adminHosts: [
      {
        id: "h-1",
        ownerUserId: OWNER.id,
        name: "Owner PC",
        platform: "win32",
        status: "offline",
        desktopControlUserId: OWNER.id,
        createdAt: 100,
        bots: BOTS,
        members: [{ userId: OWNER.id, name: OWNER.name, role: "owner" }],
      },
    ],
    registerCalls: [],
    updateHostCalls: [],
    removeHostCalls: [],
    setHomeCalls: [],
    inviteCalls: [],
    listInvitesCalls: [],
    revokeInviteCalls: [],
    acceptInviteCalls: [],
    updateMemberCalls: [],
    removeMemberCalls: [],
    desktopCalls: [],
    rotateCalls: [],
    heartbeatCalls: [],
    verifyHostCalls: [],
    memberIdsCalls: [],
    botsForUserCalls: [],
    getHostViewCalls: [],
    adminListCalls: 0,
    liveHostCalls: [],
  };

  const fail = (method: string): void => {
    const error = state.errors[method];
    if (error) throw error;
  };

  const ctx: GatewayHostsRouteContext = {
    accounts: {
      requireUser(cookieHeader) {
        const user = cookieHeader ? state.cookies[cookieHeader] : undefined;
        if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        return user;
      },
      requireAdmin(cookieHeader) {
        const user = cookieHeader ? state.adminCookies[cookieHeader] : undefined;
        if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        return user;
      },
    },
    hosts: {
      listHosts(userId) {
        void userId;
        return state.hostViews;
      },
      ownedHostCount(userId) {
        void userId;
        return state.ownedCount;
      },
      async registerHost(userId, input) {
        state.registerCalls.push({ userId, input: input as Record<string, unknown> });
        fail("registerHost");
        return state.registerResult;
      },
      adminList() {
        state.adminListCalls += 1;
        return state.adminHosts;
      },
      getHostView(userId, hostId) {
        state.getHostViewCalls.push({ userId, hostId });
        fail("getHostView");
        return state.hostViewResult;
      },
      async updateHost(userId, hostId, input) {
        state.updateHostCalls.push({ userId, hostId, input: input as Record<string, unknown> });
        fail("updateHost");
        return state.updatedHost;
      },
      async removeHost(userId, hostId) {
        state.removeHostCalls.push({ userId, hostId });
        fail("removeHost");
        return state.removedId;
      },
      homeHostId(userId) {
        void userId;
        return state.homeHostId;
      },
      async setHomeHost(userId, hostId) {
        state.setHomeCalls.push({ userId, hostId });
        fail("setHomeHost");
        return state.homeHostResult;
      },
      async rotateHostSecret(userId, hostId) {
        state.rotateCalls.push({ userId, hostId });
        fail("rotateHostSecret");
        return state.rotateResult;
      },
      async invite(userId, hostId, input) {
        state.inviteCalls.push({ userId, hostId, input: input as Record<string, unknown> });
        fail("invite");
        return state.inviteResult;
      },
      async listInvites(userId, hostId) {
        state.listInvitesCalls.push({ userId, hostId });
        fail("listInvites");
        return state.inviteSummaries;
      },
      async revokeInvite(userId, inviteId) {
        state.revokeInviteCalls.push({ userId, inviteId });
        fail("revokeInvite");
        return state.revokeResult;
      },
      async acceptInvite(userId, token) {
        state.acceptInviteCalls.push({ userId, token });
        fail("acceptInvite");
        return state.acceptedHost;
      },
      async updateMemberRole(userId, hostId, targetId, role) {
        state.updateMemberCalls.push({ userId, hostId, targetId, role });
        fail("updateMemberRole");
        return state.memberUpdatedHost;
      },
      async removeMember(userId, hostId, targetId) {
        state.removeMemberCalls.push({ userId, hostId, targetId });
        fail("removeMember");
      },
      async setDesktopControlUser(userId, hostId, targetId) {
        state.desktopCalls.push({ userId, hostId, targetId });
        fail("setDesktopControlUser");
        return state.desktopHost;
      },
      verifyHostSecret(hostId, hostSecret) {
        state.verifyHostCalls.push({ hostId, secret: hostSecret });
        fail("verifyHostSecret");
        const expected = state.hostSecrets[hostId];
        if (!expected || expected !== hostSecret) {
          throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
        }
        return { id: hostId, ownerUserId: OWNER.id };
      },
      hostSelf(hostId) {
        void hostId;
        return state.hostSelfResult;
      },
      async heartbeat(hostId, hostSecret, bots, endpoint) {
        state.heartbeatCalls.push({ hostId, secret: hostSecret, bots, endpoint });
        fail("heartbeat");
      },
      memberUserIds(hostId) {
        state.memberIdsCalls.push(hostId);
        return state.memberIds;
      },
      botsForUser(userId) {
        state.botsForUserCalls.push(userId);
        return state.botHosts;
      },
    },
    presence: {
      evaluate(userId) {
        state.presenceCalls.push(userId);
      },
    },
    push: {
      async notifyUsers(userIds, payload) {
        state.pushCalls.push({
          userIds: [...userIds],
          payload: payload as unknown as Record<string, unknown>,
        });
        return { sent: userIds.length, failed: 0 };
      },
    },
    verifyHostRequest(req) {
      const hostId = req.headers["x-host-id"];
      const secret = req.headers["x-host-secret"];
      if (typeof hostId !== "string") throw new HttpError(422, "INVALID_INPUT", "x-host-id 必须是字符串");
      if (typeof secret !== "string") throw new HttpError(422, "INVALID_INPUT", "x-host-secret 必须是字符串");
      return ctx.hosts.verifyHostSecret(hostId, secret);
    },
    hostOnline(hostId) {
      return state.onlineIds.has(hostId);
    },
    ...(options.withCustomLiveHost
      ? {
          liveHost<T extends { id: string; status: "online" | "offline" }>(host: T): T {
            state.liveHostCalls.push({ id: host.id, status: host.status });
            return { ...host, status: "online" as const };
          },
        }
      : {}),
    teardownHost(hostId, reason) {
      state.teardownCalls.push({ hostId, reason });
    },
    hostRegisterLimiter: {
      consume(userId) {
        state.registerLimiterCalls.push(userId);
        const error = state.errors.hostRegisterLimiter;
        if (error) throw error;
      },
    },
    hostNotifyLimiter: {
      consume(hostId) {
        state.notifyLimiterCalls.push(hostId);
        const error = state.errors.hostNotifyLimiter;
        if (error) throw error;
      },
    },
    maxHostsPerUser: 2,
    entryPublicBase: "https://entry.example.com",
    entryHostCookie(req, hostId) {
      void req;
      return `hl_entry_host=${encodeURIComponent(hostId)}; HttpOnly; SameSite=Lax; Path=/`;
    },
    recordAudit(_req, input) {
      state.auditCalls.push(input as unknown as Record<string, unknown>);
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
      if (state.readJsonError) throw state.readJsonError;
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

function createFakeRes(state: HarnessState): ServerResponse {
  return {
    writeHead(status: number, headers: Record<string, string | string[] | number | undefined>) {
      state.redirects.push({ status, headers, ended: false });
      return this;
    },
    end() {
      const last = state.redirects.at(-1);
      if (last) last.ended = true;
    },
  } as unknown as ServerResponse;
}

async function invoke(
  harness: Harness,
  method: string,
  pathWithQuery: string,
  options: { headers?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<boolean> {
  const { ctx, state } = harness;
  state.body = options.body ?? {};
  const url = new URL(pathWithQuery, "http://localhost");
  const res = createFakeRes(state);
  return handleGatewayHostsRequest(ctx, fakeReq(options.headers ?? {}), res, url, method);
}

function authHeaders(cookie = "cookie-owner", extra: Record<string, string> = {}): Record<string, string> {
  return { cookie, ...extra };
}

function lastResponse(harness: Harness): CapturedResponse | undefined {
  return harness.state.responses.at(-1);
}

test("gateway hosts routes: unknown and excluded paths return false without CSRF or auth", async () => {
  const harness = createHarness();
  for (const [method, path] of [
    ["POST", "/api/not-hosts"],
    ["GET", "/api/hosts/h-1/unknown"],
    ["GET", "/api/host/events"],
    ["GET", "/api/host/tunnel"],
    ["POST", "/api/host/p2p/session"],
    ["GET", "/api/host/social/overview"],
    ["POST", "/api/host/dm/messages"],
    ["GET", "/api/admin/metrics"],
    ["POST", "/api/admin/backups"],
  ] as const) {
    const handled = await invoke(harness, method, path, { headers: authHeaders(), body: {} });
    assert.equal(handled, false, `${method} ${path} should not be handled`);
  }
  assert.equal(harness.state.csrfCalls, 0);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway hosts routes: user auth required and mutating routes enforce CSRF before handler", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => invoke(harness, "GET", "/api/hosts"),
    (error: unknown) =>
      error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
  );
  assert.equal(harness.state.csrfCalls, 0);

  harness.state.rejectOrigin = true;
  await assert.rejects(
    () => invoke(harness, "POST", "/api/hosts", { headers: authHeaders(), body: { name: "PC" } }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 1);
  assert.deepEqual(harness.state.registerLimiterCalls, []);
  assert.equal(harness.state.registerCalls.length, 0);
});

test("gateway hosts routes: GET /api/hosts maps live status and returns homeHostId", async () => {
  const harness = createHarness();
  harness.state.onlineIds.delete("h-1");
  const handled = await invoke(harness, "GET", "/api/hosts", { headers: authHeaders() });
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { hosts: [hostView({ status: "offline" })], homeHostId: "h-1" },
  });
  assert.equal(harness.state.csrfCalls, 0);
});

test("gateway hosts routes: POST /api/hosts enforces rate limit and max host quota before body parsing", async () => {
  const harness = createHarness();
  harness.state.errors.hostRegisterLimiter = new HttpError(
    429,
    "HOST_CREATE_RATE_LIMITED",
    "创建电脑次数过多，请稍后再试",
  );
  await assert.rejects(
    () => invoke(harness, "POST", "/api/hosts", { headers: authHeaders(), body: { name: "PC" } }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 429 && error.code === "HOST_CREATE_RATE_LIMITED",
  );
  assert.deepEqual(harness.state.registerLimiterCalls, [OWNER.id]);
  assert.equal(harness.state.registerCalls.length, 0);

  harness.state.errors.hostRegisterLimiter = undefined;
  harness.state.ownedCount = 2;
  await assert.rejects(
    () => invoke(harness, "POST", "/api/hosts", { headers: authHeaders(), body: { name: "PC" } }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 409 &&
      error.code === "HOST_LIMIT_REACHED" &&
      error.message === "每个账号最多可注册 2 台电脑",
  );
  assert.equal(harness.state.registerCalls.length, 0);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway hosts routes: POST /api/hosts registers host, returns one-time secret and audits", async () => {
  const harness = createHarness();
  harness.state.ownedCount = 0;
  const handled = await invoke(harness, "POST", "/api/hosts", {
    headers: authHeaders(),
    body: {
      id: "h-new",
      name: "New PC",
      platform: "darwin",
      version: "1.2.3",
      endpoint: "https://pc.example.com",
      makeHome: true,
      ignored: "x",
    },
  });
  assert.equal(handled, true);
  assert.deepEqual(harness.state.registerLimiterCalls, [OWNER.id]);
  assert.deepEqual(harness.state.registerCalls, [
    {
      userId: OWNER.id,
      input: {
        id: "h-new",
        name: "New PC",
        platform: "darwin",
        version: "1.2.3",
        endpoint: "https://pc.example.com",
        makeHome: true,
      },
    },
  ]);
  assert.equal(lastResponse(harness)?.status, 201);
  assert.deepEqual(lastResponse(harness)?.body, harness.state.registerResult);
  assert.deepEqual(harness.state.auditCalls, [
    {
      action: "host.register",
      actorUserId: OWNER.id,
      actorName: OWNER.name,
      targetType: "host",
      targetId: "h-new",
      detail: { name: "Owner PC", platform: "win32" },
    },
  ]);

  await invoke(harness, "POST", "/api/hosts", {
    headers: authHeaders(),
    body: { name: "Minimal", platform: 123, version: null, endpoint: false, makeHome: "yes" },
  });
  assert.deepEqual(harness.state.registerCalls.at(-1), {
    userId: OWNER.id,
    input: { name: "Minimal" },
  });

  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/hosts", {
        headers: authHeaders(),
        body: { name: 42 },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "name 必须是字符串",
  );
});

test("gateway hosts routes: GET/PATCH/DELETE /api/hosts/:id ownership, payload filtering and teardown", async () => {
  const harness = createHarness();
  harness.state.onlineIds.delete("h-1");

  await invoke(harness, "GET", "/api/hosts/h%2D1", { headers: authHeaders() });
  assert.deepEqual(harness.state.getHostViewCalls, [{ userId: OWNER.id, hostId: "h-1" }]);
  assert.deepEqual(lastResponse(harness)?.body, {
    host: hostView({ status: "offline" }),
  });

  await invoke(harness, "PATCH", "/api/hosts/h-1", {
    headers: authHeaders(),
    body: { name: "Renamed", endpoint: "e", version: "v2", status: "offline", role: "owner" },
  });
  assert.deepEqual(harness.state.updateHostCalls, [
    {
      userId: OWNER.id,
      hostId: "h-1",
      input: { name: "Renamed", endpoint: "e", version: "v2", status: "offline" },
    },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, {
    host: { ...harness.state.updatedHost, status: "offline" },
  });
  assert.deepEqual(harness.state.auditCalls.at(-1), {
    action: "host.update",
    actorUserId: OWNER.id,
    actorName: OWNER.name,
    targetType: "host",
    targetId: "h-1",
  });

  await invoke(harness, "DELETE", "/api/hosts/h-1", { headers: authHeaders() });
  assert.deepEqual(harness.state.removeHostCalls, [{ userId: OWNER.id, hostId: "h-1" }]);
  assert.deepEqual(harness.state.teardownCalls, [{ hostId: "h-1", reason: "host removed" }]);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });
  assert.equal((harness.state.auditCalls.at(-1) as { action: string }).action, "host.remove");
});

test("gateway hosts routes: home assignment updates presence, audit and response", async () => {
  const harness = createHarness();
  harness.state.rejectOrigin = true;
  await assert.rejects(
    () => invoke(harness, "POST", "/api/hosts/h-1/home", { headers: authHeaders("cookie-member") }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  harness.state.rejectOrigin = false;

  await invoke(harness, "POST", "/api/hosts/h-1/home", { headers: authHeaders("cookie-member") });
  assert.deepEqual(harness.state.setHomeCalls, [{ userId: MEMBER.id, hostId: "h-1" }]);
  assert.deepEqual(harness.state.presenceCalls, [MEMBER.id]);
  assert.deepEqual(harness.state.auditCalls, [
    {
      action: "host.set_home",
      actorUserId: MEMBER.id,
      actorName: MEMBER.name,
      targetType: "host",
      targetId: "h-1",
    },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, {
    host: harness.state.homeHostResult,
    homeHostId: "h-1",
  });
});

test("gateway hosts routes: invite create/list/revoke and accept with decoding", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/hosts/h-1/invites", { headers: authHeaders() });
  assert.deepEqual(harness.state.listInvitesCalls, [{ userId: OWNER.id, hostId: "h-1" }]);
  assert.deepEqual(lastResponse(harness)?.body, { invites: [INVITE_SUMMARY] });

  await invoke(harness, "POST", "/api/hosts/h-1/invites", {
    headers: authHeaders(),
    body: { role: "viewer", expiresInMs: 60000, ignored: true },
  });
  assert.deepEqual(harness.state.inviteCalls, [
    { userId: OWNER.id, hostId: "h-1", input: { role: "viewer", expiresInMs: 60000 } },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { invite: INVITE_VIEW });
  assert.equal(lastResponse(harness)?.status, 201);
  assert.deepEqual(harness.state.auditCalls[0], {
    action: "host.invite_create",
    actorUserId: OWNER.id,
    actorName: OWNER.name,
    targetType: "host_invite",
    targetId: "inv-1",
    detail: { hostId: "h-1", role: "member" },
  });

  await invoke(harness, "POST", "/api/host-invites/tok%2Fabc/accept", {
    headers: authHeaders("cookie-member"),
  });
  assert.deepEqual(harness.state.acceptInviteCalls, [{ userId: MEMBER.id, token: "tok/abc" }]);
  assert.deepEqual(lastResponse(harness)?.body, { host: harness.state.acceptedHost });
  assert.deepEqual(harness.state.auditCalls[1], {
    action: "host.invite_accept",
    actorUserId: MEMBER.id,
    actorName: MEMBER.name,
    targetType: "host",
    targetId: "h-1",
    detail: { role: "member" },
  });

  await invoke(harness, "DELETE", "/api/host-invites/inv%2F1", { headers: authHeaders() });
  assert.deepEqual(harness.state.revokeInviteCalls, [{ userId: OWNER.id, inviteId: "inv/1" }]);
  assert.deepEqual(lastResponse(harness)?.body, { invite: harness.state.revokeResult });
  assert.deepEqual(harness.state.auditCalls[2], {
    action: "host.invite_revoke",
    actorUserId: OWNER.id,
    actorName: OWNER.name,
    targetType: "host_invite",
    targetId: "inv/1",
    detail: { hostId: "h-1" },
  });
});

test("gateway hosts routes: member role update and remove", async () => {
  const harness = createHarness();
  await invoke(harness, "PATCH", "/api/hosts/h-1/members/u%2Dmember", {
    headers: authHeaders(),
    body: { role: "viewer" },
  });
  assert.deepEqual(harness.state.updateMemberCalls, [
    { userId: OWNER.id, hostId: "h-1", targetId: "u-member", role: "viewer" },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { host: harness.state.memberUpdatedHost });
  assert.deepEqual(harness.state.auditCalls[0], {
    action: "host.member_role",
    actorUserId: OWNER.id,
    actorName: OWNER.name,
    targetType: "host",
    targetId: "h-1",
    detail: { userId: "u-member", role: "viewer" },
  });

  await invoke(harness, "DELETE", "/api/hosts/h-1/members/u-member", { headers: authHeaders() });
  assert.deepEqual(harness.state.removeMemberCalls, [
    { userId: OWNER.id, hostId: "h-1", targetId: "u-member" },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true });
  assert.deepEqual(harness.state.auditCalls[1], {
    action: "host.member_remove",
    actorUserId: OWNER.id,
    actorName: OWNER.name,
    targetType: "host",
    targetId: "h-1",
    detail: { userId: "u-member" },
  });
});

test("gateway hosts routes: desktop-control validates userId and audits", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => invoke(harness, "POST", "/api/hosts/h-1/desktop-control", {
      headers: authHeaders(),
      body: { userId: 123 },
    }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "userId 必须是字符串",
  );
  assert.equal(harness.state.desktopCalls.length, 0);

  await invoke(harness, "POST", "/api/hosts/h-1/desktop-control", {
    headers: authHeaders(),
    body: { userId: MEMBER.id },
  });
  assert.deepEqual(harness.state.desktopCalls, [
    { userId: OWNER.id, hostId: "h-1", targetId: MEMBER.id },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { host: harness.state.desktopHost });
  assert.deepEqual(harness.state.auditCalls, [
    {
      action: "host.desktop_control",
      actorUserId: OWNER.id,
      actorName: OWNER.name,
      targetType: "host",
      targetId: "h-1",
      detail: { userId: MEMBER.id },
    },
  ]);
});

test("gateway hosts routes: rotate-secret tears down host, audits and returns new secret", async () => {
  const harness = createHarness();
  await invoke(harness, "POST", "/api/hosts/h-1/rotate-secret", { headers: authHeaders() });
  assert.deepEqual(harness.state.rotateCalls, [{ userId: OWNER.id, hostId: "h-1" }]);
  assert.deepEqual(harness.state.teardownCalls, [
    { hostId: "h-1", reason: "host secret rotated" },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, {
    host: { ...harness.state.rotateResult.host, status: "online" },
    hostSecret: "rotated-secret",
  });
  assert.deepEqual(harness.state.auditCalls, [
    {
      action: "host.rotate_secret",
      actorUserId: OWNER.id,
      actorName: OWNER.name,
      targetType: "host",
      targetId: "h-1",
    },
  ]);
});

test("gateway hosts routes: GET /api/me/bots returns owner hosts with live status", async () => {
  const harness = createHarness();
  harness.state.onlineIds.delete("h-1");
  await invoke(harness, "GET", "/api/me/bots", { headers: authHeaders() });
  assert.deepEqual(harness.state.botsForUserCalls, [OWNER.id]);
  assert.deepEqual(lastResponse(harness)?.body, {
    hosts: [harness.state.botHosts[0]],
  });
  assert.equal((lastResponse(harness)?.body as { hosts: Array<{ status: string }> }).hosts[0]?.status, "offline");
});

test("gateway hosts routes: heartbeat uses host headers, ignores bad JSON and returns live host self", async () => {
  const harness = createHarness();
  harness.state.readJsonError = new SyntaxError("bad json");
  await invoke(harness, "POST", "/api/host/heartbeat", {
    headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
  });
  assert.deepEqual(harness.state.heartbeatCalls, [
    { hostId: "h-1", secret: "secret-1", bots: undefined, endpoint: undefined },
  ]);
  assert.deepEqual(lastResponse(harness)?.body, { ok: true, host: harness.state.hostSelfResult });

  harness.state.readJsonError = null;
  const bots = [{ id: "bot-1", name: "Main" }];
  await invoke(harness, "POST", "/api/host/heartbeat", {
    headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
    body: { bots, endpoint: "https://pc.example.com" },
  });
  assert.deepEqual(harness.state.heartbeatCalls.at(-1), {
    hostId: "h-1",
    secret: "secret-1",
    bots,
    endpoint: "https://pc.example.com",
  });

  await assert.rejects(
    () => invoke(harness, "POST", "/api/host/heartbeat", { headers: {} }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === "INVALID_INPUT" &&
      error.message === "x-host-id 必须是字符串",
  );
});

test("gateway hosts routes: host self requires valid secret and 404s missing host", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/host/self", {
    headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
  });
  assert.deepEqual(harness.state.verifyHostCalls, [{ hostId: "h-1", secret: "secret-1" }]);
  assert.deepEqual(lastResponse(harness)?.body, { host: harness.state.hostSelfResult });

  await assert.rejects(
    () =>
      invoke(harness, "GET", "/api/host/self", {
        headers: { "x-host-id": "h-1", "x-host-secret": "wrong" },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 401 && error.code === "INVALID_HOST_SECRET",
  );

  harness.state.hostSelfResult = null;
  await assert.rejects(
    () =>
      invoke(harness, "GET", "/api/host/self", {
        headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 404 && error.code === "HOST_NOT_FOUND",
  );
});

test("gateway hosts routes: host notify authenticates via host headers, rate limits, filters members and pushes", async () => {
  const harness = createHarness();
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/notify", {
        headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
        body: { title: "Hi", body: "There", userIds: ["u-owner", "u-stranger"] },
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 403 &&
      error.code === "FORBIDDEN" &&
      error.message === "只能通知该电脑的成员",
  );
  assert.deepEqual(harness.state.notifyLimiterCalls, ["h-1"]);
  assert.deepEqual(harness.state.memberIdsCalls, ["h-1"]);
  assert.equal(harness.state.pushCalls.length, 0);

  await invoke(harness, "POST", "/api/host/notify", {
    headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
    body: {
      title: "Hi",
      body: "There",
      userIds: ["u-owner", "u-owner", "", 42, "u-member"],
      url: "/inbox",
      tag: "t-1",
    },
  });
  assert.deepEqual(harness.state.pushCalls.at(-1), {
    userIds: ["u-owner", "u-member"],
    payload: { title: "Hi", body: "There", url: "/inbox", tag: "t-1" },
  });
  assert.deepEqual(lastResponse(harness)?.body, { ok: true, sent: 2, failed: 0 });

  await invoke(harness, "POST", "/api/host/notify", {
    headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
    body: { title: "Hi", body: "Owner only", ownerUserId: "u-owner", url: "https://evil" },
  });
  assert.deepEqual(harness.state.pushCalls.at(-1), {
    userIds: ["u-owner"],
    payload: { title: "Hi", body: "Owner only" },
  });

  harness.state.errors.hostNotifyLimiter = new HttpError(
    429,
    "HOST_NOTIFY_RATE_LIMITED",
    "通知发送过于频繁，请稍后再试",
  );
  await assert.rejects(
    () =>
      invoke(harness, "POST", "/api/host/notify", {
        headers: { "x-host-id": "h-1", "x-host-secret": "secret-1" },
        body: { title: "Hi", body: "Again" },
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 429 && error.code === "HOST_NOTIFY_RATE_LIMITED",
  );
});

test("gateway hosts routes: admin hosts list maps live status", async () => {
  const harness = createHarness();
  await assert.rejects(
    () => invoke(harness, "GET", "/api/admin/hosts", { headers: authHeaders() }),
    (error: unknown) => error instanceof HttpError && error.status === 401,
  );

  await invoke(harness, "GET", "/api/admin/hosts", { headers: authHeaders("cookie-admin") });
  assert.equal(harness.state.adminListCalls, 1);
  assert.deepEqual(lastResponse(harness)?.body, {
    hosts: [{ ...harness.state.adminHosts[0], status: "online" }],
  });
});

test("gateway hosts routes: admin enter requires global admin, online host, entry base, audits and redirects", async () => {
  const harness = createHarness();
  const invokeEnter = (cookie = "cookie-admin") =>
    invoke(harness, "GET", "/api/admin/hosts/h%2D1/enter", { headers: authHeaders(cookie) });

  harness.state.adminCookies["cookie-regular"] = OWNER;
  await assert.rejects(
    () => invokeEnter("cookie-regular"),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "ADMIN_ONLY",
  );

  harness.state.adminHosts = [];
  await assert.rejects(
    () => invokeEnter(),
    (error: unknown) =>
      error instanceof HttpError && error.status === 404 && error.code === "HOST_NOT_FOUND",
  );

  harness.state.adminHosts = [
    {
      id: "h-1",
      ownerUserId: OWNER.id,
      name: "Owner PC",
      platform: "win32",
      status: "online",
      desktopControlUserId: OWNER.id,
      createdAt: 100,
      bots: BOTS,
      members: [{ userId: OWNER.id, name: OWNER.name, role: "owner" }],
    },
  ];
  harness.state.onlineIds.delete("h-1");
  await assert.rejects(
    () => invokeEnter(),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 409 &&
      error.code === "HOST_OFFLINE" &&
      error.message === "电脑当前离线，无法进入",
  );

  harness.state.onlineIds.add("h-1");
  const handled = await invokeEnter();
  assert.equal(handled, true);
  assert.deepEqual(harness.state.auditCalls, [
    {
      action: "host.admin_enter",
      actorUserId: ADMIN.id,
      actorName: ADMIN.name,
      targetType: "host",
      targetId: "h-1",
      detail: { name: "Owner PC", ownerUserId: OWNER.id },
    },
  ]);
  assert.deepEqual(harness.state.redirects.at(-1), {
    status: 302,
    headers: {
      Location: "https://entry.example.com/",
      "Set-Cookie": "hl_entry_host=h-1; HttpOnly; SameSite=Lax; Path=/",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    ended: true,
  });

  const emptyBase = createHarness();
  emptyBase.ctx.entryPublicBase = () => "";
  await assert.rejects(
    () => invoke(emptyBase, "GET", "/api/admin/hosts/h-1/enter", { headers: authHeaders("cookie-admin") }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 503 && error.code === "ENTRY_NOT_CONFIGURED",
  );
});

test("gateway hosts routes: custom liveHost hook is used when supplied", async () => {
  const harness = createHarness({ withCustomLiveHost: true });
  harness.state.onlineIds.delete("h-1");
  await invoke(harness, "GET", "/api/hosts", { headers: authHeaders() });
  assert.deepEqual(harness.state.liveHostCalls, [{ id: "h-1", status: "online" }]);
  assert.equal((lastResponse(harness)?.body as { hosts: Array<{ status: string }> }).hosts[0]?.status, "online");
});
