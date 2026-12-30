import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import {
  ChannelType,
  FRAME_HEADER_SIZE,
  FrameType,
  TransportMux,
  encodeFrame,
} from "@hl/transport";
import type { ChannelMetadata, TransportFrame } from "@hl/transport";
import {
  CHANNEL_RECORD_KIND,
  ChannelRecordDecoder,
  HostTransportSession,
  createWebSocketCarrier,
  decodeCloseRecord,
  decodeResponseRecord,
  encodeBinaryRecord,
  encodeCloseRecord,
  encodeEndRecord,
  encodeTextRecord,
} from "../../packages/host/src/transport/index.ts";
import type {
  AgentMessageHandler,
  ChannelRecord,
  HostTransportEvent,
  HostTransportOptions,
  TransportCarrier,
  TransportCarrierCloseInfo,
} from "../../packages/host/src/transport/index.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitUntil(predicate: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stopped = false;
    const deadline = setTimeout(() => {
      if (stopped) return;
      stopped = true;
      reject(new Error(`timeout waiting for ${label}`));
    }, timeoutMs);
    const tick = () => {
      if (stopped) return;
      let ready = false;
      try {
        ready = predicate();
      } catch (error) {
        stopped = true;
        clearTimeout(deadline);
        reject(error);
        return;
      }
      if (ready) {
        stopped = true;
        clearTimeout(deadline);
        resolve();
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

interface ChannelProbe {
  id: number;
  records: ChannelRecord[];
  data: Uint8Array[];
  closed: boolean;
  reset: boolean;
  cancel: boolean;
  reason?: string;
  decodeError?: unknown;
  waitFor(predicate: (probe: ChannelProbe) => boolean, label: string, timeoutMs?: number): Promise<void>;
  binaryBuffer(): Buffer;
  binaryText(): string;
  dispose(): void;
}

function createProbe(mux: TransportMux, id: number): ChannelProbe {
  const waiters: Array<() => void> = [];
  const decoder = new ChannelRecordDecoder();
  const notify = (): void => {
    const current = waiters.splice(0);
    for (const waiter of current) waiter();
  };
  const probe: ChannelProbe = {
    id,
    records: [],
    data: [],
    closed: false,
    reset: false,
    cancel: false,
    waitFor(predicate, label, timeoutMs = 6000) {
      return withTimeout(
        new Promise<void>((resolve) => {
          const check = (): void => {
            if (predicate(probe)) {
              resolve();
              return;
            }
            waiters.push(check);
          };
          check();
        }),
        timeoutMs,
        label,
      );
    },
    binaryBuffer() {
      const parts = probe.records
        .filter((record) => record.kind === CHANNEL_RECORD_KIND.Binary)
        .map((record) => Buffer.from(record.payload));
      return Buffer.concat(parts);
    },
    binaryText() {
      return probe.binaryBuffer().toString("utf8");
    },
    dispose() {
      for (const off of offs) off();
    },
  };
  const offs = [
    mux.on("data", (channel, payload) => {
      if (channel.id !== id) return;
      probe.data.push(payload);
      try {
        const records = decoder.push(payload);
        probe.records.push(...records);
      } catch (error) {
        probe.decodeError = error;
      }
      notify();
    }),
    mux.on("close", (channel) => {
      if (channel.id !== id) return;
      probe.closed = true;
      notify();
    }),
    mux.on("reset", (channel, reason) => {
      if (channel.id !== id) return;
      probe.reset = true;
      probe.reason = reason;
      notify();
    }),
    mux.on("cancel", (channel) => {
      if (channel.id !== id) return;
      probe.cancel = true;
      notify();
    }),
  ];
  return probe;
}

// ---------------------------------------------------------------------------
// Fixture: local HTTP + upstream WS + transport WS server/client pair
// ---------------------------------------------------------------------------

interface FixtureRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

interface UpstreamWsClose {
  path: string;
  code: number;
  reason: string;
}

interface Fixture {
  port: number;
  server: http.Server;
  transportWss: WebSocketServer;
  upstreamWss: WebSocketServer;
  transportSockets: Set<WebSocket>;
  upstreamSockets: Set<WebSocket>;
  session: HostTransportSession;
  clientWs: WebSocket;
  clientCarrier: TransportCarrier;
  clientMux: TransportMux;
  clientErrors: unknown[];
  requests: FixtureRequest[];
  events: HostTransportEvent[];
  upstreamClosed: UpstreamWsClose[];
  releaseStream: () => void;
  releaseEvents: () => void;
  slowClosed: Promise<void>;
  slowState: () => { requests: number; aborted: boolean };
}

async function createFixture(
  options: {
    onAgentMessage?: AgentMessageHandler;
    sessionOptions?: Partial<HostTransportOptions>;
  } = {},
): Promise<Fixture> {
  const requests: FixtureRequest[] = [];
  const events: HostTransportEvent[] = [];
  const clientErrors: unknown[] = [];
  const upstreamClosed: UpstreamWsClose[] = [];
  const transportSockets = new Set<WebSocket>();
  const upstreamSockets = new Set<WebSocket>();

  let releaseStreamResolve!: () => void;
  const streamGate = new Promise<void>((resolve) => {
    releaseStreamResolve = resolve;
  });
  let releaseEventsResolve!: () => void;
  const eventsGate = new Promise<void>((resolve) => {
    releaseEventsResolve = resolve;
  });
  let slowClosedResolve!: () => void;
  const slowClosed = new Promise<void>((resolve) => {
    slowClosedResolve = resolve;
  });
  let slowRequests = 0;
  let slowAborted = false;

  const server = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    requests.push({ method, url, headers: req.headers });
    const pathname = new URL(url, "http://127.0.0.1").pathname;

    if (pathname === "/api/echo") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const payload = {
          method,
          url,
          headers: req.headers,
          bodyBase64: body.toString("base64"),
        };
        const out = Buffer.from(JSON.stringify(payload), "utf8");
        res.writeHead(200, {
          "content-type": "application/json",
          "x-upstream": "echo",
          "content-length": String(out.byteLength),
        });
        res.end(out);
      });
      return;
    }

    if (pathname === "/api/stream") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk-1");
      void streamGate.then(() => {
        if (res.destroyed || res.writableEnded) return;
        res.write("chunk-2");
        res.end("chunk-3");
      });
      return;
    }

    if (pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write("data: one\n\n");
      void eventsGate.then(() => {
        if (res.destroyed || res.writableEnded) return;
        res.write("data: two\n\n");
        res.end();
      });
      return;
    }

    if (pathname === "/api/slow") {
      slowRequests += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("started");
      let finished = false;
      const timer = setInterval(() => {
        try {
          res.write("tick");
        } catch {
          // ignore
        }
      }, 50);
      const onClose = (): void => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        if (!res.writableEnded) slowAborted = true;
        slowClosedResolve();
      };
      res.on("close", onClose);
      req.on("aborted", onClose);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  const upstreamWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const transportWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  upstreamWss.on("connection", (ws, req) => {
    upstreamSockets.add(ws);
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    ws.on("close", (code, reason) => {
      upstreamClosed.push({ path, code, reason: reason.toString("utf8") });
    });
    if (path === "/api/ws-echo") {
      ws.on("message", (data, isBinary) => {
        if (ws.readyState === ws.OPEN) ws.send(data, { binary: isBinary });
      });
    } else if (path === "/api/ws-hold") {
      ws.send("ready");
    } else if (path === "/api/ws-close") {
      ws.send("closing-soon");
      setTimeout(() => {
        if (ws.readyState === ws.OPEN) ws.close(4001, "upstream bye");
      }, 10);
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/transport") {
      transportWss.handleUpgrade(req, socket, head, (ws) => {
        transportWss.emit("connection", ws, req);
      });
      return;
    }
    if (path.startsWith("/api/")) {
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        upstreamWss.emit("connection", ws, req);
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const session = new HostTransportSession({
    localPort: port,
    hostId: "host-test",
    logger: () => {},
    ...(options.sessionOptions ?? {}),
    onAgentMessage: options.onAgentMessage,
    onEvent: (event) => events.push(event),
  });
  transportWss.on("connection", (ws) => {
    transportSockets.add(ws);
    try {
      session.attach(ws);
    } catch {
      try {
        ws.close(1011, "attach failed");
      } catch {
        // ignore
      }
    }
  });

  const clientWs = new WebSocket(`ws://127.0.0.1:${port}/transport`);
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      clientWs.once("open", () => resolve());
      clientWs.once("error", (error) => reject(error));
    }),
    6000,
    "transport client open",
  );
  const clientCarrier = createWebSocketCarrier(clientWs);
  const clientMux = new TransportMux({
    role: "client",
    autoFlush: true,
    send: (frame) => {
      try {
        clientCarrier.send(frame);
      } catch (error) {
        clientErrors.push(error);
      }
    },
  });
  clientCarrier.onFrame((frame) => {
    try {
      clientMux.handleFrame(frame);
    } catch (error) {
      clientErrors.push(error);
    }
  });
  clientCarrier.onError((error) => clientErrors.push(error));

  return {
    port,
    server,
    transportWss,
    upstreamWss,
    transportSockets,
    upstreamSockets,
    session,
    clientWs,
    clientCarrier,
    clientMux,
    clientErrors,
    requests,
    events,
    upstreamClosed,
    releaseStream: () => releaseStreamResolve(),
    releaseEvents: () => releaseEventsResolve(),
    slowClosed,
    slowState: () => ({ requests: slowRequests, aborted: slowAborted }),
  };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  try {
    fixture.releaseStream();
    fixture.releaseEvents();
  } catch {
    // ignore
  }
  try {
    fixture.session.close();
  } catch {
    // ignore
  }
  for (const channel of fixture.clientMux.channelsSnapshot()) {
    if (channel.id === 0) continue;
    try {
      fixture.clientMux.resetChannel(channel.id, "teardown");
    } catch {
      // ignore
    }
  }
  try {
    fixture.clientCarrier.close();
  } catch {
    // ignore
  }
  try {
    fixture.clientWs.terminate();
  } catch {
    // ignore
  }
  for (const ws of fixture.transportSockets) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  for (const ws of fixture.upstreamSockets) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  try {
    fixture.transportWss.close();
  } catch {
    // ignore
  }
  try {
    fixture.upstreamWss.close();
  } catch {
    // ignore
  }
  fixture.server.closeAllConnections?.();
  await new Promise<void>((resolve) => {
    try {
      fixture.server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function withFixture(
  fn: (fixture: Fixture) => Promise<void>,
  options?: Parameters<typeof createFixture>[0],
): Promise<void> {
  const fixture = await createFixture(options);
  try {
    await fn(fixture);
  } finally {
    await closeFixture(fixture);
  }
}

async function openClientChannel(
  fixture: Fixture,
  type: ChannelType,
  metadata?: ChannelMetadata,
): Promise<ChannelProbe> {
  const snapshot = fixture.clientMux.openChannel(type, metadata);
  const probe = createProbe(fixture.clientMux, snapshot.id);
  await waitUntil(
    () =>
      probe.reset ||
      probe.closed ||
      fixture.clientMux.getChannel(snapshot.id)?.state === "open",
    `open ack for ${type} channel ${snapshot.id}`,
  );
  return probe;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("host transport：http GET/POST 往返、头清理与流式响应", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    // GET roundtrip + unsafe header stripping.
    const getProbe = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/api/echo?x=1",
      headers: {
        "x-custom": "yes",
        connection: "x-remove",
        "x-remove": "secret",
        host: "evil.example",
      },
    });
    await getProbe.waitFor((probe) => probe.closed, "http GET close");
    assert.equal(getProbe.reset, false, `unexpected reset: ${getProbe.reason ?? ""}`);
    assert.equal(getProbe.decodeError, undefined);
    const getResponses = getProbe.records
      .filter((record) => record.kind === CHANNEL_RECORD_KIND.Response)
      .map((record) => decodeResponseRecord(record.payload));
    assert.equal(getResponses.length, 1);
    assert.equal(getResponses[0].status, 200);
    assert.equal(getResponses[0].headers["x-upstream"], "echo");
    const getJson = JSON.parse(getProbe.binaryText()) as {
      method: string;
      url: string;
      headers: Record<string, string | string[] | undefined>;
      bodyBase64: string;
    };
    assert.equal(getJson.method, "GET");
    assert.equal(getJson.url, "/api/echo?x=1");
    assert.equal(getJson.headers["x-custom"], "yes");
    assert.equal(getJson.headers["x-remove"], undefined);
    assert.notEqual(getJson.headers["connection"], "x-remove");
    assert.equal(getJson.headers["host"], `127.0.0.1:${fixture.port}`);
    assert.equal(getJson.bodyBase64, "");
    getProbe.dispose();

    // POST roundtrip with a 40 KiB body (split across mux frames and records).
    const body = Buffer.alloc(40 * 1024);
    for (let i = 0; i < body.length; i += 1) body[i] = i % 251;
    const postProbe = await openClientChannel(fixture, ChannelType.Http, {
      method: "POST",
      path: "/api/echo",
      headers: { "content-type": "application/octet-stream" },
    });
    fixture.clientMux.sendData(postProbe.id, encodeBinaryRecord(body.subarray(0, 10 * 1024)));
    fixture.clientMux.sendData(postProbe.id, encodeBinaryRecord(body.subarray(10 * 1024)));
    fixture.clientMux.sendData(postProbe.id, encodeEndRecord());
    await postProbe.waitFor((probe) => probe.closed, "http POST close");
    assert.equal(postProbe.reset, false, `unexpected reset: ${postProbe.reason ?? ""}`);
    const postResponse = decodeResponseRecord(
      postProbe.records.find((record) => record.kind === CHANNEL_RECORD_KIND.Response)!.payload,
    );
    assert.equal(postResponse.status, 200);
    const postJson = JSON.parse(postProbe.binaryText()) as {
      method: string;
      headers: Record<string, string | string[] | undefined>;
      bodyBase64: string;
    };
    assert.equal(postJson.method, "POST");
    assert.equal(postJson.headers["content-type"], "application/octet-stream");
    assert.equal(postJson.bodyBase64, body.toString("base64"));
    postProbe.dispose();

    // Incremental streaming: chunk-2/chunk-3 only after the gate is released.
    const streamProbe = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/api/stream",
    });
    await streamProbe.waitFor(
      (probe) =>
        probe.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Binary &&
            Buffer.from(record.payload).toString("utf8").includes("chunk-1"),
        ),
      "stream chunk-1",
    );
    assert.equal(streamProbe.closed, false);
    assert.equal(streamProbe.binaryText(), "chunk-1");
    fixture.releaseStream();
    await streamProbe.waitFor((probe) => probe.closed, "stream close");
    assert.equal(streamProbe.binaryText(), "chunk-1chunk-2chunk-3");
    streamProbe.dispose();

    const metrics = fixture.session.metricsSnapshot();
    assert.equal(metrics.channelsOpen, 0);
    assert.ok(metrics.httpRequests >= 3);
    assert.ok(metrics.bytesIn > body.length);
    assert.ok(metrics.bytesOut > 0);
    assert.ok(metrics.framesIn > 0);
    assert.ok(metrics.framesOut > 0);
    assert.equal(metrics.errors, 0);
    assert.equal(fixture.clientErrors.length, 0);
  });
});

