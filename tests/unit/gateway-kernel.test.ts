import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "@hl/contracts";
import {
  composeMiddleware,
  createAccessLogger,
  createLogger,
  createRequestId,
  createRouter,
  GatewayConfigError,
  Lifecycle,
  LifecycleError,
  loadGatewayConfig,
  MetricsRegistry,
  redactAccessPath,
  sendError,
  sendJson,
  serializeLabels,
} from "../../packages/gateway/src/kernel/index.ts";
import type { Middleware, MiddlewareContext, RouteContext } from "../../packages/gateway/src/kernel/index.ts";

class FakeResponse {
  status = 0;
  headers = new Map<string, string | string[]>();
  body = "";
  headersSent = false;
  writableEnded = false;

  setHeader(name: string, value: string | string[]): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }

  writeHead(status: number, headers?: Record<string, string | string[]>): this {
    this.status = status;
    if (headers) {
      for (const [name, value] of Object.entries(headers)) this.headers.set(name.toLowerCase(), value);
    }
    this.headersSent = true;
    return this;
  }

  end(body?: string): this {
    if (typeof body === "string") this.body = body;
    this.writableEnded = true;
    return this;
  }

  json(): unknown {
    return JSON.parse(this.body);
  }
}

test("gateway config: defaults match documented Gateway values", () => {
  const config = loadGatewayConfig({});
  assert.equal(config.version, "0.0.0");
  assert.equal(config.dataDir, path.join(os.homedir(), ".hl", "gateway"));
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.server.port, 2077);
  assert.equal(config.server.publicUrl, undefined);
  assert.equal(config.server.entry.enabled, false);
  assert.equal(config.server.entry.host, "127.0.0.1");
  assert.equal(config.server.entry.port, undefined);
  assert.equal(config.server.entry.publicUrl, undefined);
  assert.equal(config.server.caCert, "/etc/caddy/certs/root.crt");
  assert.equal(config.auth.adminUsername, undefined);
  assert.equal(config.auth.adminPassword, undefined);
  assert.equal(config.storage.mode, "json");
  assert.equal(config.transport.v2, false);
  assert.equal(config.p2p.enabled, false);
  assert.deepEqual(config.p2p.stunUrls, ["stun:stun.l.google.com:19302"]);
  assert.deepEqual(config.p2p.turnUrls, []);
  assert.equal(config.p2p.turnSecret, undefined);
  assert.equal(config.p2p.connectTimeoutMs, 15_000);
  assert.equal(config.limits.dmMaxMessages, 2000);
  assert.equal(config.limits.dailyTrafficLimitMb, 10_000);
  assert.equal(config.limits.userDailyTrafficLimitMb, 0);
  assert.equal(config.limits.maxHostsPerUser, 5);
  assert.equal(config.limits.auditMaxEntries, 2000);
  assert.equal(config.limits.sseReplaySize, 200);
  assert.equal(config.limits.sseReplayTotal, 5000);
  assert.equal(config.limits.botReplyCooldownMs, 0);
  assert.equal(config.limits.botReplyDailyLimit, 0);
  assert.equal(config.limits.maxUploadBytes, 64 * 1024 * 1024);
  assert.equal(config.limits.maxPendingPerHost, 128);
  assert.equal(config.limits.maxPendingPerUser, 64);
  assert.equal(config.limits.maxPendingWsPerHost, 64);
  assert.equal(config.limits.maxPendingWsPerUser, 32);
  assert.equal(config.limits.maxResponseBufferBytes, 8 * 1024 * 1024);
  assert.equal(config.limits.maxWsQueueBytes, 8 * 1024 * 1024);
  assert.equal(config.backup.intervalHours, 24);
  assert.equal(config.backup.keep, 7);
  assert.equal(config.push.vapidSubject, "mailto:hl@localhost");
  assert.equal(config.logging.level, "info");
});

