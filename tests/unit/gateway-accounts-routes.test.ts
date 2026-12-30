import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FriendPrivacyView, User, UserRole } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { AuditInput } from "../../packages/gateway/src/audit.ts";
import {
  createGatewayAccountsRoutes,
  handleGatewayAccountsRequest,
  shouldSkipAccountsSessionRenew,
  type GatewayAccountsDeletionHostCleanup,
  type GatewayAccountsRouteContext,
  type GatewayAccountsRouteScope,
  type GatewayLoginResult,
} from "../../packages/gateway/src/modules/accounts/routes.ts";

const MEMBER: User = { id: "u-member", name: "member", role: "member" };
const ADMIN: User = { id: "u-admin", name: "admin", role: "admin" };
const OWNER: User = { id: "u-owner", name: "owner", role: "owner" };

interface CapturedResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string | string[]>;
}

interface TestResponse {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: unknown;
  headersSent: boolean;
  setHeader(name: string, value: string | string[]): void;
  writeHead(status: number, headers?: Record<string, string | string[]>): void;
  end(body?: unknown): void;
}

interface HarnessState {
  body: Record<string, unknown>;
  clientKey: string;
  responses: CapturedResponse[];
  csrfCalls: number;
  rejectOrigin: boolean;
  audits: Array<Omit<AuditInput, "ip">>;
  attemptLoginCalls: Array<{ username: string; password: string }>;
  loginResult: GatewayLoginResult;
  loginRateChecked: string[];
  loginRateFailed: string[];
  loginRateKeyCalls: number;
  loginRateCheckError?: HttpError;
  logoutCalls: Array<string | undefined>;
  logoutCookieCalls: number;
  bootstrapCalls: Array<{ token: string; username: string; password: string }>;
  accountLoginCalls: Array<{ username: string; password: string }>;
  changePasswordCalls: Array<{ userId: string; oldPassword: string; newPassword: string }>;
  changePasswordResult: boolean;
  revokeAllCalls: string[];
  revokeSessionCalls: string[];
  sessions: Array<{ id: string; userId: string; expiresAt: number }>;
  currentSessions: Record<string, string>;
  users: User[];
  createUserCalls: Array<{ username: string; password: string; role: UserRole }>;
  resetPasswordCalls: Array<{ userId: string; password: string }>;
  setRoleCalls: Array<{ userId: string; role: UserRole }>;
  deleteUserCalls: string[];
  revokeUserAccessCalls: string[];
  sessionRevokedCalls: string[];
  beforeDeleteCalls: string[];
  afterDeleteCalls: Array<{ targetId: string; cleanup: GatewayAccountsDeletionHostCleanup | void }>;
  order: string[];
  privacy: Record<string, FriendPrivacyView>;
  updatePrivacyCalls: Array<{ userId: string; patch: Partial<FriendPrivacyView> }>;
  presenceEvaluated: string[];
  pushStatusCalls: string[];
  pushSubscribeCalls: Array<{ userId: string; raw: unknown; userAgent?: string }>;
  pushSubscribeError?: Error;
  pushUnsubscribeCalls: Array<{ userId: string; endpoint: string }>;
  pushTestCalls: string[];
  renewedCookie: string | null;
  renewCalls: Array<string | undefined>;
  readJsonCalls: number;
}

interface Harness {
  ctx: GatewayAccountsRouteContext;
  state: HarnessState;
}

function createRes(): TestResponse {
  const res: TestResponse = {
    statusCode: 0,
    headers: {},
    body: undefined,
    headersSent: false,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value;
    },
    writeHead(status, headers) {
      res.statusCode = status;
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          res.headers[key.toLowerCase()] = value;
        }
      }
      res.headersSent = true;
    },
    end(body) {
      res.body = body;
      res.headersSent = true;
    },
  };
  return res;
}

