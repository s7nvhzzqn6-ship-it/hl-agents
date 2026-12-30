import assert from "node:assert/strict";
import { test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { User } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { AuditEntry, AuditInput } from "../../packages/gateway/src/audit.ts";
import type { GatewayBackupSummary } from "../../packages/gateway/src/maintenance.ts";
import {
  createGatewayAdminRoutes,
  handleGatewayAdminRequest,
  type GatewayAdminAuditListOptions,
  type GatewayAdminMetricsSnapshot,
  type GatewayAdminRouteContext,
} from "../../packages/gateway/src/modules/admin/routes.ts";

const ADMIN: User = { id: "u-admin", name: "admin", role: "admin" };

const BACKUP_SUMMARY: GatewayBackupSummary = {
  id: "2026-01-01T00-00-00-000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  reason: "manual",
  files: ["gateway-auth.json"],
  entries: [{ name: "gateway-auth.json", size: 42, sha256: "a".repeat(64) }],
};

const AUDIT_ENTRY: AuditEntry = {
  id: "audit-1",
  ts: 1000,
  action: "auth.login",
  actorUserId: ADMIN.id,
  actorName: ADMIN.name,
  targetType: "user",
  targetId: ADMIN.id,
};

const BASE_SNAPSHOT: GatewayAdminMetricsSnapshot = {
  hosts: { total: 3, online: 1 },
  connections: {
    userSse: 2,
    userSseByUser: { "u-1": 1, "u-2": 1 },
    hostSse: 4,
  },
  transport: {
    v2: true,
    p2p: { enabled: true, signaling: { created: 2, connected: 1 } },
    relay: { connectedHosts: 1, channels: 5 },
  },
};

interface CapturedResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string | string[]>;
}

interface HarnessState {
  rejectOrigin: boolean;
  csrfCalls: number;
  responses: CapturedResponse[];
  requireAdminCalls: number;
  trafficSnapshotCalls: number;
  tunnelStatsCalls: number;
  snapshotCalls: number;
  backupListCalls: number;
  backupCalls: string[];
  auditListCalls: number;
  auditListOptions: GatewayAdminAuditListOptions[];
  auditCountCalls: number;
  auditRecordCalls: Array<{ req: IncomingMessage; input: Omit<AuditInput, "ip"> }>;
  errors: Partial<Record<"snapshot" | "backup" | "backupList" | "auditList", Error>>;
  trafficSnapshot: unknown;
  tunnelStats: unknown;
  snapshot: GatewayAdminMetricsSnapshot | (() => GatewayAdminMetricsSnapshot | Promise<GatewayAdminMetricsSnapshot>);
  backups: GatewayBackupSummary[];
  backupResult: GatewayBackupSummary;
  auditEntries: AuditEntry[];
  auditCount: number;
  runtime: GatewayAdminRouteContext["runtime"];
  nextBody: Record<string, unknown>;
  transportEnabled: boolean;
  transportUpdates: boolean[];
}

interface Harness {
  ctx: GatewayAdminRouteContext;
  state: HarnessState;
}

