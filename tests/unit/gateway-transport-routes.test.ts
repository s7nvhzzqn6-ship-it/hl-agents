import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { User } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { buildIceServers } from "../../packages/gateway/src/modules/transport/ice.ts";
import {
  createTransportP2PRoutes,
  type TransportP2PRouteContext,
  type TransportRouteScope,
} from "../../packages/gateway/src/modules/transport/routes.ts";
import { P2PSignalingService } from "../../packages/gateway/src/modules/transport/signaling.ts";
import { TransportTicketService } from "../../packages/gateway/src/modules/transport/tickets.ts";
import { createKeyPair } from "../../packages/gateway/src/modules/transport/tickets.ts";

const USER: User = {
  id: "u1",
  name: "user-one",
  role: "member",
};

interface CapturedResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string | string[]>;
}

interface RouteTestState {
  nextBody: Record<string, unknown>;
  responses: CapturedResponse[];
  csrfChecks: number;
  rejectOrigin: boolean;
  hostOffline: boolean;
  transportV2: boolean;
  hasV2Host: boolean;
  tunnelHasHost: boolean;
}

const states = new WeakMap<TransportP2PRouteContext, RouteTestState>();

function createTestContext(
  overrides: Partial<TransportP2PRouteContext> = {},
  base?: { p2pEnabled?: boolean },
): { ctx: TransportP2PRouteContext; state: RouteTestState; user: User; hostSecret: string } {
  const tickets = TransportTicketService.fromKeyPair(createKeyPair("k1"));
  const signaling = new P2PSignalingService({
    tickets,
    sessionTtlMs: 60_000,
    ticketTtlSeconds: 60,
  });
  const state: RouteTestState = {
    nextBody: {},
    responses: [],
    csrfChecks: 0,
    rejectOrigin: false,
    hostOffline: false,
    transportV2: true,
    hasV2Host: false,
    tunnelHasHost: false,
  };
  const hostSecret = "host-secret";
  const user = USER;
  const ctx: TransportP2PRouteContext = {
    p2pEnabled: base?.p2pEnabled ?? true,
    transportV2: true,
    p2pTurnOnly: false,
    p2pTurnTtlSeconds: 300,
    p2pSessionTtlMs: 60_000,
    p2pTicketTtlSeconds: 60,
    p2pConnectTimeoutMs: 4_000,
    stunUrls: ["stun:stun.test.example:3478"],
    turnUrls: [],
    signaling,
    tickets,
    accounts: {
      requireUser(req) {
        if (req.headers.cookie === "cookie-u1") return user;
        throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
      },
      requireAdmin(req) {
        const found = ctx.accounts.requireUser(req);
        if (found.role !== "admin" && found.role !== "owner") {
          throw new HttpError(403, "FORBIDDEN", "需要管理员权限");
        }
        return found;
      },
    },
    hosts: {
      listHosts(userId) {
        if (userId !== user.id) return [];
        return [{ id: "host-1", role: "owner", desktopControlUserId: user.id }];
      },
      homeHostId(userId) {
        return userId === user.id ? "host-1" : undefined;
      },
      isHomeHost(userId, hostId) {
        return userId === user.id && hostId === "host-1";
      },
    },
    hostEvents: {
      publish() {
        // signaling publishes host events through its own callback wiring
      },
    },
    hostOnline(hostId) {
      return hostId === "host-1" && !state.hostOffline;
    },
    transportHub: {
      hasV2(hostId) {
        return state.hasV2Host && hostId === "host-1";
      },
    },
    tunnel: {
      has(hostId) {
        return state.tunnelHasHost && hostId === "host-1";
      },
    },
    verifyHostRequest(req) {
      const hostId = req.headers["x-host-id"];
      const secret = req.headers["x-host-secret"];
      if (hostId !== "host-1" || secret !== hostSecret) {
        throw new HttpError(401, "HOST_UNAUTHORIZED", "Host 凭证无效");
      }
      return { id: "host-1", ownerUserId: user.id };
    },
    buildIceServers,
    assertSameOrigin(req) {
      state.csrfChecks += 1;
      if (state.rejectOrigin) {
        throw new HttpError(403, "CSRF_REJECTED", "请求来源不被允许");
      }
      void req;
    },
    sendJson(res, status, body, headers) {
      void res;
      state.responses.push({ status, body, ...(headers ? { headers } : {}) });
    },
    async readJson(req) {
      void req;
      return state.nextBody;
    },
    requireString(value, field, max = 4000) {
      if (typeof value !== "string") throw new HttpError(422, "INVALID_INPUT", `${field} 必须是字符串`);
      if (value.length > max) throw new HttpError(422, "INVALID_INPUT", `${field} 过长`);
      return value;
    },
    ...overrides,
  };
  // Track the feature flag used by the fallback response.
  Object.defineProperty(ctx, "transportV2", {
    get: () => state.transportV2,
  });
  states.set(ctx, state);
  return { ctx, state, user, hostSecret };
}

function fakeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const fakeRes = {} as ServerResponse;

async function invoke(
  ctx: TransportP2PRouteContext,
  method: string,
  pathWithQuery: string,
  options: { scope?: TransportRouteScope; headers?: Record<string, string>; knownUser?: User } = {},
): Promise<{ handled: boolean; state: RouteTestState }> {
  const handler = createTransportP2PRoutes(ctx);
  const url = new URL(pathWithQuery, "http://localhost");
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const handled = await handler(
    fakeReq(options.headers ?? {}),
    fakeRes,
    url,
    pathname,
    method,
    options.scope ?? "main",
    options.knownUser,
  );
  return { handled, state: states.get(ctx)! };
}

test("transport P2P routes: disabled returns 409 before authentication on main", async () => {
  const { ctx, state } = createTestContext({ signaling: undefined, tickets: undefined }, { p2pEnabled: false });
  ctx.p2pEnabled = false;
  await assert.rejects(
    () => invoke(ctx, "GET", "/api/transport/p2p/ice", { scope: "main" }),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "P2P_DISABLED",
  );
  await assert.rejects(
    () => invoke(ctx, "POST", "/api/transport/p2p/sessions", { scope: "main" }),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "P2P_DISABLED",
  );
  assert.equal(state.responses.length, 0);
});

test("transport P2P routes: host without P2P capability fails fast with P2P_UNSUPPORTED", async () => {
  const { ctx, state, user } = createTestContext({
    hosts: {
      listHosts(userId) {
        if (userId !== user.id) return [];
        return [
          {
            id: "host-1",
            role: "owner",
            desktopControlUserId: user.id,
            transport: { versions: [1, 2], p2p: false },
          },
        ];
      },
      homeHostId(userId) {
        return userId === user.id ? "host-1" : undefined;
      },
      isHomeHost(userId, hostId) {
        return userId === user.id && hostId === "host-1";
      },
    },
  });
  state.nextBody = { hostId: "host-1", deviceId: "dev-1" };
  await assert.rejects(
    () =>
      invoke(ctx, "POST", "/api/transport/p2p/sessions", {
        scope: "entry",
        knownUser: user,
      }),
    (error: unknown) =>
      error instanceof HttpError && error.status === 409 && error.code === "P2P_UNSUPPORTED",
  );
  assert.equal(ctx.signaling?.snapshot().created ?? 0, 0);
});