test("gateway config: overrides, lists, booleans and derived entry URL", () => {
  const config = loadGatewayConfig(
    {
      HL_VERSION: "1.2.3",
      HL_GATEWAY_DATA: " /srv/hl-gateway ",
      HL_GATEWAY_PORT: "3077",
      HL_GATEWAY_HOST: "0.0.0.0",
      HL_GATEWAY_PUBLIC_URL: "https://example.com:2025/",
      HL_GATEWAY_ENTRY_PORT: "2078",
      HL_GATEWAY_ENTRY_HOST: "::1",
      HL_GATEWAY_BACKUP_INTERVAL_HOURS: "6",
      HL_GATEWAY_BACKUP_KEEP: "3",
      HL_GATEWAY_DM_MAX_MESSAGES: "100",
      HL_GATEWAY_DAILY_TRAFFIC_LIMIT_MB: "512",
      HL_GATEWAY_USER_DAILY_TRAFFIC_LIMIT_MB: "64",
      HL_GATEWAY_MAX_HOSTS_PER_USER: "9",
      HL_GATEWAY_AUDIT_MAX_ENTRIES: "50",
      HL_GATEWAY_SSE_REPLAY_SIZE: "10",
      HL_GATEWAY_SSE_REPLAY_TOTAL: "20",
      HL_GATEWAY_BOT_REPLY_COOLDOWN_MS: "1500",
      HL_GATEWAY_BOT_REPLY_DAILY_LIMIT: "40",
      HL_GATEWAY_MAX_UPLOAD_BYTES: "1048576",
      HL_GATEWAY_CA_CERT: "/opt/ca/root.crt",
      HL_GATEWAY_MAX_PENDING_PER_HOST: "12",
      HL_GATEWAY_MAX_PENDING_PER_USER: "11",
      HL_GATEWAY_MAX_PENDING_WS_PER_HOST: "10",
      HL_GATEWAY_MAX_PENDING_WS_PER_USER: "9",
      HL_GATEWAY_MAX_RESPONSE_BUFFER_BYTES: "2048",
      HL_GATEWAY_MAX_WS_QUEUE_BYTES: "4096",
      HL_GATEWAY_ADMIN_USER: "root",
      HL_GATEWAY_ADMIN_PASSWORD: "pw",
      HL_GATEWAY_STORAGE: "SQLite",
      HL_GATEWAY_TRANSPORT_V2: "yes",
      HL_GATEWAY_P2P_ENABLED: "on",
      HL_GATEWAY_STUN_URLS: "stun:a.example:3478, stun:b.example:3478",
      HL_GATEWAY_TURN_URLS: "turn:t.example:3478?transport=udp,turns:u.example:5349",
      HL_GATEWAY_TURN_SECRET: "turn-secret",
      HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS: "2500",
      HL_VAPID_SUBJECT: "https://example.com/push",
    },
  );
  assert.equal(config.version, "1.2.3");
  assert.equal(config.dataDir, "/srv/hl-gateway");
  assert.equal(config.server.host, "0.0.0.0");
  assert.equal(config.server.port, 3077);
  assert.equal(config.server.publicUrl, "https://example.com:2025");
  assert.equal(config.server.caCert, "/opt/ca/root.crt");
  assert.equal(config.server.entry.enabled, true);
  assert.equal(config.server.entry.port, 2078);
  assert.equal(config.server.entry.host, "::1");
  assert.equal(config.server.entry.publicUrl, "https://example.com:2026");
  assert.equal(config.auth.adminUsername, "root");
  assert.equal(config.auth.adminPassword, "pw");
  assert.equal(config.storage.mode, "sqlite");
  assert.equal(config.transport.v2, true);
  assert.equal(config.p2p.enabled, true);
  assert.deepEqual(config.p2p.stunUrls, ["stun:a.example:3478", "stun:b.example:3478"]);
  assert.deepEqual(config.p2p.turnUrls, ["turn:t.example:3478?transport=udp", "turns:u.example:5349"]);
  assert.equal(config.p2p.turnSecret, "turn-secret");
  assert.equal(config.p2p.connectTimeoutMs, 2500);
  assert.equal(config.limits.dmMaxMessages, 100);
  assert.equal(config.limits.dailyTrafficLimitMb, 512);
  assert.equal(config.limits.userDailyTrafficLimitMb, 64);
  assert.equal(config.limits.maxHostsPerUser, 9);
  assert.equal(config.limits.auditMaxEntries, 50);
  assert.equal(config.limits.sseReplaySize, 10);
  assert.equal(config.limits.sseReplayTotal, 20);
  assert.equal(config.limits.botReplyCooldownMs, 1500);
  assert.equal(config.limits.botReplyDailyLimit, 40);
  assert.equal(config.limits.maxUploadBytes, 1048576);
  assert.equal(config.limits.maxPendingPerHost, 12);
  assert.equal(config.limits.maxPendingPerUser, 11);
  assert.equal(config.limits.maxPendingWsPerHost, 10);
  assert.equal(config.limits.maxPendingWsPerUser, 9);
  assert.equal(config.limits.maxResponseBufferBytes, 2048);
  assert.equal(config.limits.maxWsQueueBytes, 4096);
  assert.equal(config.backup.intervalHours, 6);
  assert.equal(config.backup.keep, 3);
  assert.equal(config.push.vapidSubject, "https://example.com/push");

  const overridden = loadGatewayConfig(
    { HL_GATEWAY_PUBLIC_URL: "https://ignored.example" },
    { version: "9.9.9", publicUrl: "https://override.example:2025", entryPublicUrl: "https://entry.example/" },
  );
  assert.equal(overridden.version, "9.9.9");
  assert.equal(overridden.server.publicUrl, "https://override.example:2025");
  assert.equal(overridden.server.entry.publicUrl, "https://entry.example");
});