function createHarness(): Harness {
  const state: HarnessState = {
    rejectOrigin: false,
    csrfCalls: 0,
    responses: [],
    requireAdminCalls: 0,
    trafficSnapshotCalls: 0,
    tunnelStatsCalls: 0,
    snapshotCalls: 0,
    backupListCalls: 0,
    backupCalls: [],
    auditListCalls: 0,
    auditListOptions: [],
    auditCountCalls: 0,
    auditRecordCalls: [],
    errors: {},
    trafficSnapshot: {
      day: "2026-01-01",
      inboundBytes: 10,
      outboundBytes: 20,
      totalBytes: 30,
      requests: 1,
      wsMessages: 2,
      dailyLimitBytes: 1000,
      userDailyLimitBytes: 0,
      exceeded: false,
      byUser: {},
      resetsAt: "2026-01-02T00:00:00.000Z",
    },
    tunnelStats: {
      connectedHosts: 1,
      pendingRequests: 2,
      pendingWebSockets: 3,
      traffic: { totalBytes: 30 },
    },
    snapshot: BASE_SNAPSHOT,
    backups: [BACKUP_SUMMARY],
    backupResult: { ...BACKUP_SUMMARY, id: "backup-created" },
    auditEntries: [AUDIT_ENTRY],
    auditCount: 7,
    runtime: undefined,
    nextBody: {},
    transportEnabled: false,
    transportUpdates: [],
  };

  const ctx: GatewayAdminRouteContext = {
    accounts: {
      requireAdmin(cookieHeader) {
        state.requireAdminCalls += 1;
        if (cookieHeader === "cookie-admin") return ADMIN;
        if (cookieHeader === "cookie-member") {
          throw new HttpError(403, "ADMIN_ONLY", "只有管理员可以访问");
        }
        throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
      },
    },
    audit: {
      list(options) {
        state.auditListCalls += 1;
        if (options) state.auditListOptions.push(options);
        if (state.errors.auditList) throw state.errors.auditList;
        return state.auditEntries;
      },
      count() {
        state.auditCountCalls += 1;
        return state.auditCount;
      },
    },
    backups: {
      async list() {
        state.backupListCalls += 1;
        if (state.errors.backupList) throw state.errors.backupList;
        return state.backups;
      },
      async backup(reason) {
        state.backupCalls.push(reason ?? "<undefined>");
        if (state.errors.backup) throw state.errors.backup;
        return state.backupResult;
      },
    },
    tunnel: {
      trafficSnapshot() {
        state.trafficSnapshotCalls += 1;
        return state.trafficSnapshot;
      },
      stats() {
        state.tunnelStatsCalls += 1;
        return state.tunnelStats;
      },
    },
    metrics: () => {
      state.snapshotCalls += 1;
      if (state.errors.snapshot) throw state.errors.snapshot;
      return typeof state.snapshot === "function" ? state.snapshot() : state.snapshot;
    },
    version: "1.2.3",
    service: "hl-gateway",
    get runtime() {
      return state.runtime;
    },
    recordAudit(req, input) {
      state.auditRecordCalls.push({ req, input });
    },
    transport: {
      get() {
        return {
          enabled: state.transportEnabled,
          v2: state.transportEnabled,
          p2p: state.transportEnabled,
        };
      },
      async setEnabled(enabled) {
        state.transportEnabled = enabled;
        state.transportUpdates.push(enabled);
        return { enabled, v2: enabled, p2p: enabled };
      },
    },
    assertSameOrigin(_req) {
      state.csrfCalls += 1;
      if (state.rejectOrigin) {
        throw new HttpError(403, "CSRF_REJECTED", "请求来源不被允许");
      }
    },
    async readJson(_req) {
      return state.nextBody;
    },
    sendJson(res, status, body, headers) {
      state.responses.push({ status, body, ...(headers ? { headers } : {}) });
      void res;
    },
  };

  return { ctx, state };
}

function fakeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function fakeRes(): ServerResponse {
  return {} as unknown as ServerResponse;
}

async function invoke(
  harness: Harness,
  method: string,
  pathWithQuery: string,
  headers: Record<string, string> = {},
): Promise<boolean> {
  const url = new URL(pathWithQuery, "http://localhost");
  return handleGatewayAdminRequest(harness.ctx, fakeReq(headers), fakeRes(), url, method);
}

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { cookie: "cookie-admin", ...extra };
}

function lastResponse(harness: Harness): CapturedResponse | undefined {
  return harness.state.responses.at(-1);
}

test("gateway admin routes: unknown paths return false before CSRF and auth", async () => {
  const harness = createHarness();
  for (const [method, path] of [
    ["GET", "/api/not-admin"],
    ["GET", "/api/admin/metrics/extra"],
    ["GET", "/api/admin/hosts"],
    ["POST", "/api/admin/hosts"],
    ["GET", "/api/admin/hosts/h-1/enter"],
    ["GET", "/api/health"],
    ["GET", "/api/ready"],
    ["GET", "/api/ca.crt"],
  ] as const) {
    const handled = await invoke(harness, method, path, adminHeaders());
    assert.equal(handled, false, `${method} ${path} should not be handled`);
  }
  assert.equal(harness.state.csrfCalls, 0);
  assert.equal(harness.state.requireAdminCalls, 0);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway admin routes: known path with unsupported method returns false after CSRF", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "POST", "/api/admin/backups", adminHeaders());
  assert.equal(handled, false);
  assert.equal(harness.state.csrfCalls, 1);
  assert.equal(harness.state.requireAdminCalls, 0);
  assert.equal(harness.state.responses.length, 0);

  const headHandled = await invoke(harness, "HEAD", "/api/admin/metrics", adminHeaders());
  assert.equal(headHandled, false);
  assert.equal(harness.state.csrfCalls, 1);
});