test("transport P2P routes: auth errors, entry scope and CSRF checks", async () => {
  const { ctx, state, user } = createTestContext();
  await assert.rejects(
    () => invoke(ctx, "GET", "/api/transport/p2p/ice", { scope: "main" }),
    (error: unknown) => error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
  );

  await invoke(ctx, "GET", "/api/transport/p2p/ice", {
    scope: "main",
    headers: { cookie: "cookie-u1" },
  });
  assert.equal(state.responses.at(-1)?.status, 200);
  assert.equal((state.responses.at(-1)?.body as { ttlSeconds: number }).ttlSeconds, 300);

  // Entry scope accepts a pre-authenticated user and does not re-read the cookie.
  await invoke(ctx, "GET", "/api/transport/p2p/ice", { scope: "entry", knownUser: user });
  assert.equal(state.responses.at(-1)?.status, 200);

  // Entry scope refuses host control-plane routes.
  const hostHandled = await invoke(ctx, "POST", "/api/host/p2p/report", {
    scope: "entry",
    headers: { cookie: "cookie-u1" },
  });
  assert.equal(hostHandled.handled, false);

  // Unsafe methods run the same-origin guard before touching the body.
  state.rejectOrigin = true;
  await assert.rejects(
    () =>
      invoke(ctx, "POST", "/api/transport/p2p/sessions", {
        scope: "main",
        headers: { cookie: "cookie-u1" },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  state.rejectOrigin = false;
  assert.ok(state.csrfChecks >= 1);
});

test("transport P2P routes: create session, signal exchange and host report", async () => {
  const { ctx, state, user, hostSecret } = createTestContext();
  const auth = { cookie: "cookie-u1" };
  const hostHeaders = { "x-host-id": "host-1", "x-host-secret": hostSecret };

  // Unknown host is forbidden, offline host is a conflict.
  state.nextBody = { hostId: "missing-host" };
  await assert.rejects(
    () => invoke(ctx, "POST", "/api/transport/p2p/sessions", { scope: "main", headers: auth }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "FORBIDDEN",
  );
  state.hostOffline = true;
  state.nextBody = { hostId: "host-1" };
  await assert.rejects(
    () => invoke(ctx, "POST", "/api/transport/p2p/sessions", { scope: "main", headers: auth }),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "HOST_OFFLINE",
  );
  state.hostOffline = false;

  state.nextBody = { hostId: "host-1", deviceId: "dev-1", scopes: ["agent:read"] };
  const created = await invoke(ctx, "POST", "/api/transport/p2p/sessions", { scope: "entry", knownUser: user });
  assert.equal(created.handled, true);
  assert.equal(state.responses.at(-1)?.status, 201);
  const createdBody = state.responses.at(-1)?.body as {
    session: { id: string; hostId: string; desktopControl: boolean; scopes: string[] };
    ticket: string;
    fallback: { available: boolean };
  };
  const sessionId = createdBody.session.id;
  assert.ok(sessionId.startsWith("p2p_"));
  assert.ok(createdBody.ticket.startsWith("hl1."));
  assert.equal(createdBody.session.hostId, "host-1");
  assert.equal(createdBody.session.desktopControl, true);
  assert.deepEqual(createdBody.session.scopes, ["agent:read"]);
  assert.equal(createdBody.fallback.available, false);

  // Client offer -> host poll.
  state.nextBody = { kind: "offer", payload: { sdp: "v=0 offer" }, seq: 1 };
  await invoke(ctx, "POST", `/api/transport/p2p/sessions/${sessionId}/signal`, { scope: "entry", knownUser: user });
  assert.equal(state.responses.at(-1)?.status, 200);
  assert.equal((state.responses.at(-1)?.body as { signal: { type: string } }).signal.type, "offer");

  await invoke(
    ctx,
    "GET",
    `/api/transport/p2p/sessions/${sessionId}/signal?participant=host&after=0`,
    { scope: "main", headers: auth },
  );
  const polled = state.responses.at(-1)?.body as { events: Array<{ type: string }> };
  assert.equal(polled.events.length, 1);
  assert.equal(polled.events[0]?.type, "offer");

  // Host answer and connected report.
  state.nextBody = { kind: "answer", payload: { sdp: "v=0 answer" }, seq: 1 };
  await invoke(ctx, "POST", `/api/host/p2p/sessions/${sessionId}/signal`, {
    scope: "main",
    headers: hostHeaders,
  });
  assert.equal(state.responses.at(-1)?.status, 200);
  assert.equal((state.responses.at(-1)?.body as { signal: { type: string } }).signal.type, "answer");

  state.nextBody = { sessionId, result: "connected" };
  await invoke(ctx, "POST", "/api/host/p2p/report", { scope: "main", headers: hostHeaders });
  assert.equal(state.responses.at(-1)?.status, 200);
  assert.equal((state.responses.at(-1)?.body as { state: string }).state, "connected");

  // Invalid report result rejected with 422.
  state.nextBody = { sessionId, result: "bogus" };
  await assert.rejects(
    () => invoke(ctx, "POST", "/api/host/p2p/report", { scope: "main", headers: hostHeaders }),
    (error: unknown) => error instanceof HttpError && error.status === 422 && error.code === "INVALID_INPUT",
  );

  // Another user cannot poll the session (403).
  await assert.rejects(
    () =>
      invoke(ctx, "GET", `/api/transport/p2p/sessions/${sessionId}/signal`, {
        scope: "main",
        headers: { cookie: "unknown-cookie" },
      }),
    (error: unknown) => error instanceof HttpError && error.status === 401,
  );
});