function createHarness(): Harness {
  const state: HarnessState = {
    body: {},
    clientKey: "203.0.113.9",
    responses: [],
    csrfCalls: 0,
    rejectOrigin: false,
    audits: [],
    attemptLoginCalls: [],
    loginResult: { user: MEMBER, cookie: "hl_gw_session=member", expiresAt: 1_700_000_000_000 },
    loginRateChecked: [],
    loginRateFailed: [],
    loginRateKeyCalls: 0,
    logoutCalls: [],
    logoutCookieCalls: 0,
    bootstrapCalls: [],
    accountLoginCalls: [],
    changePasswordCalls: [],
    changePasswordResult: true,
    revokeAllCalls: [],
    revokeSessionCalls: [],
    sessions: [
      { id: "s-member", userId: MEMBER.id, expiresAt: 111 },
      { id: "s-other", userId: MEMBER.id, expiresAt: 222 },
      { id: "s-admin", userId: ADMIN.id, expiresAt: 333 },
    ],
    currentSessions: {
      "cookie-member": "s-member",
      "cookie-admin": "s-admin",
      "cookie-owner": "s-owner",
    },
    users: [MEMBER, ADMIN, OWNER],
    createUserCalls: [],
    resetPasswordCalls: [],
    setRoleCalls: [],
    deleteUserCalls: [],
    revokeUserAccessCalls: [],
    sessionRevokedCalls: [],
    beforeDeleteCalls: [],
    afterDeleteCalls: [],
    order: [],
    privacy: {
      [MEMBER.id]: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true },
    },
    updatePrivacyCalls: [],
    presenceEvaluated: [],
    pushStatusCalls: [],
    pushSubscribeCalls: [],
    pushUnsubscribeCalls: [],
    pushTestCalls: [],
    renewedCookie: null,
    renewCalls: [],
    readJsonCalls: 0,
  };

  const userForCookie = (cookie: string | undefined): User | undefined => {
    if (cookie === "cookie-member") return MEMBER;
    if (cookie === "cookie-admin") return ADMIN;
    if (cookie === "cookie-owner") return OWNER;
    return undefined;
  };

  const ctx: GatewayAccountsRouteContext = {
    accounts: {
      users: {
        list() {
          return [...state.users];
        },
        async changePassword(userId, oldPassword, newPassword) {
          state.changePasswordCalls.push({ userId, oldPassword, newPassword });
          return state.changePasswordResult;
        },
      },
      sessions: {
        listForUser(userId) {
          return state.sessions
            .filter((session) => session.userId === userId)
            .map((session) => ({ id: session.id, expiresAt: session.expiresAt }));
        },
        async revoke(sessionId) {
          state.revokeSessionCalls.push(sessionId);
          return true;
        },
        async revokeAllForUser(userId) {
          state.revokeAllCalls.push(userId);
          return 1;
        },
      },
      async bootstrapOwner(token, username, password) {
        state.bootstrapCalls.push({ token, username, password });
        return { id: "u-bootstrap", name: username, role: "owner" };
      },
      async login(username, password) {
        state.accountLoginCalls.push({ username, password });
        return state.loginResult;
      },
      async logout(cookieHeader) {
        state.logoutCalls.push(cookieHeader);
      },
      logoutCookie() {
        state.logoutCookieCalls += 1;
        return "hl_gw_session=; Max-Age=0";
      },
      async createUser(username, password, role) {
        state.createUserCalls.push({ username, password, role });
        const user: User = {
          id: `u-${state.users.length + 1}`,
          name: username,
          role,
        };
        state.users.push(user);
        return user;
      },
      requireUser(cookieHeader) {
        const user = userForCookie(cookieHeader);
        if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
        return user;
      },
      requireAdmin(cookieHeader) {
        const user = ctx.accounts.requireUser(cookieHeader);
        if (user.role !== "owner" && user.role !== "admin") {
          throw new HttpError(403, "FORBIDDEN", "需要管理员权限");
        }
        return user;
      },
      currentSessionId(cookieHeader) {
        return cookieHeader ? state.currentSessions[cookieHeader] ?? null : null;
      },
      async resetPassword(userId, password) {
        state.resetPasswordCalls.push({ userId, password });
      },
      async setRole(userId, role) {
        state.setRoleCalls.push({ userId, role });
        const found = state.users.find((user) => user.id === userId);
        state.users = state.users.map((user) => (user.id === userId ? { ...user, role } : user));
        return { id: userId, name: found?.name ?? "unknown", role };
      },
      async deleteUser(userId) {
        state.deleteUserCalls.push(userId);
        state.order.push("deleteUser");
        state.users = state.users.filter((user) => user.id !== userId);
      },
      user(id) {
        return state.users.find((user) => user.id === id);
      },
      async renewSession(cookieHeader) {
        state.renewCalls.push(cookieHeader);
        return state.renewedCookie;
      },
    },
    social: {
      privacyOf(userId) {
        return (
          state.privacy[userId] ?? {
            searchableByHandle: true,
            requestPolicy: "everyone",
            showOnline: true,
          }
        );
      },
      async updatePrivacy(userId, patch) {
        state.updatePrivacyCalls.push({ userId, patch });
        const next: FriendPrivacyView = {
          ...(state.privacy[userId] ?? {
            searchableByHandle: true,
            requestPolicy: "everyone",
            showOnline: true,
          }),
          ...patch,
        };
        state.privacy[userId] = next;
        return next;
      },
    },
    push: {
      status(userId) {
        state.pushStatusCalls.push(userId);
        return { publicKey: "vapid-public", subscriptionCount: 2 };
      },
      async subscribe(userId, raw, userAgent) {
        state.pushSubscribeCalls.push({
          userId,
          raw,
          ...(userAgent !== undefined ? { userAgent } : {}),
        });
        if (state.pushSubscribeError) throw state.pushSubscribeError;
        return { publicKey: "vapid-public", subscriptionCount: 3 };
      },
      async unsubscribe(userId, endpoint) {
        state.pushUnsubscribeCalls.push({ userId, endpoint });
        return { publicKey: "vapid-public", subscriptionCount: 1 };
      },
      async test(userId) {
        state.pushTestCalls.push(userId);
        return { sent: 1, failed: 0 };
      },
    },
    presence: {
      evaluate(userId) {
        state.presenceEvaluated.push(userId);
      },
    },
    loginRateLimit: {
      key(req) {
        void req;
        state.loginRateKeyCalls += 1;
        return state.clientKey;
      },
      check(key) {
        state.loginRateChecked.push(key);
        if (state.loginRateCheckError) throw state.loginRateCheckError;
      },
      fail(key) {
        state.loginRateFailed.push(key);
      },
    },
    async attemptLogin(req, username, password) {
      void req;
      state.attemptLoginCalls.push({ username, password });
      return state.loginResult;
    },
    recordAudit(req, input) {
      void req;
      state.audits.push(input);
    },
    assertSameOrigin(req) {
      void req;
      state.csrfCalls += 1;
      if (state.rejectOrigin) {
        throw new HttpError(403, "CSRF_REJECTED", "请求来源不被允许");
      }
    },
    sendJson(res, status, body, headers) {
      void res;
      state.responses.push({ status, body, ...(headers ? { headers } : {}) });
    },
    async readJson(req) {
      void req;
      state.readJsonCalls += 1;
      return state.body;
    },
    requireString(value, field, max = 4000) {
      if (typeof value !== "string") throw new HttpError(422, "INVALID_INPUT", `${field} 必须是字符串`);
      if (value.length > max) throw new HttpError(422, "INVALID_INPUT", `${field} 过长`);
      return value;
    },
    onSessionRevoked(userId) {
      state.sessionRevokedCalls.push(userId);
      state.order.push("onSessionRevoked");
    },
    revokeUserAccess(userId) {
      state.revokeUserAccessCalls.push(userId);
      state.order.push("revokeUserAccess");
    },
    userDeletion: {
      beforeDelete(target) {
        state.beforeDeleteCalls.push(target.id);
        state.order.push("beforeDelete");
        return {
          touchedHostIds: ["h-touched"],
          deletedHostIds: ["h-deleted"],
          affectedUserIds: ["u-affected"],
        };
      },
      afterDelete(target, cleanup) {
        state.afterDeleteCalls.push({ targetId: target.id, cleanup });
        state.order.push("afterDelete");
      },
    },
  };

  return { ctx, state };
}