test("gateway config: invalid values fail fast with GatewayConfigError", () => {
  const invalid: Array<[NodeJS.ProcessEnv, RegExp]> = [
    [{ HL_GATEWAY_PORT: "abc" }, /HL_GATEWAY_PORT/],
    [{ HL_GATEWAY_PORT: "0" }, /HL_GATEWAY_PORT/],
    [{ HL_GATEWAY_PORT: "70000" }, /HL_GATEWAY_PORT/],
    [{ HL_GATEWAY_ENTRY_PORT: "-1" }, /HL_GATEWAY_ENTRY_PORT/],
    [{ HL_GATEWAY_PUBLIC_URL: "ftp://example.com" }, /HL_GATEWAY_PUBLIC_URL/],
    [{ HL_GATEWAY_PUBLIC_URL: "not a url" }, /HL_GATEWAY_PUBLIC_URL/],
    [{ HL_GATEWAY_ENTRY_PUBLIC_URL: "javascript:alert(1)" }, /HL_GATEWAY_ENTRY_PUBLIC_URL/],
    [{ HL_GATEWAY_STORAGE: "redis" }, /HL_GATEWAY_STORAGE/],
    [{ HL_GATEWAY_TRANSPORT_V2: "maybe" }, /HL_GATEWAY_TRANSPORT_V2/],
    [{ HL_GATEWAY_P2P_ENABLED: "2" }, /HL_GATEWAY_P2P_ENABLED/],
    [{ HL_GATEWAY_STUN_URLS: "http://stun.example" }, /HL_GATEWAY_STUN_URLS/],
    [{ HL_GATEWAY_TURN_URLS: "turn:t.example, stun:bad.example" }, /HL_GATEWAY_TURN_URLS/],
    [{ HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS: "0" }, /HL_GATEWAY_P2P_CONNECT_TIMEOUT_MS/],
    [{ HL_GATEWAY_BACKUP_KEEP: "0" }, /HL_GATEWAY_BACKUP_KEEP/],
    [{ HL_GATEWAY_BACKUP_INTERVAL_HOURS: "x" }, /HL_GATEWAY_BACKUP_INTERVAL_HOURS/],
    [{ HL_GATEWAY_SSE_REPLAY_SIZE: "10", HL_GATEWAY_SSE_REPLAY_TOTAL: "5" }, /HL_GATEWAY_SSE_REPLAY_TOTAL/],
    [{ HL_GATEWAY_MAX_PENDING_PER_HOST: "0" }, /HL_GATEWAY_MAX_PENDING_PER_HOST/],
    [{ HL_VAPID_SUBJECT: "plain-address" }, /HL_VAPID_SUBJECT/],
    [{ HL_GATEWAY_LOG_LEVEL: "verbose" }, /HL_GATEWAY_LOG_LEVEL/],
  ];
  for (const [env, pattern] of invalid) {
    assert.throws(
      () => loadGatewayConfig(env),
      (error: unknown) => {
        assert.ok(error instanceof GatewayConfigError);
        assert.match(error.message, pattern);
        return true;
      },
      JSON.stringify(env),
    );
  }
});