test("host transport：sse 增量 flush 与流结束", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    const probe = await openClientChannel(fixture, ChannelType.Sse, {
      method: "GET",
      path: "/api/events",
    });
    await probe.waitFor(
      (p) => p.records.some((record) => record.kind === CHANNEL_RECORD_KIND.Response),
      "sse response head",
    );
    const response = decodeResponseRecord(
      probe.records.find((record) => record.kind === CHANNEL_RECORD_KIND.Response)!.payload,
    );
    assert.equal(response.status, 200);
    assert.match(String(response.headers["content-type"]), /text\/event-stream/);

    await probe.waitFor(
      (p) =>
        p.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Binary &&
            Buffer.from(record.payload).toString("utf8") === "data: one\n\n",
        ),
      "sse first event",
    );
    assert.equal(probe.closed, false);
    assert.equal(probe.binaryText(), "data: one\n\n");

    fixture.releaseEvents();
    await probe.waitFor((p) => p.closed, "sse close");
    assert.equal(probe.binaryText(), "data: one\n\ndata: two\n\n");
    probe.dispose();

    assert.ok(fixture.session.metricsSnapshot().sseStreams >= 1);
    assert.equal(fixture.clientErrors.length, 0);
  });
});

test("host transport：ws 文本/二进制双向、关闭传播与取消", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    // Text + binary echo and client-initiated close.
    const echo = await openClientChannel(fixture, ChannelType.Ws, { path: "/api/ws-echo" });
    fixture.clientMux.sendData(echo.id, encodeTextRecord("hello-ws"));
    await echo.waitFor(
      (probe) =>
        probe.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Text &&
            Buffer.from(record.payload).toString("utf8") === "hello-ws",
        ),
      "ws text echo",
    );
    const binary = Buffer.from([0, 1, 2, 3, 254, 255]);
    fixture.clientMux.sendData(echo.id, encodeBinaryRecord(binary));
    await echo.waitFor(
      (probe) =>
        probe.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Binary &&
            Buffer.compare(Buffer.from(record.payload), binary) === 0,
        ),
      "ws binary echo",
    );
    fixture.clientMux.sendData(echo.id, encodeCloseRecord(1000, "client bye"));
    await echo.waitFor((probe) => probe.closed, "ws echo channel close");
    await waitUntil(
      () => fixture.upstreamClosed.some((entry) => entry.path === "/api/ws-echo"),
      "upstream echo close",
    );
    const echoClose = fixture.upstreamClosed.find((entry) => entry.path === "/api/ws-echo")!;
    assert.equal(echoClose.code, 1000);
    assert.equal(echoClose.reason, "client bye");
    echo.dispose();

    // Upstream-initiated close propagates code/reason and channel close.
    const closing = await openClientChannel(fixture, ChannelType.Ws, { path: "/api/ws-close" });
    await closing.waitFor((probe) => probe.closed, "ws upstream close channel close");
    const closeRecord = closing.records.find(
      (record) => record.kind === CHANNEL_RECORD_KIND.Close,
    );
    assert.ok(closeRecord);
    assert.deepEqual(decodeCloseRecord(closeRecord.payload), {
      code: 4001,
      reason: "upstream bye",
    });
    assert.ok(
      closing.records.some(
        (record) =>
          record.kind === CHANNEL_RECORD_KIND.Text &&
          Buffer.from(record.payload).toString("utf8") === "closing-soon",
      ),
    );
    closing.dispose();

    // Cancellation stops the upstream WebSocket.
    const hold = await openClientChannel(fixture, ChannelType.Ws, { path: "/api/ws-hold" });
    await hold.waitFor(
      (probe) =>
        probe.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Text &&
            Buffer.from(record.payload).toString("utf8") === "ready",
        ),
      "ws hold ready",
    );
    fixture.clientMux.cancelChannel(hold.id, "test_cancel");
    await waitUntil(
      () => fixture.upstreamClosed.some((entry) => entry.path === "/api/ws-hold"),
      "upstream hold close after cancel",
    );
    const holdClose = fixture.upstreamClosed.find((entry) => entry.path === "/api/ws-hold")!;
    assert.equal(holdClose.code, 1000);
    assert.equal(holdClose.reason, "cancel");
    await waitUntil(
      () => fixture.session.metricsSnapshot().channelsOpen === 0,
      "host channels drained after ws cancel",
    );
    hold.dispose();

    assert.ok(fixture.session.metricsSnapshot().wsConnections >= 3);
    assert.equal(fixture.clientErrors.length, 0);
  });
});