interface InvokeOptions {
  scope?: GatewayAccountsRouteScope;
  headers?: Record<string, string>;
}

interface InvokeResult {
  handled: boolean;
  res: TestResponse;
  state: HarnessState;
}

async function invoke(
  harness: Harness,
  method: string,
  pathWithQuery: string,
  options: InvokeOptions = {},
): Promise<InvokeResult> {
  const url = new URL(pathWithQuery, "http://localhost");
  const req = { headers: options.headers ?? {} } as unknown as IncomingMessage;
  const res = createRes();
  const handler = createGatewayAccountsRoutes(harness.ctx);
  const handled = await handler(
    req,
    res as unknown as ServerResponse,
    url,
    url.pathname.replace(/\/+$/, "") || "/",
    method,
    options.scope ?? "main",
  );
  return { handled, res, state: harness.state };
}

async function assertHttpError(
  action: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof HttpError, "expected HttpError");
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

const MEMBER_HEADERS = { cookie: "cookie-member" };
const ADMIN_HEADERS = { cookie: "cookie-admin" };
const OWNER_HEADERS = { cookie: "cookie-owner" };

test("accounts routes: unknown paths return false and do not run CSRF", async () => {
  const harness = createHarness();
  const unknownMain = await invoke(harness, "GET", "/api/users/search?handle=alice");
  assert.equal(unknownMain.handled, false);
  assert.equal(harness.state.responses.length, 0);
  assert.equal(harness.state.csrfCalls, 0);

  // Main server only handles GET /api/push/status; subscribe remains unhandled.
  const mainPush = await invoke(harness, "POST", "/api/push/subscribe");
  assert.equal(mainPush.handled, false);
  assert.equal(harness.state.responses.length, 0);

  // Entry scope does not expose main account routes.
  const entryMe = await invoke(harness, "GET", "/api/auth/me", {
    scope: "entry",
    headers: MEMBER_HEADERS,
  });
  assert.equal(entryMe.handled, false);
  assert.equal(harness.state.responses.length, 0);
});

