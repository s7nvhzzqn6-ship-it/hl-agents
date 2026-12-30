import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { GatewayHostEvent } from "@hl/contracts";
import { ChannelType, TransportMux } from "@hl/transport";
import {
  CHANNEL_RECORD_KIND,
  ChannelRecordDecoder,
  HostP2PCoordinator,
  LoopbackPeerFactory,
  decodeResponseRecord,
  encodeBinaryRecord,
  encodeEndRecord,
  type ChannelRecord,
} from "../../packages/host/src/transport/index.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await delay(10);
  }
}

interface RecordedSignal {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: {
    from?: unknown;
    type?: unknown;
    payload?: unknown;
    seq?: unknown;
  };
}

interface RecordedReport {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: {
    sessionId?: unknown;
    result?: unknown;
    reason?: unknown;
    bytesIn?: unknown;
    bytesOut?: unknown;
  };
}

interface FakeGateway {
  url: string;
  signals: RecordedSignal[];
  reports: RecordedReport[];
  close: () => Promise<void>;
}

async function startFakeGateway(expected: { hostId: string; hostSecret: string }): Promise<FakeGateway> {
  const signals: RecordedSignal[] = [];
  const reports: RecordedReport[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const path = req.url ?? "/";
      if (
        req.headers["x-host-id"] !== expected.hostId ||
        req.headers["x-host-secret"] !== expected.hostSecret
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "bad host credentials" } }));
        return;
      }
      if (req.method === "POST" && /^\/api\/host\/p2p\/sessions\/[^/]+\/signal$/.test(path)) {
        signals.push({ path, headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && path === "/api/host/p2p/report") {
        reports.push({ path, headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NOT_FOUND" } }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    signals,
    reports,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface LocalHostServer {
  port: number;
  requests: Array<{ method: string; url: string; body: string }>;
  close: () => Promise<void>;
}

async function startLocalHostServer(): Promise<LocalHostServer> {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      requests.push({ method, url, body });
      const out = Buffer.from(
        JSON.stringify({
          method,
          url,
          body,
          header: req.headers["x-via"] ?? null,
        }),
        "utf8",
      );
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(out.byteLength),
      });
      res.end(out);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sessionCreatedEvent(sessionId: string, hostId = "host-1"): GatewayHostEvent {
  return {
    type: "p2p.session",
    sessionId,
    hostId,
    userId: "user-1",
    deviceId: "device-1",
    role: "owner",
    desktopControl: true,
    scopes: ["http"],
    expiresAt: Date.now() + 60_000,
  } as GatewayHostEvent;
}

function signalEvent(input: {
  sessionId: string;
  signalType: string;
  payload: unknown;
  from?: string;
  to?: string;
  hostId?: string;
  seq?: number;
}): GatewayHostEvent {
  return {
    type: "p2p.signal",
    sessionId: input.sessionId,
    hostId: input.hostId ?? "host-1",
    userId: "user-1",
    seq: input.seq ?? 1,
    from: input.from ?? "client",
    to: input.to ?? "host",
    signalType: input.signalType,
    payload: input.payload,
    createdAt: Date.now(),
  } as GatewayHostEvent;
}

function stateEvent(sessionId: string, state: string, reason?: string, hostId = "host-1"): GatewayHostEvent {
  return {
    type: "p2p.session.state",
    sessionId,
    hostId,
    userId: "user-1",
    previousState: "connecting",
    state,
    ...(reason ? { reason } : {}),
    at: Date.now(),
  } as GatewayHostEvent;
}

test("HostP2PCoordinator：offer→answer/候选/connected 上报，DataChannel 承载 HTTP 请求", { timeout: 20_000 }, async () => {
  const gateway = await startFakeGateway({ hostId: "host-1", hostSecret: "secret-1" });
  const local = await startLocalHostServer();
  const factory = new LoopbackPeerFactory();
  const states: Array<{ sessionId: string; state: string; reason?: string }> = [];
  const coordinator = new HostP2PCoordinator({
    gatewayUrl: gateway.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: local.port,
    peerFactory: factory,
    onState: (event) => states.push(event),
  });
  try {
    const sessionId = "p2p_e2e_1";
    await coordinator.handleHostEvent(sessionCreatedEvent(sessionId));
    const pair = factory.getPair(sessionId);
    assert.ok(pair, "expected loopback pair to be created");
    assert.deepEqual(coordinator.activeSessionIds(), [sessionId]);

    const offer = await pair.client.createOffer();
    await coordinator.handleHostEvent(
      signalEvent({
        sessionId,
        signalType: "offer",
        payload: { type: "offer", sdp: offer },
      }),
    );

    await waitFor(
      () =>
        gateway.signals.some((s) => s.body.type === "answer") &&
        gateway.signals.filter((s) => s.body.type === "candidate").length >= 2 &&
        gateway.reports.some((r) => r.body.result === "connected"),
      "answer + candidates + connected report",
    );

    const answer = gateway.signals.find((s) => s.body.type === "answer");
    assert.ok(answer);
    assert.match(answer.path, new RegExp(`/api/host/p2p/sessions/${sessionId}/signal$`));
    assert.equal(answer.headers["x-host-id"], "host-1");
    assert.equal(answer.headers["x-host-secret"], "secret-1");
    assert.equal(answer.body.from, "host");
    assert.equal(answer.body.type, "answer");
    assert.equal(typeof answer.body.seq, "number");
    const answerPayload = answer.body.payload as { type?: string; sdp?: string };
    assert.equal(answerPayload.type, "answer");
    assert.match(String(answerPayload.sdp), /^v=0/);

    const candidates = gateway.signals.filter((s) => s.body.type === "candidate");
    assert.ok(candidates.length >= 2);
    const seqs = gateway.signals.map((s) => s.body.seq as number);
    assert.ok(seqs.every((seq) => typeof seq === "number" && seq > 0));
    for (let i = 1; i < seqs.length; i += 1) {
      assert.ok(seqs[i]! > seqs[i - 1]!, "host signal seq must strictly increase");
    }
    for (const candidate of candidates) {
      assert.equal(candidate.body.from, "host");
      const payload = candidate.body.payload as { candidate?: string };
      assert.equal(typeof payload.candidate, "string");
      assert.match(String(payload.candidate), /^candidate:/);
    }

    const connectedReport = gateway.reports.find((r) => r.body.result === "connected");
    assert.ok(connectedReport);
    assert.equal(connectedReport.path, "/api/host/p2p/report");
    assert.equal(connectedReport.headers["x-host-id"], "host-1");
    assert.equal(connectedReport.headers["x-host-secret"], "secret-1");
    assert.equal(connectedReport.body.sessionId, sessionId);
    assert.equal(connectedReport.body.result, "connected");
    assert.ok(states.some((entry) => entry.state === "connected"));

    // Client frames over the P2P carrier reach the local Host HTTP server and
    // responses come back through the HostTransportSession.
    const clientErrors: unknown[] = [];
    const clientMux = new TransportMux({
      role: "client",
      autoFlush: true,
      send: (frame) => {
        try {
          pair.clientCarrier.send(frame);
        } catch (error) {
          clientErrors.push(error);
        }
      },
    });
    pair.clientCarrier.onFrame((frame) => {
      try {
        clientMux.handleFrame(frame);
      } catch (error) {
        clientErrors.push(error);
      }
    });

    const snapshot = clientMux.openChannel(ChannelType.Http, {
      method: "POST",
      path: "/api/echo?via=p2p",
      headers: { "content-type": "text/plain", "x-via": "p2p" },
      expectBody: true,
      end: false,
    });
    const decoder = new ChannelRecordDecoder();
    const records: ChannelRecord[] = [];
    let closed = false;
    let resetReason: string | undefined;
    const offs: Array<() => void> = [
      clientMux.on("data", (channel, payload) => {
        if (channel.id !== snapshot.id) return;
        records.push(...decoder.push(payload));
      }),
      clientMux.on("close", (channel) => {
        if (channel.id === snapshot.id) closed = true;
      }),
      clientMux.on("reset", (channel, reason) => {
        if (channel.id === snapshot.id) resetReason = reason;
      }),
    ];

    clientMux.sendData(snapshot.id, encodeBinaryRecord(Buffer.from("hello-over-p2p", "utf8")));
    clientMux.sendData(snapshot.id, encodeEndRecord());

    await waitFor(
      () => closed && records.some((record) => record.kind === CHANNEL_RECORD_KIND.Response),
      "HTTP response over P2P DataChannel",
    );
    assert.equal(resetReason, undefined);
    assert.deepEqual(clientErrors, []);

    const responseRecords = records
      .filter((record) => record.kind === CHANNEL_RECORD_KIND.Response)
      .map((record) => decodeResponseRecord(record.payload));
    assert.equal(responseRecords.length, 1);
    assert.equal(responseRecords[0]!.status, 200);

    const bodyText = Buffer.concat(
      records
        .filter((record) => record.kind === CHANNEL_RECORD_KIND.Binary)
        .map((record) => Buffer.from(record.payload)),
    ).toString("utf8");
    const echo = JSON.parse(bodyText) as {
      method: string;
      url: string;
      body: string;
      header: string | null;
    };
    assert.equal(echo.method, "POST");
    assert.equal(echo.url, "/api/echo?via=p2p");
    assert.equal(echo.body, "hello-over-p2p");
    assert.equal(echo.header, "p2p");
    assert.equal(local.requests.length, 1);
    assert.equal(local.requests[0]!.body, "hello-over-p2p");

    for (const off of offs) off();
    for (const channel of clientMux.channelsSnapshot()) {
      if (channel.id === 0) continue;
      try {
        clientMux.resetChannel(channel.id, "test teardown");
      } catch {
        // ignore
      }
    }
  } finally {
    coordinator.close();
    factory.close();
    await gateway.close();
    await local.close();
  }
});

test("HostP2PCoordinator：无 factory / factory 抛错时上报 fallback 且不崩溃", async () => {
  const gateway = await startFakeGateway({ hostId: "host-1", hostSecret: "secret-1" });
  const local = await startLocalHostServer();
  try {
    const noFactory = new HostP2PCoordinator({
      gatewayUrl: gateway.url,
      hostId: "host-1",
      hostSecret: "secret-1",
      localPort: local.port,
    });
    const states: string[] = [];
    const withStates = new HostP2PCoordinator({
      gatewayUrl: gateway.url,
      hostId: "host-1",
      hostSecret: "secret-1",
      localPort: local.port,
      peerFactory: {
        createPeer: async () => {
          throw new Error("factory boom");
        },
      },
      onState: (event) => states.push(event.state),
    });
    try {
      await noFactory.handleHostEvent(sessionCreatedEvent("p2p_no_factory"));
      await waitFor(
        () =>
          gateway.reports.some(
            (report) =>
              report.body.sessionId === "p2p_no_factory" &&
              report.body.result === "fallback" &&
              report.body.reason === "peer_factory_unavailable",
          ),
        "fallback report without factory",
      );
      assert.deepEqual(noFactory.activeSessionIds(), []);

      await withStates.handleHostEvent(sessionCreatedEvent("p2p_factory_throw"));
      await waitFor(
        () =>
          gateway.reports.some(
            (report) =>
              report.body.sessionId === "p2p_factory_throw" &&
              report.body.result === "fallback" &&
              report.body.reason === "peer_factory_failed",
          ),
        "fallback report when factory throws",
      );
      assert.deepEqual(withStates.activeSessionIds(), []);
      assert.ok(states.includes("fallback"));
      assert.equal(gateway.signals.length, 0);
    } finally {
      noFactory.close();
      withStates.close();
    }
  } finally {
    await gateway.close();
    await local.close();
  }
});

test("HostP2PCoordinator：清理/关闭与 session.state 终态释放 peer + transport", async () => {
  const gateway = await startFakeGateway({ hostId: "host-1", hostSecret: "secret-1" });
  const local = await startLocalHostServer();
  const factory = new LoopbackPeerFactory();
  const coordinator = new HostP2PCoordinator({
    gatewayUrl: gateway.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: local.port,
    peerFactory: factory,
  });
  try {
    const sessionId = "p2p_cleanup_1";
    await coordinator.handleHostEvent(sessionCreatedEvent(sessionId));
    const pair = factory.getPair(sessionId);
    assert.ok(pair);
    let clientCarrierClosed = false;
    pair.clientCarrier.onClose(() => {
      clientCarrierClosed = true;
    });
    const offer = await pair.client.createOffer();
    await coordinator.handleHostEvent(
      signalEvent({
        sessionId,
        signalType: "offer",
        payload: { type: "offer", sdp: offer },
      }),
    );
    await waitFor(
      () => gateway.reports.some((r) => r.body.result === "connected"),
      "connected before state cleanup",
    );

    await coordinator.handleHostEvent(stateEvent(sessionId, "closed", "revoked:host"));
    assert.deepEqual(coordinator.activeSessionIds(), []);
    await waitFor(() => clientCarrierClosed, "peer + carrier closed on terminal state");

    // Additional signals after cleanup must be ignored.
    await coordinator.handleHostEvent(
      signalEvent({
        sessionId,
        signalType: "candidate",
        payload: { candidate: "candidate:late" },
        seq: 2,
      }),
    );
    await delay(60);
    // 并发负载下连接建立阶段的其它异步 signal 可能晚于快照到达；这里只断言“迟到 candidate 不得被转发”
    assert.equal(
      gateway.signals.filter((signal) => JSON.stringify(signal.body).includes("candidate:late")).length,
      0,
    );

    // coordinator.close() closes any remaining active session.
    const secondId = "p2p_cleanup_2";
    await coordinator.handleHostEvent(sessionCreatedEvent(secondId));
    assert.deepEqual(coordinator.activeSessionIds(), [secondId]);
    coordinator.close();
    assert.deepEqual(coordinator.activeSessionIds(), []);
    // Idempotent and ignores events after close.
    coordinator.close();
    await coordinator.handleHostEvent(sessionCreatedEvent("p2p_after_close"));
    assert.deepEqual(coordinator.activeSessionIds(), []);
  } finally {
    coordinator.close();
    factory.close();
    await gateway.close();
    await local.close();
  }
});

test("HostP2PCoordinator：忽略非本机 hostId 与未知 sessionId 的事件", async () => {
  const gateway = await startFakeGateway({ hostId: "host-1", hostSecret: "secret-1" });
  const local = await startLocalHostServer();
  const factory = new LoopbackPeerFactory();
  const coordinator = new HostP2PCoordinator({
    gatewayUrl: gateway.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: local.port,
    peerFactory: factory,
  });
  try {
    await coordinator.handleHostEvent(sessionCreatedEvent("p2p_wrong_host", "other-host"));
    assert.equal(factory.getPair("p2p_wrong_host"), undefined);
    assert.deepEqual(coordinator.activeSessionIds(), []);

    await coordinator.handleHostEvent(
      signalEvent({
        sessionId: "p2p_unknown",
        signalType: "offer",
        payload: { type: "offer", sdp: "v=0\r\n" },
      }),
    );
    await coordinator.handleHostEvent(stateEvent("p2p_unknown", "closed"));
    await coordinator.handleHostEvent(sessionCreatedEvent("p2p_known"));
    const knownPair = factory.getPair("p2p_known");
    assert.ok(knownPair);

    // Wrong hostId on signal/state for a known session is ignored.
    await coordinator.handleHostEvent(
      signalEvent({
        sessionId: "p2p_known",
        hostId: "other-host",
        signalType: "offer",
        payload: { type: "offer", sdp: "v=0\r\n" },
      }),
    );
    await coordinator.handleHostEvent(stateEvent("p2p_known", "closed", undefined, "other-host"));
    assert.deepEqual(coordinator.activeSessionIds(), ["p2p_known"]);
    await delay(30);
    assert.equal(gateway.signals.length, 0);
    assert.equal(gateway.reports.length, 0);
  } finally {
    coordinator.close();
    factory.close();
    await gateway.close();
    await local.close();
  }
});