test("host transport：取消停止上游 http 请求", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    const probe = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/api/slow",
    });
    await probe.waitFor(
      (p) =>
        p.records.some(
          (record) =>
            record.kind === CHANNEL_RECORD_KIND.Binary &&
            Buffer.from(record.payload).toString("utf8").includes("started"),
        ),
      "slow started",
    );
    assert.equal(fixture.slowState().requests, 1);
    assert.equal(fixture.slowState().aborted, false);

    fixture.clientMux.cancelChannel(probe.id, "test_cancel");
    await withTimeout(fixture.slowClosed, 6000, "upstream slow request aborted");
    assert.equal(fixture.slowState().aborted, true);

    await waitUntil(
      () => fixture.session.metricsSnapshot().channelsOpen === 0,
      "host channel removed after http cancel",
    );
    await waitUntil(
      () => fixture.clientMux.getChannel(probe.id) === undefined,
      "client channel removed after cancel",
    );
    probe.dispose();
    assert.equal(fixture.session.metricsSnapshot().errors, 0);
  });
});

test("host transport：路径白名单拒绝非 /api 路径与绝对 URL", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    const denied = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/not-allowed",
    });
    await denied.waitFor((probe) => probe.reset, "denied reset");
    assert.equal(denied.reason, "policy_denied");
    denied.dispose();

    const absolute = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: `http://127.0.0.1:${fixture.port}/api/echo`,
    });
    await absolute.waitFor((probe) => probe.reset, "absolute url reset");
    assert.equal(absolute.reason, "policy_denied");
    absolute.dispose();

    const traversal = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/api/../secret",
    });
    await traversal.waitFor((probe) => probe.reset, "traversal reset");
    assert.equal(traversal.reason, "policy_denied");
    traversal.dispose();

    const deniedWs = await openClientChannel(fixture, ChannelType.Ws, { path: "/not-api/ws" });
    await deniedWs.waitFor((probe) => probe.reset, "denied ws reset");
    assert.equal(deniedWs.reason, "policy_denied");
    deniedWs.dispose();

    assert.ok(
      !fixture.requests.some(
        (request) => request.url.startsWith("/not-allowed") || request.url.includes("/secret"),
      ),
    );

    // /gateway-api/ is allowed by default, so it reaches the local server (404).
    const gateway = await openClientChannel(fixture, ChannelType.Http, {
      method: "GET",
      path: "/gateway-api/missing",
    });
    await gateway.waitFor((probe) => probe.closed, "gateway-api 404 close");
    assert.equal(gateway.reset, false);
    const response = decodeResponseRecord(
      gateway.records.find((record) => record.kind === CHANNEL_RECORD_KIND.Response)!.payload,
    );
    assert.equal(response.status, 404);
    gateway.dispose();

    assert.ok(fixture.session.metricsSnapshot().errors >= 4);
    assert.equal(fixture.clientErrors.length, 0);
  });
});