test("accounts routes: mutating requests run assertSameOrigin and reject CSRF", async () => {
  const harness = createHarness();
  harness.state.rejectOrigin = true;
  await assertHttpError(
    () =>
      invoke(harness, "POST", "/api/auth/login", {
        headers: { origin: "https://evil.example" },
      }),
    403,
    "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 1);
  assert.equal(harness.state.attemptLoginCalls.length, 0);

  // GET routes do not need CSRF checks.
  harness.state.rejectOrigin = false;
  await invoke(harness, "GET", "/api/health", {});
  const me = await invoke(harness, "GET", "/api/auth/me", { headers: MEMBER_HEADERS });
  assert.equal(me.handled, true);
  assert.equal(harness.state.csrfCalls, 1);
});

test("accounts routes: /api/auth/login validates fields, returns cookie and user", async () => {
  const harness = createHarness();
  await assertHttpError(() => invoke(harness, "POST", "/api/auth/login"), 422, "INVALID_INPUT");
  assert.equal(harness.state.attemptLoginCalls.length, 0);

  harness.state.body = { username: "member", password: "secret" };
  const result = await invoke(harness, "POST", "/api/auth/login");
  assert.equal(result.handled, true);
  assert.deepEqual(harness.state.attemptLoginCalls, [{ username: "member", password: "secret" }]);
  assert.equal(result.state.responses.length, 1);
  const response = result.state.responses[0]!;
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { user: MEMBER, expiresAt: 1_700_000_000_000 });
  assert.equal(response.headers?.["Set-Cookie"], "hl_gw_session=member");
});

test("accounts routes: /api/admin/login enforces admin-only username and role", async () => {
  const harness = createHarness();
  // Non-admin username: rate-limit check/fail hook runs before 403.
  harness.state.body = { username: "member", password: "secret" };
  await assertHttpError(
    () => invoke(harness, "POST", "/api/admin/login"),
    403,
    "ADMIN_ONLY",
  );
  assert.equal(harness.state.loginRateKeyCalls, 1);
  assert.deepEqual(harness.state.loginRateChecked, ["203.0.113.9"]);
  assert.deepEqual(harness.state.loginRateFailed, ["203.0.113.9"]);
  assert.equal(harness.state.attemptLoginCalls.length, 0);

  // Username admin but non-admin role logs out the freshly-created session.
  harness.state.body = { username: " admin ", password: "secret" };
  harness.state.loginResult = {
    user: { id: "u-1", name: "admin", role: "member" },
    cookie: "hl_gw_session=bad",
    expiresAt: 100,
  };
  await assertHttpError(
    () => invoke(harness, "POST", "/api/admin/login"),
    403,
    "ADMIN_ONLY",
  );
  assert.deepEqual(harness.state.attemptLoginCalls, [{ username: "admin", password: "secret" }]);
  assert.deepEqual(harness.state.logoutCalls, ["hl_gw_session=bad"]);

  // Valid admin succeeds and returns cookie.
  harness.state.attemptLoginCalls.length = 0;
  harness.state.loginResult = {
    user: { id: "u-2", name: "admin", role: "admin" },
    cookie: "hl_gw_session=admin",
    expiresAt: 200,
  };
  const ok = await invoke(harness, "POST", "/api/admin/login");
  assert.equal(ok.handled, true);
  const response = ok.state.responses.at(-1)!;
  assert.equal(response.status, 200);
  assert.equal(response.headers?.["Set-Cookie"], "hl_gw_session=admin");
  assert.equal((response.body as { user: User }).user.name, "admin");
});