test("gateway admin routes: GET admin endpoints require authentication (401) and admin role (403)", async () => {
  for (const path of [
    "/api/admin/metrics",
    "/api/admin/traffic",
    "/api/admin/backups",
    "/api/admin/audit",
  ]) {
    const unauthenticated = createHarness();
    await assert.rejects(
      () => invoke(unauthenticated, "GET", path),
      (error: unknown) =>
        error instanceof HttpError && error.status === 401 && error.code === "UNAUTHENTICATED",
    );
    assert.equal(unauthenticated.state.responses.length, 0);

    const member = createHarness();
    await assert.rejects(
      () => invoke(member, "GET", path, { cookie: "cookie-member" }),
      (error: unknown) =>
        error instanceof HttpError && error.status === 403 && error.code === "ADMIN_ONLY",
    );
    assert.equal(member.state.responses.length, 0);
    assert.equal(member.state.snapshotCalls, 0);
    assert.equal(member.state.backupListCalls, 0);
    assert.equal(member.state.trafficSnapshotCalls, 0);
  }
});

test("gateway admin routes: POST /api/admin/backup enforces same-origin CSRF before auth and backup", async () => {
  const harness = createHarness();
  harness.state.rejectOrigin = true;
  await assert.rejects(
    () => invoke(harness, "POST", "/api/admin/backup", adminHeaders()),
    (error: unknown) =>
      error instanceof HttpError && error.status === 403 && error.code === "CSRF_REJECTED",
  );
  assert.equal(harness.state.csrfCalls, 1);
  assert.equal(harness.state.requireAdminCalls, 0);
  assert.deepEqual(harness.state.backupCalls, []);
  assert.equal(harness.state.auditRecordCalls.length, 0);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway admin routes: GET /api/admin/traffic returns tunnel traffic snapshot", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/admin/traffic", adminHeaders());
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { traffic: harness.state.trafficSnapshot },
  });
  assert.equal(harness.state.trafficSnapshotCalls, 1);
  assert.equal(harness.state.csrfCalls, 0);
});

test("gateway admin routes: GET /api/admin/backups returns backup list", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/admin/backups", adminHeaders());
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { backups: [BACKUP_SUMMARY] },
  });
  assert.equal(harness.state.backupListCalls, 1);
});

test("gateway admin routes: POST /api/admin/backup creates manual backup, audits and returns 201", async () => {
  const harness = createHarness();
  const reqHeaders = adminHeaders({ origin: "https://gateway.example" });
  const handled = await invoke(harness, "POST", "/api/admin/backup", reqHeaders);
  assert.equal(handled, true);
  assert.equal(harness.state.csrfCalls, 1);
  assert.deepEqual(harness.state.backupCalls, ["manual"]);
  assert.deepEqual(lastResponse(harness), {
    status: 201,
    body: { backup: harness.state.backupResult },
  });
  assert.equal(harness.state.auditRecordCalls.length, 1);
  const recorded = harness.state.auditRecordCalls[0]!;
  assert.deepEqual(recorded.input, {
    action: "admin.backup_create",
    actorUserId: ADMIN.id,
    actorName: ADMIN.name,
    targetType: "backup",
    targetId: harness.state.backupResult.id,
    detail: { reason: harness.state.backupResult.reason },
  });
  assert.deepEqual((recorded.req as unknown as { headers: Record<string, string> }).headers, reqHeaders);
});

test("gateway admin routes: POST /api/admin/backup propagates backup failure without audit/response", async () => {
  const harness = createHarness();
  harness.state.errors.backup = new HttpError(500, "BACKUP_FAILED", "备份失败");
  await assert.rejects(
    () => invoke(harness, "POST", "/api/admin/backup", adminHeaders()),
    (error: unknown) =>
      error instanceof HttpError && error.status === 500 && error.code === "BACKUP_FAILED",
  );
  assert.deepEqual(harness.state.backupCalls, ["manual"]);
  assert.equal(harness.state.auditRecordCalls.length, 0);
  assert.equal(harness.state.responses.length, 0);
});

test("gateway admin routes: GET /api/admin/audit passes default limit 100 with no filters", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/admin/audit", adminHeaders());
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { entries: [AUDIT_ENTRY] },
  });
  assert.equal(harness.state.auditListCalls, 1);
  assert.deepEqual(harness.state.auditListOptions, [{ limit: 100 }]);
});