test("host transport：agent 默认 PONG 与自定义 handler", { timeout: 15_000 }, async () => {
  await withFixture(async (fixture) => {
    const probe = await openClientChannel(fixture, ChannelType.Agent, { name: "test-agent" });

    fixture.clientMux.sendData(
      probe.id,
      encodeTextRecord(JSON.stringify({ type: "ping", id: 1 })),
    );
    await probe.waitFor(
      (p) => p.records.filter((record) => record.kind === CHANNEL_RECORD_KIND.Text).length >= 1,
      "agent default pong",
    );
    const first = JSON.parse(
      Buffer.from(
        probe.records.find((record) => record.kind === CHANNEL_RECORD_KIND.Text)!.payload,
      ).toString("utf8"),
    ) as Record<string, unknown>;
    assert.equal(first.type, "pong");
    assert.equal(first.hostId, "host-test");

    fixture.session.setAgentMessageHandler((message, context) => {
      const msg = message as Record<string, unknown>;
      if (msg.type === "ask") {
        context.reply({ type: "ack", step: 1 });
        return { type: "result", value: Number(msg.value) * 2 };
      }
      if (msg.type === "async-ping") {
        return Promise.resolve({ type: "async-pong" });
      }
      return undefined;
    });

    fixture.clientMux.sendData(
      probe.id,
      encodeTextRecord(JSON.stringify({ type: "ask", value: 21 })),
    );
    await probe.waitFor(
      (p) => p.records.filter((record) => record.kind === CHANNEL_RECORD_KIND.Text).length >= 3,
      "agent custom replies",
    );
    const texts = probe.records
      .filter((record) => record.kind === CHANNEL_RECORD_KIND.Text)
      .map((record) => JSON.parse(Buffer.from(record.payload).toString("utf8")) as Record<string, unknown>);
    assert.deepEqual(texts[1], { type: "ack", step: 1 });
    assert.deepEqual(texts[2], { type: "result", value: 42 });

    fixture.clientMux.sendData(
      probe.id,
      encodeTextRecord(JSON.stringify({ type: "async-ping" })),
    );
    await probe.waitFor(
      (p) => p.records.filter((record) => record.kind === CHANNEL_RECORD_KIND.Text).length >= 4,
      "agent async reply",
    );
    const textsAfter = probe.records
      .filter((record) => record.kind === CHANNEL_RECORD_KIND.Text)
      .map((record) => JSON.parse(Buffer.from(record.payload).toString("utf8")) as Record<string, unknown>);
    assert.deepEqual(textsAfter[3], { type: "async-pong" });

    const metrics = fixture.session.metricsSnapshot();
    assert.ok(metrics.agentMessages >= 3);
    assert.ok(fixture.events.some((event) => event.type === "agent-message"));
    assert.ok(fixture.events.some((event) => event.type === "channel-open"));
    assert.equal(fixture.clientErrors.length, 0);
    probe.dispose();
  });
});