test("accounts routes: bootstrap, logout and change-password lifecycle", async () => {
  const harness = createHarness();
  harness.state.body = { token: "bootstrap-token", username: "owner", password: "secret1" };
  const boot = await invoke(harness, "POST", "/api/bootstrap");
  assert.equal(boot.handled, true);
  assert.deepEqual(harness.state.bootstrapCalls, [
    { token: "bootstrap-token", username: "owner", password: "secret1" },
  ]);
  assert.deepEqual(harness.state.accountLoginCalls, [{ username: "owner", password: "secret1" }]);
  const bootResponse = boot.state.responses.at(-1)!;
  assert.equal(bootResponse.status, 200);
  assert.equal(bootResponse.headers?.["Set-Cookie"], "hl_gw_session=member");

  // Logout works without a valid session and skips audit when actor is unknown.
  const anonLogout = await invoke(harness, "POST", "/api/auth/logout");
  assert.equal(anonLogout.handled, true);
  assert.equal(anonLogout.state.audits.length, 0);
  assert.equal(anonLogout.state.responses.at(-1)?.headers?.["Set-Cookie"], "hl_gw_session=; Max-Age=0");
  // Logout with a session records auth.logout.
  const logout = await invoke(harness, "POST", "/api/auth/logout", { headers: ADMIN_HEADERS });
  assert.equal(logout.handled, true);
  assert.equal(harness.state.audits.at(-1)?.action, "auth.logout");
  assert.equal(harness.state.audits.at(-1)?.actorUserId, ADMIN.id);

  // Change password requires auth, validates length, checks old password.
  await assertHttpError(
    () => invoke(harness, "POST", "/api/auth/change-password", { headers: MEMBER_HEADERS }),
    422,
    "INVALID_INPUT",
  );
  harness.state.body = { oldPassword: "old", newPassword: "123" };
  await assertHttpError(
    () => invoke(harness, "POST", "/api/auth/change-password", { headers: MEMBER_HEADERS }),
    422,
    "WEAK_PASSWORD",
  );
  harness.state.body = { oldPassword: "old", newPassword: "newpass" };
  harness.state.changePasswordResult = false;
  await assertHttpError(
    () => invoke(harness, "POST", "/api/auth/change-password", { headers: MEMBER_HEADERS }),
    401,
    "INVALID_CREDENTIALS",
  );
  harness.state.changePasswordResult = true;
  const changed = await invoke(harness, "POST", "/api/auth/change-password", {
    headers: MEMBER_HEADERS,
  });
  assert.equal(changed.handled, true);
  assert.deepEqual(harness.state.revokeAllCalls, [MEMBER.id]);
  assert.equal(harness.state.audits.at(-1)?.action, "auth.change_password");
  const changedResponse = changed.state.responses.at(-1)!;
  assert.equal(changedResponse.status, 200);
  assert.equal(changedResponse.headers?.["Set-Cookie"], "hl_gw_session=; Max-Age=0");
});

test("accounts routes: /api/auth/me auth, privacy shape and session list current flag", async () => {
  const harness = createHarness();
  await assertHttpError(() => invoke(harness, "GET", "/api/auth/me"), 401, "UNAUTHENTICATED");
  const me = await invoke(harness, "GET", "/api/auth/me", { headers: MEMBER_HEADERS });
  assert.equal(me.handled, true);
  assert.deepEqual(me.state.responses.at(-1)?.body, {
    user: MEMBER,
    privacy: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true },
  });

  await assertHttpError(
    () => invoke(harness, "GET", "/api/me/sessions"),
    401,
    "UNAUTHENTICATED",
  );
  const sessions = await invoke(harness, "GET", "/api/me/sessions", { headers: MEMBER_HEADERS });
  assert.deepEqual(sessions.state.responses.at(-1)?.body, {
    sessions: [
      { id: "s-member", expiresAt: 111, current: true },
      { id: "s-other", expiresAt: 222, current: false },
    ],
  });
});

test("accounts routes: DELETE /api/me/sessions/:id enforces current/ownership and cleanup", async () => {
  const harness = createHarness();
  await assertHttpError(
    () => invoke(harness, "DELETE", "/api/me/sessions/s-other"),
    401,
    "UNAUTHENTICATED",
  );
  await assertHttpError(
    () => invoke(harness, "DELETE", "/api/me/sessions/s-member", { headers: MEMBER_HEADERS }),
    409,
    "CURRENT_SESSION",
  );
  // Owned by admin, not member: treated as not found.
  await assertHttpError(
    () => invoke(harness, "DELETE", "/api/me/sessions/s-admin", { headers: MEMBER_HEADERS }),
    404,
    "SESSION_NOT_FOUND",
  );
  const revoked = await invoke(harness, "DELETE", "/api/me/sessions/s-other", {
    headers: MEMBER_HEADERS,
  });
  assert.equal(revoked.handled, true);
  assert.deepEqual(harness.state.revokeSessionCalls, ["s-other"]);
  assert.equal(harness.state.audits.at(-1)?.action, "auth.session_revoked");
  assert.equal(harness.state.audits.at(-1)?.targetId, "s-other");
  assert.deepEqual(harness.state.sessionRevokedCalls, [MEMBER.id]);
  assert.deepEqual(harness.state.responses.at(-1)?.body, { ok: true });
});