test("router: matches :params, auth metadata, 405 and 404", () => {
  const router = createRouter();
  router.get("/api/hosts/:id", { auth: "user", name: "host.get" }, () => undefined);
  router.patch("/api/hosts/:id", { auth: "admin" }, () => undefined);
  router.get("/api/hosts/:id/members/:userId", { auth: "host" }, () => undefined);
  router.post("/api/public/ping", () => undefined);

  const match = router.match("GET", "/api/hosts/host-1/members/user%202/?tab=1");
  assert.ok(match);
  assert.equal(match.route.auth, "host");
  assert.equal(match.route.name, undefined);
  assert.deepEqual(match.params, { id: "host-1", userId: "user 2" });

  const getHost = router.resolve("GET", "/api/hosts/host-1");
  assert.equal(getHost.kind, "match");
  if (getHost.kind === "match") {
    assert.deepEqual(getHost.params, { id: "host-1" });
    assert.equal(getHost.route.auth, "user");
    assert.equal(getHost.route.name, "host.get");
  }

  const publicPing = router.resolve("POST", "/api/public/ping");
  assert.equal(publicPing.kind, "match");
  if (publicPing.kind === "match") assert.equal(publicPing.route.auth, "public");

  const methodNotAllowed = router.resolve("DELETE", "/api/hosts/host-1");
  assert.deepEqual(methodNotAllowed, { kind: "method-not-allowed", allowed: ["GET", "PATCH"] });

  assert.deepEqual(router.resolve("GET", "/api/unknown"), { kind: "not-found" });
  assert.equal(router.match("POST", "/api/hosts/host-1"), null);
  assert.deepEqual(router.allowedMethods("/api/hosts/host-1"), ["GET", "PATCH"]);
});

test("router: handle invokes handler with context and sends 404/405/error", async () => {
  const router = createRouter();
  let seen: { params: Record<string, string>; method: string; requestId: string; header?: string } | undefined;
  router.get("/api/hosts/:id", { auth: "user" }, (ctx: RouteContext) => {
    seen = {
      params: ctx.params,
      method: ctx.method,
      requestId: ctx.requestId,
      header: ctx.headers["x-test"] as string | undefined,
    };
    sendJson(ctx.res, 200, { ok: true, id: ctx.params.id }, { requestId: ctx.requestId });
  });
  router.get("/api/fail", () => {
    throw new HttpError(422, "INVALID_INPUT", "bad input");
  });

  const req = (method: string, url: string): IncomingMessage =>
    ({ method, url, headers: { "x-test": "yes" } }) as unknown as IncomingMessage;

  const res1 = new FakeResponse();
  const handled = await router.handle(req("GET", "/api/hosts/h%201?x=1"), res1 as unknown as ServerResponse, {
    requestId: "req-1",
  });
  assert.equal(handled, true);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("x-request-id"), "req-1");
  assert.deepEqual(res1.json(), { ok: true, id: "h 1" });
  assert.deepEqual(seen, { params: { id: "h 1" }, method: "GET", requestId: "req-1", header: "yes" });

  const res2 = new FakeResponse();
  await router.handle(req("DELETE", "/api/hosts/h1"), res2 as unknown as ServerResponse, { requestId: "req-2" });
  assert.equal(res2.status, 405);
  assert.equal(res2.headers.get("allow"), "GET");
  assert.deepEqual(res2.json(), { error: { code: "METHOD_NOT_ALLOWED", message: "请求方法不被允许" } });
  assert.equal(res2.headers.get("x-request-id"), "req-2");

  const res3 = new FakeResponse();
  await router.handle(req("GET", "/missing"), res3 as unknown as ServerResponse, { requestId: "req-3" });
  assert.equal(res3.status, 404);
  assert.deepEqual(res3.json(), { error: { code: "NOT_FOUND", message: "接口不存在" } });

  const res4 = new FakeResponse();
  await router.handle(req("GET", "/api/fail"), res4 as unknown as ServerResponse, { requestId: "req-4" });
  assert.equal(res4.status, 422);
  assert.deepEqual(res4.json(), { error: { code: "INVALID_INPUT", message: "bad input" } });
});