test("host transport：carrier 忽略文本帧、校验最大帧并关闭", { timeout: 15_000 }, async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  let client: WebSocket | undefined;
  try {
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as AddressInfo).port;
    const accepted = new Promise<WebSocket>((resolve) => {
      wss.once("connection", (ws) => resolve(ws));
    });
    client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve, reject) => {
      client!.once("open", () => resolve());
      client!.once("error", (error) => reject(error));
    });
    const serverWs = await accepted;
    const maxFrameBytes = FRAME_HEADER_SIZE + 32;
    const carrier = createWebSocketCarrier(serverWs, { maxFrameBytes });
    const frames: TransportFrame[] = [];
    const errors: Error[] = [];
    let closeInfo: TransportCarrierCloseInfo | undefined;
    carrier.onFrame((frame) => frames.push(frame));
    carrier.onError((error) => errors.push(error));
    const closed = new Promise<TransportCarrierCloseInfo>((resolve) => {
      carrier.onClose((info) => {
        closeInfo = info;
        resolve(info);
      });
    });

    // Text frames are ignored by default.
    client.send("text-not-allowed");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(frames.length, 0);
    assert.equal(errors.length, 0);

    // Valid binary frame is decoded and delivered.
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const valid = encodeFrame({ type: FrameType.DATA, channelId: 0, payload });
    assert.ok(valid.byteLength <= maxFrameBytes);
    client.send(valid, { binary: true });
    await waitUntil(() => frames.length === 1, "carrier frame");
    assert.equal(frames[0].type, FrameType.DATA);
    assert.deepEqual(frames[0].payload, payload);

    // Oversized binary frame triggers an error and closes with 1009.
    const oversized = encodeFrame({ type: FrameType.DATA, payload: new Uint8Array(40) });
    assert.ok(oversized.byteLength > maxFrameBytes);
    client.send(oversized, { binary: true });
    const info = await withTimeout(closed, 6000, "carrier close after oversized frame");
    assert.equal(info.code, 1009);
    assert.equal(closeInfo?.code, 1009);
    assert.ok(errors.some((error) => error.message.includes("exceeds")));
    assert.throws(() =>
      carrier.send({
        version: 1,
        type: FrameType.DATA,
        flags: 0,
        channelId: 0,
        seq: 0,
        ack: 0,
        payload: new Uint8Array(0),
      }),
    );
  } finally {
    try {
      client?.terminate();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
});