test("accounts routes: user list/create require admin and create audits", async () => {
  const harness = createHarness();
  await assertHttpError(
    () => invoke(harness, "GET", "/api/auth/users", { headers: MEMBER_HEADERS }),
    403,
    "FORBIDDEN",
  );
  const list = await invoke(harness, "GET", "/api/auth/users", { headers: ADMIN_HEADERS });
  assert.equal(list.handled, true);
  assert.deepEqual((list.state.responses.at(-1)?.body as { users: User[] }).users, [
    MEMBER,
    ADMIN,
    OWNER,
  ]);

  harness.state.body = { name: "newbie", password: "secret1", role: "viewer" };
  const created = await invoke(harness, "POST", "/api/auth/users", { headers: OWNER_HEADERS });
  assert.equal(created.handled, true);
  assert.deepEqual(harness.state.createUserCalls, [
    { username: "newbie", password: "secret1", role: "viewer" },
  ]);
  assert.equal(created.state.responses.at(-1)?.status, 201);
  assert.equal(harness.state.audits.at(-1)?.action, "user.create");
  assert.equal(harness.state.audits.at(-1)?.detail?.username, "newbie");

  // Default role is member; invalid role returns 422.
  harness.state.body = { username: "def", password: "secret1" };
  const defaultRole = await invoke(harness, "POST", "/api/auth/users", { headers: ADMIN_HEADERS });
  assert.equal((defaultRole.state.responses.at(-1)?.body as { user: User }).user.role, "member");
  harness.state.body = { username: "badrole", password: "secret1", role: "superuser" };
  await assertHttpError(
    () => invoke(harness, "POST", "/api/auth/users", { headers: ADMIN_HEADERS }),
    422,
    "INVALID_ROLE",
  );
});

test("accounts routes: reset-password and user PATCH call revokeUserAccess and audit", async () => {
  const harness = createHarness();
  harness.state.body = { password: "newpass1" };
  await assertHttpError(
    () => invoke(harness, "POST", `/api/auth/users/${MEMBER.id}/reset-password`),
    401,
    "UNAUTHENTICATED",
  );
  await assertHttpError(
    () =>
      invoke(harness, "POST", `/api/auth/users/${MEMBER.id}/reset-password`, {
        headers: MEMBER_HEADERS,
      }),
    403,
    "FORBIDDEN",
  );
  const reset = await invoke(harness, "POST", `/api/auth/users/${MEMBER.id}/reset-password`, {
    headers: ADMIN_HEADERS,
  });
  assert.equal(reset.handled, true);
  assert.deepEqual(harness.state.resetPasswordCalls, [{ userId: MEMBER.id, password: "newpass1" }]);
  assert.deepEqual(harness.state.revokeUserAccessCalls, [MEMBER.id]);
  assert.equal(harness.state.audits.at(-1)?.action, "user.password_reset");
  assert.equal(harness.state.audits.at(-1)?.targetId, MEMBER.id);

  // PATCH role + password performs both actions in order.
  harness.state.body = { role: "admin", password: "another1" };
  const patched = await invoke(harness, "PATCH", `/api/auth/users/${MEMBER.id}`, {
    headers: OWNER_HEADERS,
  });
  assert.equal(patched.handled, true);
  assert.deepEqual(harness.state.setRoleCalls, [{ userId: MEMBER.id, role: "admin" }]);
  assert.deepEqual(harness.state.resetPasswordCalls.at(-1), {
    userId: MEMBER.id,
    password: "another1",
  });
  assert.equal(harness.state.revokeUserAccessCalls.length, 2);
  const patchAudits = harness.state.audits.slice(-2).map((entry) => entry.action);
  assert.deepEqual(patchAudits, ["user.role_change", "user.password_reset"]);
  assert.equal((patched.state.responses.at(-1)?.body as { user: User }).user.role, "admin");

  // Invalid role in PATCH rejected before any mutation.
  harness.state.body = { role: "root" };
  await assertHttpError(
    () => invoke(harness, "PATCH", `/api/auth/users/${MEMBER.id}`, { headers: OWNER_HEADERS }),
    422,
    "INVALID_ROLE",
  );
});