test("gateway admin routes: GET /api/admin/audit parses limit, action, actorUserId and targetId", async () => {
  const harness = createHarness();
  const handled = await invoke(
    harness,
    "GET",
    "/api/admin/audit?limit=25&action=host.admin_enter&actorUserId=u-1&targetId=h-2",
    adminHeaders(),
  );
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { entries: [AUDIT_ENTRY] },
  });
  assert.deepEqual(harness.state.auditListOptions, [
    { limit: 25, action: "host.admin_enter", actorUserId: "u-1", targetId: "h-2" },
  ]);
});

test("gateway admin routes: GET /api/admin/audit falls back to limit 100 for non-finite limit", async () => {
  const harness = createHarness();
  await invoke(harness, "GET", "/api/admin/audit?limit=abc", adminHeaders());
  assert.deepEqual(harness.state.auditListOptions, [{ limit: 100 }]);
});

test("gateway admin routes: GET /api/admin/audit propagates audit list errors", async () => {
  const harness = createHarness();
  harness.state.errors.auditList = new Error("audit unavailable");
  await assert.rejects(
    () => invoke(harness, "GET", "/api/admin/audit", adminHeaders()),
    /audit unavailable/,
  );
  assert.equal(harness.state.responses.length, 0);
});

test("gateway admin routes: GET /api/admin/metrics preserves exact top-level shape with supplied nested metrics", async () => {
  const harness = createHarness();
  harness.state.snapshot = {
    ...BASE_SNAPSHOT,
    traffic: { day: "2026-01-01", totalBytes: 30 },
    performance: { eventLoopLagMs: 1.5, counters: { requests: 12 } },
    push: { subscriptions: 4, sent: 3 },
  };
  harness.state.runtime = {
    node: "v22.0.0-test",
    uptimeSeconds: () => 123.9,
    memoryUsage: () => ({ rss: 100, heapUsed: 40, heapTotal: 60, external: 5 }),
    now: () => 1_700_000_000_000,
  };

  const handled = await invoke(harness, "GET", "/api/admin/metrics", adminHeaders());
  assert.equal(handled, true);
  assert.equal(harness.state.csrfCalls, 0);
  assert.equal(harness.state.snapshotCalls, 1);
  assert.equal(harness.state.tunnelStatsCalls, 1);
  assert.equal(harness.state.auditCountCalls, 1);
  assert.equal(harness.state.backupListCalls, 1);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: {
      ok: true,
      service: "hl-gateway",
      version: "1.2.3",
      uptimeSeconds: 123,
      node: "v22.0.0-test",
      memory: {
        rssBytes: 100,
        heapUsedBytes: 40,
        heapTotalBytes: 60,
        externalBytes: 5,
      },
      hosts: BASE_SNAPSHOT.hosts,
      connections: BASE_SNAPSHOT.connections,
      tunnel: harness.state.tunnelStats,
      transport: BASE_SNAPSHOT.transport,
      auditEntries: 7,
      backups: 1,
      timestamp: 1_700_000_000_000,
      traffic: { day: "2026-01-01", totalBytes: 30 },
      performance: { eventLoopLagMs: 1.5, counters: { requests: 12 } },
      push: { subscriptions: 4, sent: 3 },
    },
  });
});

test("gateway admin routes: GET /api/admin/metrics supports async snapshot, tunnel override and extra fields", async () => {
  const harness = createHarness();
  const overrideTunnel = { connectedHosts: 9, traffic: { totalBytes: 99 } };
  harness.state.snapshot = async () => ({
    ...BASE_SNAPSHOT,
    tunnel: overrideTunnel,
    extra: { customSection: { enabled: true } },
  });
  harness.state.backups = [BACKUP_SUMMARY, { ...BACKUP_SUMMARY, id: "backup-2" }];
  harness.state.runtime = {
    node: "v22-test",
    uptimeSeconds: () => 0,
    memoryUsage: () => ({ rss: 1, heapUsed: 1, heapTotal: 1, external: 1 }),
    now: () => 42,
  };

  const handled = await invoke(harness, "GET", "/api/admin/metrics", adminHeaders());
  assert.equal(handled, true);
  assert.equal(harness.state.tunnelStatsCalls, 0);
  const body = lastResponse(harness)!.body as Record<string, unknown>;
  assert.equal(body.tunnel, overrideTunnel);
  assert.equal(body.backups, 2);
  assert.deepEqual(body.customSection, { enabled: true });
  assert.equal(body.timestamp, 42);
});

