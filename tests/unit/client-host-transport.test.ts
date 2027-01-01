import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { decodeFrame, encodeFrame } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import {
  HostTransportSession as HostSession,
  type HostTransportEvent,
  type TransportCarrier as HostTransportCarrier,
} from "../../packages/host/src/transport/index.ts";
import { HostTransportSession as ClientSession } from "../../packages/client-next/src/core/transport/host-session.ts";
import type { TransportCarrier as ClientTransportCarrier } from "../../packages/client-next/src/core/transport/websocket-carrier.ts";
import type { WsCloseEventLike } from "../../packages/client-next/src/core/transport/types.ts";

// ---------------------------------------------------------------------------
// In-memory paired carrier (real frame encode/decode, async microtask delivery)
// ---------------------------------------------------------------------------

type CloseInfo = { code: number; reason: string; wasClean: boolean };
type CloseListener = (info: CloseInfo) => void;
type FrameListener = (frame: TransportFrame) => void;
type ErrorListener = (error: Error) => void;

class MemoryEndpoint {
  private peerRef: MemoryEndpoint | null = null;
  private closedFlag = false;
  private readonly frameListeners = new Set<FrameListener>();
  private readonly closeListeners = new Set<CloseListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private readonly openListeners = new Set<() => void>();

  setPeer(peer: MemoryEndpoint): void {
    this.peerRef = peer;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  get isClosed(): boolean {
    return this.closedFlag;
  }

  get isOpen(): boolean {
    return !this.closedFlag;
  }

  send(frame: TransportFrame): void {
    if (this.closedFlag) throw new Error("memory carrier is closed");
    const peer = this.peerRef;
    if (!peer) throw new Error("memory carrier has no peer");
    // Exercise the real binary frame codec even on the in-memory path.
    const encoded = encodeFrame(frame);
    const decoded = decodeFrame(encoded);
    queueMicrotask(() => {
      if (peer.closedFlag) return;
      peer.deliverFrame(decoded);
    });
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onOpen(listener: () => void): () => void {
    this.openListeners.add(listener);
    return () => {
      this.openListeners.delete(listener);
    };
  }

  onClose(listener: CloseListener): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  close(code = 1000, reason = ""): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    const peer = this.peerRef;
    if (peer) peer.closedFlag = true;
    const info: CloseInfo = { code, reason, wasClean: true };
    queueMicrotask(() => {
      this.deliverClose(info);
      if (peer) peer.deliverClose(info);
    });
  }

  deliverFrame(frame: TransportFrame): void {
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch (error) {
        this.deliverError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private deliverClose(info: CloseInfo): void {
    for (const listener of [...this.closeListeners]) {
      try {
        listener(info);
      } catch (error) {
        this.deliverError(error instanceof Error ? error : new Error(String(error)));
      }
    }
    this.closeListeners.clear();
  }

  private deliverError(error: Error): void {
    for (const listener of [...this.errorListeners]) {
      try {
        listener(error);
      } catch {
        // ignore
      }
    }
  }
}

function createCarrierPair(): [MemoryEndpoint, MemoryEndpoint] {
  const client = new MemoryEndpoint();
  const host = new MemoryEndpoint();
  client.setPeer(host);
  host.setPeer(client);
  return [client, host];
}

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Fixture: local HTTP/SSE/WS server + Host session <-> Client session
// ---------------------------------------------------------------------------

interface Fixture {
  client: ClientSession;
  host: HostSession;
  events: HostTransportEvent[];
  upstreamClose: Record<string, { code: number; reason: string }>;
  seen: {
    eventsHeaders?: http.IncomingHttpHeaders;
    slowRequests: number;
  };
  slowAborted: Promise<void>;
  releaseStream(): void;
  releaseEvents(): void;
  waitUpstreamClose(path: string): Promise<{ code: number; reason: string }>;
  waitForEvent(predicate: (event: HostTransportEvent) => boolean, label: string): Promise<HostTransportEvent>;
  close(): Promise<void>;
}

async function createFixture(): Promise<Fixture> {
  let releaseStream!: () => void;
  const streamGate = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  let releaseEvents!: () => void;
  const eventsGate = new Promise<void>((resolve) => {
    releaseEvents = resolve;
  });
  let resolveSlowAborted!: () => void;
  const slowAborted = new Promise<void>((resolve) => {
    resolveSlowAborted = resolve;
  });

  const events: HostTransportEvent[] = [];
  const upstreamClose: Record<string, { code: number; reason: string }> = {};
  const seen: Fixture["seen"] = { slowRequests: 0 };
  const wssSockets = new Set<WebSocket>();

  const server = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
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
      seen.eventsHeaders = req.headers;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write("id: 1\ndata: one\n\n");
      // Split the second event across two HTTP chunks to exercise sseParse.
      res.write("id: 2\nevent: split\ndata: hel");
      void eventsGate.then(() => {
        if (res.destroyed || res.writableEnded) return;
        res.write("lo\n\n");
        res.end();
      });
      return;
    }

    if (pathname === "/api/slow") {
      seen.slowRequests += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("started");
      let finished = false;
      const timer = setInterval(() => {
        try {
          if (!res.destroyed && !res.writableEnded) res.write("tick");
        } catch {
          // ignore
        }
      }, 20);
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        resolveSlowAborted();
      };
      res.on("close", finish);
      req.on("aborted", finish);
      return;
    }

    if (pathname === "/api/empty") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/api/head") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "5" });
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  const upstreamWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  upstreamWss.on("connection", (ws, req) => {
    wssSockets.add(ws);
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    ws.on("close", (code: number, reason: Buffer) => {
      wssSockets.delete(ws);
      upstreamClose[pathname] = { code, reason: reason.toString("utf8") };
    });
    if (pathname === "/api/echo-ws") {
      ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (ws.readyState === ws.OPEN) ws.send(data as Buffer, { binary: isBinary });
      });
    } else if (pathname === "/api/close-ws") {
      ws.send("ready");
      setTimeout(() => {
        if (ws.readyState === ws.OPEN) ws.close(4001, "upstream bye");
      }, 10);
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname.startsWith("/api/")) {
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        upstreamWss.emit("connection", ws, req);
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  const host = new HostSession({
    localPort: port,
    hostId: "host-test",
    logger: () => {},
    onEvent: (event) => events.push(event),
  });

  const [clientEndpoint, hostEndpoint] = createCarrierPair();
  host.attachCarrier(hostEndpoint as unknown as HostTransportCarrier);

  const client = new ClientSession(clientEndpoint as unknown as ClientTransportCarrier, {
    kind: "relay",
  });
  await withTimeout(client.connect(), 3000, "client connect");

  const close = async (): Promise<void> => {
    try {
      releaseStream();
      releaseEvents();
    } catch {
      // ignore
    }
    try {
      client.close();
    } catch {
      // ignore
    }
    try {
      host.close();
    } catch {
      // ignore
    }
    for (const ws of [...wssSockets]) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wssSockets.clear();
    try {
      upstreamWss.close();
    } catch {
      // ignore
    }
    try {
      server.closeAllConnections();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  const waitForEvent = async (
    predicate: (event: HostTransportEvent) => boolean,
    label: string,
  ): Promise<HostTransportEvent> => {
    const deadline = Date.now() + 4000;
    for (;;) {
      const found = events.find(predicate);
      if (found) return found;
      if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`);
      await sleep(5);
    }
  };

  const waitUpstreamClose = async (
    path: string,
  ): Promise<{ code: number; reason: string }> => {
    const deadline = Date.now() + 4000;
    for (;;) {
      const info = upstreamClose[path];
      if (info) return info;
      if (Date.now() >= deadline) throw new Error(`timeout waiting for upstream close ${path}`);
      await sleep(5);
    }
  };

  return {
    client,
    host,
    events,
    upstreamClose,
    seen,
    slowAborted,
    releaseStream: () => releaseStream(),
    releaseEvents: () => releaseEvents(),
    waitUpstreamClose,
    waitForEvent,
    close,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("client <-> host transport v2: HTTP request/response streaming", async (t) => {
  const fx = await createFixture();
  t.onTestFinished(() => fx.close());

  // GET echo + header forwarding.
  const getRes = await withTimeout(
    fx.client.request({
      method: "GET",
      path: "/api/echo?x=1",
      headers: { "x-test": "abc" },
    }),
    4000,
    "GET /api/echo",
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers["content-type"], "application/json");
  assert.equal(getRes.headers["x-upstream"], "echo");
  const getBody = JSON.parse(await new Response(getRes.body).text());
  assert.equal(getBody.method, "GET");
  assert.equal(getBody.url, "/api/echo?x=1");
  assert.equal(getBody.bodyBase64, "");
  assert.equal(getBody.headers["x-test"], "abc");

  // POST with string body.
  const postRes = await withTimeout(
    fx.client.request({
      method: "POST",
      path: "/api/echo",
      headers: { "content-type": "text/plain" },
      body: "hello-body",
    }),
    4000,
    "POST /api/echo",
  );
  const postBody = JSON.parse(await new Response(postRes.body).text());
  assert.equal(postBody.method, "POST");
  assert.equal(Buffer.from(postBody.bodyBase64, "base64").toString("utf8"), "hello-body");

  // Large body (> 16 KiB records, split records across mux DATA frames).
  const large = "x".repeat(40_000);
  const largeRes = await withTimeout(
    fx.client.request({ method: "POST", path: "/api/echo", body: large }),
    5000,
    "POST large /api/echo",
  );
  const largeBody = JSON.parse(await new Response(largeRes.body).text());
  assert.equal(Buffer.from(largeBody.bodyBase64, "base64").toString("utf8"), large);

  // Streaming request body (ReadableStream).
  const encoder = new TextEncoder();
  const requestBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("part-1-"));
      setTimeout(() => {
        controller.enqueue(encoder.encode("part-2"));
        controller.close();
      }, 5);
    },
  });
  const streamedReqRes = await withTimeout(
    fx.client.request({ method: "POST", path: "/api/echo", body: requestBody }),
    4000,
    "POST streaming body",
  );
  const streamedReqJson = JSON.parse(await new Response(streamedReqRes.body).text());
  assert.equal(
    Buffer.from(streamedReqJson.bodyBase64, "base64").toString("utf8"),
    "part-1-part-2",
  );

  // Streaming response is incremental: first chunk arrives before gate release.
  const streamRes = await withTimeout(
    fx.client.request({ method: "GET", path: "/api/stream" }),
    4000,
    "GET /api/stream headers",
  );
  const reader = (streamRes.body as ReadableStream<Uint8Array>).getReader();
  const textDecoder = new TextDecoder();
  const firstChunk = await withTimeout(reader.read(), 4000, "stream first chunk");
  assert.equal(firstChunk.done, false);
  assert.equal(textDecoder.decode(firstChunk.value), "chunk-1");
  fx.releaseStream();
  let rest = "";
  for (;;) {
    const next = await withTimeout(reader.read(), 4000, "stream remaining chunk");
    if (next.done) break;
    rest += textDecoder.decode(next.value, { stream: true });
  }
  rest += textDecoder.decode();
  assert.equal(rest, "chunk-2chunk-3");

  // Empty body (204) and HEAD (response head, no body).
  const emptyRes = await withTimeout(
    fx.client.request({ method: "GET", path: "/api/empty" }),
    4000,
    "GET /api/empty",
  );
  assert.equal(emptyRes.status, 204);
  assert.equal(await new Response(emptyRes.body).text(), "");

  const headRes = await withTimeout(
    fx.client.request({ method: "HEAD", path: "/api/head" }),
    4000,
    "HEAD /api/head",
  );
  assert.equal(headRes.status, 200);
  assert.equal(await new Response(headRes.body).text(), "");

  // Path denied by the Host allowlist maps RESET to a TransportError.
  let denied: unknown;
  try {
    await fx.client.request({ method: "GET", path: "/forbidden" });
  } catch (error) {
    denied = error;
  }
  assert.ok(denied && typeof denied === "object");
  assert.equal((denied as { code?: string }).code, "request-failed");
  assert.match(String((denied as { message?: string }).message), /policy_denied/);
});

test("client <-> host transport v2: SSE parsing with Last-Event-ID", async (t) => {
  const fx = await createFixture();
  t.onTestFinished(() => fx.close());

  const iterator = fx.client
    .openSseStream({ path: "/api/events", lastEventId: "5" })
    [Symbol.asyncIterator]();

  const first = await withTimeout(iterator.next(), 4000, "first SSE event");
  assert.equal(first.done, false);
  assert.equal(first.value?.id, "1");
  assert.equal(first.value?.data, "one");
  assert.equal(fx.seen.eventsHeaders?.["last-event-id"], "5");

  fx.releaseEvents();

  const second = await withTimeout(iterator.next(), 4000, "second SSE event");
  assert.equal(second.done, false);
  assert.equal(second.value?.id, "2");
  assert.equal(second.value?.event, "split");
  assert.equal(second.value?.data, "hello");

  const end = await withTimeout(iterator.next(), 4000, "SSE end");
  assert.equal(end.done, true);
});

test("client <-> host transport v2: WebSocket text/binary/large/close", async (t) => {
  const fx = await createFixture();
  t.onTestFinished(() => fx.close());

  const ws = await withTimeout(
    fx.client.openWs({ path: "/api/echo-ws" }),
    4000,
    "open echo ws",
  );
  const messages: Array<string | Uint8Array> = [];
  const messageWaiters: Array<() => void> = [];
  let closeEvent: WsCloseEventLike | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  ws.onmessage = (event) => {
    const data =
      typeof event.data === "string" ? event.data : new Uint8Array(event.data);
    messages.push(data);
    for (const waiter of messageWaiters.splice(0)) waiter();
  };
  ws.onclose = (event) => {
    closeEvent = event;
    resolveClosed();
  };

  const waitForMessages = (count: number, label: string): Promise<void> =>
    withTimeout(
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (messages.length >= count) resolve();
          else messageWaiters.push(check);
        };
        check();
      }),
      4000,
      label,
    );

  ws.send("hello");
  ws.send(new Uint8Array([0, 1, 2, 3, 255]));
  const bigText = "T".repeat(40_000);
  ws.send(bigText);
  const bigBinary = new Uint8Array(40_000);
  for (let i = 0; i < bigBinary.length; i += 1) bigBinary[i] = i % 251;
  ws.send(bigBinary);

  await waitForMessages(4, "echoed ws messages");
  assert.equal(messages[0], "hello");
  assert.deepEqual(Array.from(messages[1] as Uint8Array), [0, 1, 2, 3, 255]);
  assert.equal(messages[2], bigText);
  assert.deepEqual(messages[3] as Uint8Array, bigBinary);

  // Local close sends a CLOSE record so the upstream WS receives code/reason.
  ws.close(4100, "client bye");
  await withTimeout(closed, 4000, "client ws close event");
  assert.equal(closeEvent?.code, 4100);
  assert.equal(closeEvent?.reason, "client bye");
  const upstream = await fx.waitUpstreamClose("/api/echo-ws");
  assert.equal(upstream.code, 4100);
  assert.equal(upstream.reason, "client bye");

  // Upstream-initiated close becomes a CLOSE record -> client close event.
  const ws2 = await withTimeout(
    fx.client.openWs({ path: "/api/close-ws" }),
    4000,
    "open close ws",
  );
  let closeEvent2: WsCloseEventLike | undefined;
  const closed2 = withTimeout(
    new Promise<void>((resolve) => {
      ws2.onclose = (event) => {
        closeEvent2 = event;
        resolve();
      };
    }),
    4000,
    "upstream ws close event",
  );
  await closed2;
  assert.equal(closeEvent2?.code, 4001);
  assert.equal(closeEvent2?.reason, "upstream bye");
});

test("client <-> host transport v2: agent TEXT/BINARY records", async (t) => {
  const fx = await createFixture();
  t.onTestFinished(() => fx.close());

  const agent = await withTimeout(fx.client.openAgent(), 4000, "open agent");
  const replies: Uint8Array[] = [];
  const replyWaiters: Array<() => void> = [];
  agent.onMessage((payload) => {
    replies.push(payload);
    for (const waiter of replyWaiters.splice(0)) waiter();
  });
  const waitForReplies = (count: number, label: string): Promise<void> =>
    withTimeout(
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (replies.length >= count) resolve();
          else replyWaiters.push(check);
        };
        check();
      }),
      4000,
      label,
    );
  const textDecoder = new TextDecoder();

  agent.send(JSON.stringify({ type: "ping" }));
  await waitForReplies(1, "agent pong");
  const pong = JSON.parse(textDecoder.decode(replies[0]));
  assert.equal(pong.type, "pong");
  assert.equal(pong.hostId, "host-test");

  // Binary payload sent as a BINARY record; default Host agent replies with TEXT JSON.
  agent.send(new Uint8Array([1, 2, 3, 4]));
  await waitForReplies(2, "agent binary echo");
  const echo = JSON.parse(textDecoder.decode(replies[1]));
  assert.equal(echo.type, "echo");
  assert.equal(echo.message.type, "binary");
  assert.equal(echo.message.data, Buffer.from([1, 2, 3, 4]).toString("base64"));

  // sendAgent() opens the default agent channel and wraps strings as TEXT records.
  fx.client.sendAgent(JSON.stringify({ type: "ping" }));
  const event = await fx.waitForEvent(
    (item) =>
      item.type === "agent-message" &&
      item.data !== null &&
      typeof item.data === "object" &&
      (item.data as { type?: string }).type === "ping",
    "default agent ping event",
  );
  assert.equal(event.type, "agent-message");
});

test("client <-> host transport v2: abort sends CANCEL and aborts upstream", async (t) => {
  const fx = await createFixture();
  t.onTestFinished(() => fx.close());

  const controller = new AbortController();
  const response = await withTimeout(
    fx.client.request({ method: "GET", path: "/api/slow", signal: controller.signal }),
    4000,
    "slow response head",
  );
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const first = await withTimeout(reader.read(), 4000, "slow first chunk");
  assert.equal(new TextDecoder().decode(first.value), "started");

  controller.abort("test-abort");
  let readError: unknown;
  try {
    await reader.read();
  } catch (error) {
    readError = error;
  }
  assert.ok(readError && typeof readError === "object");
  assert.equal((readError as { code?: string }).code, "aborted");

  await withTimeout(fx.slowAborted, 4000, "upstream slow response closed");
  assert.equal(fx.seen.slowRequests, 1);
});

test("client transport 心跳：对端回 PONG 时保持连接", async () => {
  const [clientEndpoint, hostEndpoint] = createCarrierPair();
  const host = new HostSession({ localPort: 1, hostId: "hb-test", logger: () => {} });
  host.attachCarrier(hostEndpoint as unknown as HostTransportCarrier);
  const client = new ClientSession(clientEndpoint as unknown as ClientTransportCarrier, {
    kind: "relay",
    heartbeatIntervalMs: 20,
    heartbeatTimeoutMs: 25,
  });
  try {
    await withTimeout(client.connect(), 2000, "client connect");
    await sleep(150);
    assert.equal(client.state, "connected");
  } finally {
    client.close();
    host.close();
  }
});

test("client transport 心跳：对端无响应时判定链路失效为 failed", async () => {
  const [clientEndpoint] = createCarrierPair();
  const session = new ClientSession(clientEndpoint as unknown as ClientTransportCarrier, {
    kind: "relay",
    heartbeatIntervalMs: 20,
    heartbeatTimeoutMs: 30,
  });
  const stateNow = (): string => session.state;
  try {
    assert.equal(stateNow(), "connected");
    const deadline = Date.now() + 1500;
    while (stateNow() !== "failed" && Date.now() < deadline) await sleep(5);
    assert.equal(stateNow(), "failed");
    assert.match(session.lastError?.message ?? "", /heartbeat/i);
  } finally {
    session.close();
  }
});