test("accounts routes: DELETE user validates target/owner and runs cascade around deleteUser", async () => {
  const harness = createHarness();
  await assertHttpError(
    () => invoke(harness, "DELETE", `/api/auth/users/${MEMBER.id}`),
    401,
    "UNAUTHENTICATED",
  );
  await assertHttpError(
    () => invoke(harness, "DELETE", `/api/auth/users/${MEMBER.id}`, { headers: MEMBER_HEADERS }),
    403,
    "FORBIDDEN",
  );
  await assertHttpError(
    () => invoke(harness, "DELETE", "/api/auth/users/missing", { headers: ADMIN_HEADERS }),
    404,
    "USER_NOT_FOUND",
  );
  await assertHttpError(
    () => invoke(harness, "DELETE", `/api/auth/users/${OWNER.id}`, { headers: ADMIN_HEADERS }),
    409,
    "CANNOT_DELETE",
  );

  const deleted = await invoke(harness, "DELETE", `/api/auth/users/${MEMBER.id}`, {
    headers: ADMIN_HEADERS,
  });
  assert.equal(deleted.handled, true);
  assert.deepEqual(harness.state.beforeDeleteCalls, [MEMBER.id]);
  assert.deepEqual(harness.state.deleteUserCalls, [MEMBER.id]);
  assert.deepEqual(harness.state.afterDeleteCalls, [
    {
      targetId: MEMBER.id,
      cleanup: {
        touchedHostIds: ["h-touched"],
        deletedHostIds: ["h-deleted"],
        affectedUserIds: ["u-affected"],
      },
    },
  ]);
  assert.deepEqual(harness.state.order, ["beforeDelete", "deleteUser", "afterDelete"]);
  assert.equal(harness.state.audits.at(-1)?.action, "user.delete");
  assert.equal(harness.state.audits.at(-1)?.detail?.username, MEMBER.name);
  // 204 no-content response is written directly to node res.
  assert.equal(deleted.res.statusCode, 204);
  assert.equal(deleted.res.headers["cache-control"], "no-store");
  assert.equal(harness.state.responses.length, 0);
});

test("accounts routes: privacy GET/PATCH updates fields and prefers presence state", async () => {
  const harness = createHarness();
  await assertHttpError(() => invoke(harness, "GET", "/api/me/privacy"), 401, "UNAUTHENTICATED");
  const got = await invoke(harness, "GET", "/api/me/privacy", { headers: MEMBER_HEADERS });
  assert.deepEqual(got.state.responses.at(-1)?.body, {
    privacy: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true },
  });

  harness.state.body = { searchableByHandle: false, requestPolicy: "link-only" };
  const patched = await invoke(harness, "PATCH", "/api/me/privacy", { headers: MEMBER_HEADERS });
  assert.equal(patched.handled, true);
  assert.deepEqual(harness.state.updatePrivacyCalls, [
    { userId: MEMBER.id, patch: { searchableByHandle: false, requestPolicy: "link-only" } },
  ]);
  assert.deepEqual(harness.state.presenceEvaluated, [MEMBER.id]);
  assert.deepEqual(patched.state.responses.at(-1)?.body, {
    privacy: { searchableByHandle: false, requestPolicy: "link-only", showOnline: true },
  });
});