test("middleware: compose preserves order and supports short-circuit", async () => {
  const events: string[] = [];
  const make = (name: string, shortCircuit = false): Middleware => async (_ctx, next) => {
    events.push(`${name}:before`);
    if (shortCircuit) {
      events.push(`${name}:short`);
      return;
    }
    await next();
    events.push(`${name}:after`);
  };
  const pipeline = composeMiddleware([make("a"), make("b"), make("c")]);
  const ctx = { state: {}, params: {}, requestId: "r" } as unknown as MiddlewareContext;
  await pipeline(ctx);
  assert.deepEqual(events, ["a:before", "b:before", "c:before", "c:after", "b:after", "a:after"]);

  const shortEvents: string[] = [];
  const shortPipeline = composeMiddleware([
    async (_ctx, next) => {
      shortEvents.push("first");
      await next();
    },
    async () => {
      shortEvents.push("block");
    },
    async (_ctx, next) => {
      shortEvents.push("never");
      await next();
    },
  ]);
  await shortPipeline(ctx);
  assert.deepEqual(shortEvents, ["first", "block"]);
});

test("observability: request id, structured logger redaction and access log", () => {
  const id1 = createRequestId();
  const id2 = createRequestId();
  assert.equal(typeof id1, "string");
  assert.equal(id1.length, 12);
  assert.notEqual(id1, id2);

  const entries: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    sink: (entry) => entries.push(entry),
    level: "debug",
    fields: { service: "gateway" },
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  });
  logger.info("gateway.test", {
    password: "pw",
    nested: { token: "abc", ok: 1, apiKey: "k" },
    authorization: "Bearer supersecret",
    header: "Bearer another",
  });
  assert.equal(entries.length, 1);
  const first = entries[0]!;
  assert.equal(first.event, "gateway.test");
  assert.equal(first.level, "info");
  assert.equal(first.service, "gateway");
  assert.equal(first.time, "2026-01-02T03:04:05.000Z");
  assert.equal(first.password, "[REDACTED]");
  assert.deepEqual(first.nested, { token: "[REDACTED]", ok: 1, apiKey: "[REDACTED]" });
  assert.equal(first.authorization, "[REDACTED]");
  assert.equal(first.header, "Bearer [REDACTED]");

  // 兼容旧 logger 函数调用方式
  logger({ event: "gateway.access", requestId: "r1", cookie: "hl_gw_session=x" });
  assert.equal(entries.length, 2);
  assert.equal(entries[1]!.event, "gateway.access");
  assert.equal(entries[1]!.cookie, "[REDACTED]");

  // level 过滤
  const debugEntries: Array<Record<string, unknown>> = [];
  const warnLogger = createLogger({ sink: (entry) => debugEntries.push(entry), level: "warn" });
  warnLogger.info("ignored");
  warnLogger.warn("kept");
  assert.equal(debugEntries.length, 1);
  assert.equal(debugEntries[0]!.event, "kept");

  const accessEntries: Array<Record<string, unknown>> = [];
  const accessLogger = createAccessLogger(createLogger({ sink: (entry) => accessEntries.push(entry) }));
  accessLogger({
    requestId: "r2",
    method: "POST",
    path: "/api/friend-invites/top-secret-token/accept",
    status: 200,
    durationMs: 12,
  });
  assert.equal(accessEntries.length, 1);
  assert.equal(accessEntries[0]!.event, "gateway.access");
  assert.equal(accessEntries[0]!.path, "/api/friend-invites/:token/accept");
  assert.equal(redactAccessPath("/api/host-invites/abc/accept"), "/api/host-invites/:token/accept");
  assert.equal(redactAccessPath("/api/hosts"), "/api/hosts");
});