test("gateway admin routes: GET /api/admin/metrics uses default runtime values when not overridden", async () => {
  const harness = createHarness();
  const before = Date.now();
  const handled = await invoke(harness, "GET", "/api/admin/metrics", adminHeaders());
  const after = Date.now();
  assert.equal(handled, true);
  const body = lastResponse(harness)!.body as Record<string, unknown>;
  assert.equal(body.node, process.version);
  assert.equal(typeof body.uptimeSeconds, "number");
  assert.ok((body.uptimeSeconds as number) >= 0);
  assert.ok((body.memory as { rssBytes: number }).rssBytes > 0);
  assert.ok((body.timestamp as number) >= before && (body.timestamp as number) <= after);
});

test("gateway admin routes: GET /api/admin/metrics propagates snapshot/backup errors", async () => {
  const harness = createHarness();
  harness.state.errors.snapshot = new HttpError(503, "METRICS_UNAVAILABLE", "指标不可用");
  await assert.rejects(
    () => invoke(harness, "GET", "/api/admin/metrics", adminHeaders()),
    (error: unknown) =>
      error instanceof HttpError && error.status === 503 && error.code === "METRICS_UNAVAILABLE",
  );
  assert.equal(harness.state.responses.length, 0);

  const backupFailure = createHarness();
  backupFailure.state.errors.backupList = new Error("list failed");
  await assert.rejects(
    () => invoke(backupFailure, "GET", "/api/admin/metrics", adminHeaders()),
    /list failed/,
  );
  assert.equal(backupFailure.state.responses.length, 0);
});

test("gateway admin routes: GET/PUT /api/admin/transport toggles master switch, validates body and audits", async () => {
  const harness = createHarness();
  const getHandled = await invoke(harness, "GET", "/api/admin/transport", adminHeaders());
  assert.equal(getHandled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { transport: { enabled: false, v2: false, p2p: false } },
  });

  harness.state.nextBody = { enabled: true };
  const putHandled = await invoke(harness, "PUT", "/api/admin/transport", adminHeaders({ origin: "https://gateway.example" }));
  assert.equal(putHandled, true);
  assert.equal(harness.state.csrfCalls, 1);
  assert.deepEqual(harness.state.transportUpdates, [true]);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { ok: true, transport: { enabled: true, v2: true, p2p: true } },
  });
  assert.equal(harness.state.auditRecordCalls.length, 1);
  assert.deepEqual(harness.state.auditRecordCalls[0]!.input, {
    action: "admin.transport_update",
    actorUserId: ADMIN.id,
    actorName: ADMIN.name,
    targetType: "transport",
    targetId: "master",
    detail: { enabled: true, previous: false },
  });

  harness.state.nextBody = { enabled: "yes" };
  await assert.rejects(
    () => invoke(harness, "PUT", "/api/admin/transport", adminHeaders({ origin: "https://gateway.example" })),
    (error: unknown) => error instanceof HttpError && error.status === 422 && error.code === "INVALID_INPUT",
  );
  assert.deepEqual(harness.state.transportUpdates, [true]);

  const member = createHarness();
  member.state.nextBody = { enabled: true };
  await assert.rejects(
    () => invoke(member, "PUT", "/api/admin/transport", { cookie: "cookie-member" }),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
  assert.deepEqual(member.state.transportUpdates, []);
});

test("gateway admin routes: trailing slash paths are normalized and handled", async () => {
  const harness = createHarness();
  const handled = await invoke(harness, "GET", "/api/admin/traffic/", adminHeaders());
  assert.equal(handled, true);
  assert.equal(lastResponse(harness)!.status, 200);
});

test("gateway admin routes: createGatewayAdminRoutes returns a reusable handler", async () => {
  const harness = createHarness();
  const handler = createGatewayAdminRoutes(harness.ctx);
  const url = new URL("/api/admin/backups", "http://localhost");
  const handled = await handler(fakeReq(adminHeaders()), fakeRes(), url, "GET");
  assert.equal(handled, true);
  assert.deepEqual(lastResponse(harness), {
    status: 200,
    body: { backups: [BACKUP_SUMMARY] },
  });
});