test("accounts routes: main push status and entry push subscribe/unsubscribe/test flow", async () => {
  const harness = createHarness();
  await assertHttpError(
    () => invoke(harness, "GET", "/api/push/status"),
    401,
    "UNAUTHENTICATED",
  );
  const status = await invoke(harness, "GET", "/api/push/status", { headers: MEMBER_HEADERS });
  assert.equal(status.handled, true);
  assert.deepEqual(status.state.responses.at(-1)?.body, {
    ok: true,
    publicKey: "vapid-public",
    subscriptionCount: 2,
  });
  assert.ok(harness.state.renewCalls.length === 0, "main handler relies on caller-side renewal");

  // Entry scope requires auth and renews session (Set-Cookie via res.setHeader).
  harness.state.renewedCookie = "hl_gw_session=renewed";
  await assertHttpError(
    () => invoke(harness, "GET", "/api/push/status", { scope: "entry" }),
    401,
    "UNAUTHENTICATED",
  );
  const entryStatus = await invoke(harness, "GET", "/api/push/status", {
    scope: "entry",
    headers: { cookie: "cookie-member", "user-agent": "TestAgent/1.0" },
  });
  assert.equal(entryStatus.handled, true);
  assert.deepEqual(harness.state.renewCalls, ["cookie-member"]);
  assert.equal(entryStatus.res.headers["set-cookie"], "hl_gw_session=renewed");
  assert.equal(entryStatus.state.responses.at(-1)?.status, 200);

  // Missing subscription object -> 422 before push.subscribe.
  await assertHttpError(
    () =>
      invoke(harness, "POST", "/api/push/subscribe", {
        scope: "entry",
        headers: { cookie: "cookie-member" },
      }),
    422,
    "INVALID_PUSH_SUBSCRIPTION",
  );
  assert.equal(harness.state.pushSubscribeCalls.length, 0);

  // push.subscribe invalid subscription error maps to 422 with generic message.
  harness.state.body = { subscription: { endpoint: "https://push.example/bad" } };
  harness.state.pushSubscribeError = new Error("INVALID_PUSH_SUBSCRIPTION");
  await assertHttpError(
    () =>
      invoke(harness, "POST", "/api/push/subscribe", {
        scope: "entry",
        headers: { cookie: "cookie-member", "user-agent": "TestAgent/1.0" },
      }),
    422,
    "INVALID_PUSH_SUBSCRIPTION",
  );
  assert.deepEqual(harness.state.pushSubscribeCalls, [
    {
      userId: MEMBER.id,
      raw: { endpoint: "https://push.example/bad" },
      userAgent: "TestAgent/1.0",
    },
  ]);

  harness.state.pushSubscribeError = undefined;
  harness.state.body = { subscription: { endpoint: "https://push.example/ok" } };
  const subscribed = await invoke(harness, "POST", "/api/push/subscribe", {
    scope: "entry",
    headers: { cookie: "cookie-member", "user-agent": "TestAgent/1.0" },
  });
  assert.equal(subscribed.handled, true);
  assert.deepEqual(subscribed.state.responses.at(-1)?.body, {
    ok: true,
    publicKey: "vapid-public",
    subscriptionCount: 3,
  });

  // Unsubscribe trims endpoint and rejects non-string; test returns counts.
  harness.state.body = { endpoint: 123 };
  await assertHttpError(
    () =>
      invoke(harness, "POST", "/api/push/unsubscribe", {
        scope: "entry",
        headers: { cookie: "cookie-member" },
      }),
    422,
    "INVALID_INPUT",
  );
  harness.state.body = { endpoint: "  https://push.example/ok  " };
  const unsubscribed = await invoke(harness, "POST", "/api/push/unsubscribe", {
    scope: "entry",
    headers: { cookie: "cookie-member" },
  });
  assert.equal(unsubscribed.handled, true);
  assert.deepEqual(harness.state.pushUnsubscribeCalls, [
    { userId: MEMBER.id, endpoint: "https://push.example/ok" },
  ]);
  assert.deepEqual(unsubscribed.state.responses.at(-1)?.body, {
    ok: true,
    publicKey: "vapid-public",
    subscriptionCount: 1,
  });

  const tested = await invoke(harness, "POST", "/api/push/test", {
    scope: "entry",
    headers: { cookie: "cookie-member" },
  });
  assert.equal(tested.handled, true);
  assert.deepEqual(tested.state.responses.at(-1)?.body, { ok: true, sent: 1, failed: 0 });

  // Entry unknown /api/push/* path authenticates then returns 404.
  await assertHttpError(
    () => invoke(harness, "GET", "/api/push/unknown", { scope: "entry" }),
    401,
    "UNAUTHENTICATED",
  );
  await assertHttpError(
    () =>
      invoke(harness, "GET", "/api/push/unknown", {
        scope: "entry",
        headers: { cookie: "cookie-member" },
      }),
    404,
    "NOT_FOUND",
  );
});

test("accounts routes: handleGatewayAccountsRequest wrapper normalizes trailing slash", async () => {
  const harness = createHarness();
  const req = { headers: MEMBER_HEADERS } as unknown as IncomingMessage;
  const res = createRes();
  const handled = await handleGatewayAccountsRequest(
    harness.ctx,
    req,
    res as unknown as ServerResponse,
    new URL("/api/auth/me/", "http://localhost"),
    "GET",
    "main",
  );
  assert.equal(handled, true);
  assert.deepEqual(harness.state.responses.at(-1)?.body, {
    user: MEMBER,
    privacy: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true },
  });
});

test("accounts routes: session renewal skip paths match server.ts", () => {
  for (const path of [
    "/api/auth/login",
    "/api/admin/login",
    "/api/auth/logout",
    "/api/auth/change-password",
    "/api/bootstrap",
    "/api/auth/users/u1/reset-password",
  ]) {
    assert.equal(shouldSkipAccountsSessionRenew(path), true, path);
  }
  for (const path of ["/api/auth/me", "/api/me/sessions", "/api/auth/users", "/api/push/status"]) {
    assert.equal(shouldSkipAccountsSessionRenew(path), false, path);
  }
});