test("metrics: counter/gauge/histogram snapshot with serialized labels", () => {
  assert.equal(serializeLabels(undefined), "");
  assert.equal(serializeLabels({}), "");
  assert.equal(serializeLabels({ z: 2, a: "x\"y" }), '{a="x\\"y",z="2"}');

  const metrics = new MetricsRegistry();
  metrics.increment("http_requests_total", 1, { method: "GET", status: 200 });
  metrics.increment("http_requests_total", 2, { status: 200, method: "GET" });
  metrics.counter("http_requests_total", { method: "POST" }, 3);
  metrics.setGauge("active_connections", 7);
  metrics.setGauge("active_connections", 5, { scope: "entry" });
  metrics.observe("request_duration_ms", 10, { route: "/api/health" });
  metrics.observe("request_duration_ms", 30, { route: "/api/health" });
  metrics.histogram("request_duration_ms", 20, { route: "/api/health" });

  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.counters, {
    'http_requests_total{method="GET",status="200"}': 3,
    'http_requests_total{method="POST"}': 3,
  });
  assert.deepEqual(snapshot.gauges, {
    active_connections: 7,
    'active_connections{scope="entry"}': 5,
  });
  assert.deepEqual(snapshot.histograms['request_duration_ms{route="/api/health"}'], {
    count: 3,
    sum: 60,
    min: 10,
    max: 30,
    avg: 20,
  });
  assert.equal(metrics.getCounter("http_requests_total", { method: "GET", status: 200 }), 3);
  assert.equal(metrics.getGauge("active_connections"), 7);
  assert.equal(metrics.getHistogram("request_duration_ms", { route: "/api/health" })?.count, 3);
  assert.throws(() => metrics.increment("bad", -1), RangeError);
  assert.throws(() => metrics.setGauge("bad", Number.NaN), RangeError);
  metrics.reset();
  assert.deepEqual(metrics.snapshot(), { counters: {}, gauges: {}, histograms: {} });
});

test("lifecycle: starts in order, stops in reverse, exposes readiness", async () => {
  const events: string[] = [];
  const lifecycle = new Lifecycle();
  lifecycle
    .onStart("db", async () => {
      events.push("start:db");
    })
    .onStart("http", () => {
      events.push("start:http");
    })
    .onStart(() => {
      events.push("start:anonymous");
    })
    .onStop("db", () => {
      events.push("stop:db");
    })
    .onStop("http", async () => {
      events.push("stop:http");
    });
  assert.equal(lifecycle.ready, false);
  assert.equal(lifecycle.isReady(), false);
  assert.equal(lifecycle.phase, "idle");
  assert.deepEqual(lifecycle.hookNames(), { start: ["db", "http", "start-1"], stop: ["db", "http"] });
  assert.throws(() => lifecycle.onStart("db", () => undefined), /already registered/);

  await lifecycle.start();
  assert.equal(lifecycle.ready, true);
  assert.equal(lifecycle.isReady(), true);
  assert.equal(lifecycle.phase, "ready");
  assert.deepEqual(events, ["start:db", "start:http", "start:anonymous"]);

  // 幂等 start
  await lifecycle.start();
  assert.deepEqual(events, ["start:db", "start:http", "start:anonymous"]);

  await lifecycle.stop();
  assert.equal(lifecycle.ready, false);
  assert.equal(lifecycle.phase, "stopped");
  // stop 按 onStop 注册顺序的逆序执行：先注册 db，后注册 http → 先停 http，再停 db
  assert.deepEqual(events, ["start:db", "start:http", "start:anonymous", "stop:http", "stop:db"]);

  // 幂等 stop
  await lifecycle.stop();
  assert.equal(events.length, 5);
});

test("lifecycle: isolates hook errors and timeouts, still runs remaining hooks", async () => {
  const events: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
  const lifecycle = new Lifecycle({
    defaultTimeoutMs: 500,
    logger: createLogger({ sink: (entry) => logged.push(entry), level: "debug" }),
  });
  lifecycle
    .onStart("a", () => {
      events.push("start:a");
    })
    .onStart("b", () => {
      events.push("start:b");
      throw new Error("boom");
    })
    .onStop("c", async () => {
      events.push("stop:c");
    })
    .onStop("d", () => {
      events.push("stop:d");
      throw new Error("stop-boom");
    })
    .onStop("e", () => {
      events.push("stop:e");
    });

  await assert.rejects(lifecycle.start(), (error: unknown) => {
    assert.ok(error instanceof LifecycleError);
    assert.equal(error.phase, "start");
    assert.equal(error.failures.length, 1);
    assert.equal(error.failures[0]!.hook, "b");
    return true;
  });
  assert.equal(lifecycle.ready, false);
  assert.equal(lifecycle.phase, "failed");
  assert.deepEqual(events, ["start:a", "start:b"]);
  assert.equal(lifecycle.failures.length, 1);
  assert.equal(logged.some((entry) => entry.event === "gateway.lifecycle.hook_failed"), true);

  await assert.rejects(lifecycle.stop(), (error: unknown) => {
    assert.ok(error instanceof LifecycleError);
    assert.equal(error.phase, "stop");
    assert.equal(error.failures.length, 1);
    assert.equal(error.failures[0]!.hook, "d");
    return true;
  });
  assert.equal(lifecycle.phase, "stopped");
  // 逆序且 d 失败不影响 e 执行
  assert.deepEqual(events, ["start:a", "start:b", "stop:e", "stop:d", "stop:c"]);

  // 超时隔离
  const timeoutEvents: string[] = [];
  const timeoutLifecycle = new Lifecycle();
  timeoutLifecycle
    .onStart(
      "slow",
      () => new Promise<void>(() => {
        // 永不 resolve
      }),
      { timeoutMs: 10 },
    )
    .onStart("after", () => {
      timeoutEvents.push("after");
    });
  await assert.rejects(timeoutLifecycle.start(), (error: unknown) => {
    assert.ok(error instanceof LifecycleError);
    assert.equal(error.failures[0]!.timedOut, true);
    assert.match(String(error.failures[0]!.error), /timed out after 10ms/);
    return true;
  });
  assert.deepEqual(timeoutEvents, ["after"]);
});

test("http errors: sendJson/sendError keep error shape and X-Request-Id", () => {
  const res = new FakeResponse();
  sendJson(res as unknown as ServerResponse, 201, { ok: true }, { requestId: "rid-1", headers: { "X-Custom": "v" } });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-request-id"), "rid-1");
  assert.equal(res.headers.get("x-custom"), "v");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(res.json(), { ok: true });

  const errRes = new FakeResponse();
  sendError(
    errRes as unknown as ServerResponse,
    new HttpError(403, "FORBIDDEN", "no access"),
    { requestId: "rid-2" },
  );
  assert.equal(errRes.status, 403);
  assert.equal(errRes.headers.get("x-request-id"), "rid-2");
  assert.deepEqual(errRes.json(), { error: { code: "FORBIDDEN", message: "no access" } });

  const unknownRes = new FakeResponse();
  sendError(unknownRes as unknown as ServerResponse, new Error("internal detail"), { requestId: "rid-3" });
  assert.equal(unknownRes.status, 500);
  assert.deepEqual(unknownRes.json(), { error: { code: "INTERNAL", message: "Gateway 内部错误" } });
});
