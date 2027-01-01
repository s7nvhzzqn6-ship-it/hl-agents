import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { ChannelType, TransportMux, decodeFrame, encodeFrame } from "@hl/transport";
import type { ChannelMetadata, TransportFrame } from "@hl/transport";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 6000, label = "condition"): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`waitFor timeout (${label})` + (lastError ? `: ${String(lastError)}` : ""));
}

function openSse(base: string, pathname: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const promise = fetch(base + pathname, { headers, signal: controller.signal }).then((res) => {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    return { res, reader, decoder };
  });
  return { controller, promise };
}

async function readUntil(
  stream: { reader: ReadableStreamDefaultReader<Uint8Array>; decoder: TextDecoder },
  predicate: (text: string) => boolean,
  timeoutMs = 4000,
): Promise<string> {
  let buffer = "";
  while (!predicate(buffer)) {
    const chunk = await Promise.race([
      stream.reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE timeout; buffer=" + buffer)), timeoutMs)),
    ]);
    if (chunk.done) break;
    buffer += stream.decoder.decode(chunk.value, { stream: true });
  }
  return buffer;
}

function eventData(buffer: string, eventType: string): any {
  const block = buffer.split("\n\n").find((part) => part.includes("event: " + eventType));
  assert.ok(block, "missing SSE event " + eventType + " in " + buffer);
  const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(dataLine);
  return JSON.parse(dataLine!.slice(6));
}

function rawBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data.map((item) => rawBuffer(item)));
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data));
}

function wireMux(ws: WebSocket, role: "client" | "server"): TransportMux {
  const mux = new TransportMux({
    role,
    autoFlush: true,
    autoCredit: true,
    send: (frame: TransportFrame) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(Buffer.from(encodeFrame(frame)), { binary: true });
    },
  });
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    try {
      mux.handleFrame(decodeFrame(rawBuffer(data)));
    } catch {
      // ignore malformed frames in test helper
    }
  });
  return mux;
}

function waitOpen(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
  });
}

function wsRejectionStatus(url: string, options: { headers?: Record<string, string> } = {}): Promise<number> {
  return new Promise<number>((resolve) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    const done = (status: number): void => {
      if (settled) return;
      settled = true;
      resolve(status);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    };
    ws.once("unexpected-response", (_req, res) => done(res.statusCode ?? 0));
    ws.once("open", () => done(101));
    ws.once("error", () => done(-1));
  });
}

async function setupAdminAndHost(gateway: RunningGateway, base: string) {
  const login = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
  assert.equal(login.status, 200);
  const cookie = cookieOf(login.res);
  const userId = login.body.user.id as string;
  const host = await api(base, "POST", "/api/hosts", {
    cookie,
    body: { id: "admin-pc", name: "Admin PC", platform: "win32" },
  });
  assert.equal(host.status, 201);
  return { cookie, userId, hostSecret: host.body.hostSecret as string };
}

test("Gateway Transport v2：Host v2 注册、入口 relay 桥接、通道往返与主机离线", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-v2-"));
  const gateway = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    entryPort: 0,
    admin: { username: "admin", password: "admin-pass" },
    transportV2: true,
    p2pEnabled: true,
    stunUrls: ["stun:stun.test.example:3478"],
    turnUrls: ["turn:turn.test.example:3478?transport=udp"],
    turnSecret: "turn-secret-for-tests",
    p2pTurnTtlSeconds: 300,
    hostHeartbeatTimeoutMs: 10_000,
  });
  let hostWs: WebSocket | undefined;
  let clientWs: WebSocket | undefined;
  let hostSseAbort: AbortController | undefined;
  try {
    const gwBase = gateway.url.replace(/\/$/, "");
    const gwWs = gwBase.replace(/^http/, "ws");
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const entryWs = entry.replace(/^http/, "ws");
    const setup = await setupAdminAndHost(gateway, gwBase);
    const hostHeaders = { "x-host-id": "admin-pc", "x-host-secret": setup.hostSecret };

    // Host connects to main server v2 tunnel.
    hostWs = new WebSocket(`${gwWs}/api/host/tunnel?transport=v2`, { headers: hostHeaders });
    await waitOpen(hostWs);
    const hostMux = wireMux(hostWs, "server");
    await waitFor(() => gateway.transportHub?.hasV2("admin-pc") === true, 3000, "hub hasV2");
    await waitFor(async () => {
      const listed = await api(gwBase, "GET", "/api/hosts", { cookie: setup.cookie });
      return listed.body.hosts?.find((item: any) => item.id === "admin-pc")?.status === "online";
    }, 4000, "host online after v2 connect");

    const hostOpened: Array<{ channelId: number; type: string; metadata?: ChannelMetadata }> = [];
    const hostReceived = new Map<number, Uint8Array[]>();
    const hostResets: Array<{ id: number; reason?: string }> = [];
    hostMux.on("open", (channel, metadata) => {
      hostOpened.push({ channelId: channel.id, type: channel.type, ...(metadata ? { metadata } : {}) });
    });
    hostMux.on("data", (channel, payload) => {
      const list = hostReceived.get(channel.id) ?? [];
      list.push(payload);
      hostReceived.set(channel.id, list);
    });
    hostMux.on("reset", (channel, reason) => {
      hostResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) });
    });

    // Client connects to entry /api/transport/relay?transport=v2 with session cookie.
    clientWs = new WebSocket(`${entryWs}/api/transport/relay?transport=v2`, {
      headers: { cookie: setup.cookie },
    });
    await waitOpen(clientWs);
    const clientMux = wireMux(clientWs, "client");
    const clientReceived = new Map<number, Uint8Array[]>();
    const clientResets: Array<{ id: number; reason?: string }> = [];
    clientMux.on("data", (channel, payload) => {
      const list = clientReceived.get(channel.id) ?? [];
      list.push(payload);
      clientReceived.set(channel.id, list);
    });
    clientMux.on("reset", (channel, reason) => {
      clientResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) });
    });

    const concat = (chunks: Uint8Array[] | undefined): Buffer => Buffer.concat((chunks ?? []).map((item) => Buffer.from(item)));

    // HTTP-like channel opens with metadata and round-trips DATA both ways.
    const httpChannel = clientMux.openChannel(ChannelType.Http, {
      method: "GET",
      path: "/api/hello",
      headers: { accept: "application/json" },
    });
    await waitFor(() => hostOpened.length === 1, 3000, "host opened http channel");
    assert.equal(hostOpened[0]!.type, ChannelType.Http);
    assert.deepEqual(hostOpened[0]!.metadata, {
      method: "GET",
      path: "/api/hello",
      headers: { accept: "application/json" },
    });
    const hostHttpId = hostOpened[0]!.channelId;

    clientMux.sendData(httpChannel.id, Buffer.from("request-body"));
    clientMux.flush();
    await waitFor(() => concat(hostReceived.get(hostHttpId)).toString("utf8") === "request-body", 3000, "host got request");

    hostMux.sendData(hostHttpId, Buffer.from("response-body"));
    hostMux.flush();
    await waitFor(() => concat(clientReceived.get(httpChannel.id)).toString("utf8") === "response-body", 3000, "client got response");

    // Concurrent ws channel round-trips and closes.
    const wsChannel = clientMux.openChannel(ChannelType.Ws, { path: "/api/shell/ws" });
    await waitFor(() => hostOpened.length === 2, 3000, "host opened ws channel");
    const hostWsChannelId = hostOpened[1]!.channelId;
    clientMux.sendData(wsChannel.id, Buffer.from("ws-ping"));
    clientMux.flush();
    await waitFor(() => concat(hostReceived.get(hostWsChannelId)).toString("utf8") === "ws-ping", 3000, "host got ws data");
    hostMux.sendData(hostWsChannelId, Buffer.from("ws-pong"));
    hostMux.flush();
    await waitFor(() => concat(clientReceived.get(wsChannel.id)).toString("utf8") === "ws-pong", 3000, "client got ws data");
    clientMux.closeChannel(wsChannel.id);
    clientMux.closeChannel(httpChannel.id);
    await waitFor(() => gateway.transportHub?.stats().activeChannels === 0, 3000, "relay channels cleaned up");

    const relayStats = gateway.transportHub!.stats();
    assert.equal(relayStats.connectedHosts, 1);
    assert.equal(relayStats.clientConnections, 1);
    assert.ok(relayStats.bytesIn >= Buffer.byteLength("request-body") + Buffer.byteLength("ws-ping"));
    assert.ok(relayStats.bytesOut >= Buffer.byteLength("response-body") + Buffer.byteLength("ws-pong"));

    // ---- P2P signaling control plane ----
    const ice = await api(entry, "GET", "/api/transport/p2p/ice", { cookie: setup.cookie });
    assert.equal(ice.status, 200);
    assert.equal(ice.body.ttlSeconds, 300);
    assert.ok(Array.isArray(ice.body.iceServers));
    const stunEntry = ice.body.iceServers.find((item: any) => item.urls?.includes("stun:stun.test.example:3478"));
    assert.ok(stunEntry, "stun entry present");
    const turnEntry = ice.body.iceServers.find((item: any) => item.urls?.some((u: string) => u.startsWith("turn:")));
    assert.ok(turnEntry, "turn entry present");
    assert.match(turnEntry.username, new RegExp(`:${setup.userId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    assert.ok(turnEntry.credential);

    const iceUnauth = await api(entry, "GET", "/api/transport/p2p/ice");
    assert.equal(iceUnauth.status, 401);

    const hostSse = openSse(gwBase, "/api/host/events", hostHeaders);
    hostSseAbort = hostSse.controller;
    const hostStream = await hostSse.promise;
    await hostStream.reader.read();

    const created = await api(entry, "POST", "/api/transport/p2p/sessions", {
      cookie: setup.cookie,
      body: { hostId: "admin-pc", deviceId: "dev-test-1", scopes: ["agent:read", "http:api"] },
    });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.id as string;
    assert.ok(sessionId.startsWith("p2p_"));
    assert.ok(String(created.body.ticket).startsWith("hl1."));
    assert.ok(created.body.expiresAt);
    assert.equal(created.body.session.hostId, "admin-pc");
    assert.deepEqual(created.body.session.scopes, ["agent:read", "http:api"]);
    const verified = gateway.transportTickets?.verify(created.body.ticket, { hostId: "admin-pc" });
    assert.equal(verified?.ok, true, "issued ticket verifies for host");
    if (verified?.ok) {
      assert.equal(verified.claims.userId, setup.userId);
      assert.equal(verified.claims.sessionId, sessionId);
      assert.equal(verified.claims.desktopControl, true);
    }

    // Host SSE receives p2p.session notification.
    const sessionEventBuffer = await readUntil(hostStream, (text) => text.includes("event: p2p.session"));
    const sessionEvent = eventData(sessionEventBuffer, "p2p.session");
    assert.equal(sessionEvent.sessionId, sessionId);
    assert.equal(sessionEvent.hostId, "admin-pc");
    assert.equal(sessionEvent.userId, setup.userId);
    assert.equal(sessionEvent.iceTransportPolicy, "all");
    assert.ok(Array.isArray(sessionEvent.iceServers), "host session event carries iceServers");
    assert.ok(
      sessionEvent.iceServers.some((item: any) =>
        item.urls?.some((u: string) => u.startsWith("turn:")),
      ),
      "host receives TURN credentials to gather srflx/relay candidates",
    );

    // Client offer → host poll + host answer → client poll.
    const offer = await api(entry, "POST", `/api/transport/p2p/sessions/${sessionId}/signal`, {
      cookie: setup.cookie,
      body: { kind: "offer", payload: { sdp: "v=0 offer" }, seq: 1 },
    });
    assert.equal(offer.status, 200);
    assert.equal(offer.body.signal.type, "offer");
    assert.equal(offer.body.state, "connecting");

    const hostPoll = await api(entry, "GET", `/api/transport/p2p/sessions/${sessionId}/signal?after=0&participant=host`, {
      cookie: setup.cookie,
    });
    assert.equal(hostPoll.status, 200);
    assert.equal(hostPoll.body.events.length, 1);
    assert.equal(hostPoll.body.events[0].type, "offer");
    assert.deepEqual(hostPoll.body.events[0].payload, { sdp: "v=0 offer" });

    const clientBeforeAnswer = await api(entry, "GET", `/api/transport/p2p/sessions/${sessionId}/signal?after=0&participant=client`, {
      cookie: setup.cookie,
    });
    assert.equal(clientBeforeAnswer.body.events.length, 0);

    const answer = await api(gwBase, "POST", `/api/host/p2p/sessions/${sessionId}/signal`, {
      headers: hostHeaders,
      body: { kind: "answer", payload: { sdp: "v=0 answer" }, seq: 1 },
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.signal.type, "answer");

    const clientPoll = await api(entry, "GET", `/api/transport/p2p/sessions/${sessionId}/signal?after=0&participant=client`, {
      cookie: setup.cookie,
    });
    assert.equal(clientPoll.body.events.length, 1);
    assert.equal(clientPoll.body.events[0].type, "answer");
    assert.deepEqual(clientPoll.body.events[0].payload, { sdp: "v=0 answer" });

    const report = await api(gwBase, "POST", "/api/host/p2p/report", {
      headers: hostHeaders,
      body: { sessionId, result: "connected", bytesIn: 10, bytesOut: 20 },
    });
    assert.equal(report.status, 200);
    assert.equal(report.body.state, "connected");

    const iceSignal = await api(entry, "POST", `/api/transport/p2p/sessions/${sessionId}/signal`, {
      cookie: setup.cookie,
      body: { kind: "ice", payload: { candidate: "candidate:1 1 udp 1 127.0.0.1 5000 typ host" }, seq: 2 },
    });
    assert.equal(iceSignal.status, 200);
    assert.equal(iceSignal.body.signal.type, "candidate");

    // Second session reports fallback.
    const second = await api(entry, "POST", "/api/transport/p2p/sessions", {
      cookie: setup.cookie,
      body: { hostId: "admin-pc", deviceId: "dev-test-2" },
    });
    assert.equal(second.status, 201);
    const fallback = await api(gwBase, "POST", "/api/host/p2p/report", {
      headers: hostHeaders,
      body: { sessionId: second.body.session.id, result: "fallback", reason: "ice_failed" },
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.state, "fallback");

    // Another user cannot read or signal the session.
    const bobCreated = await api(gwBase, "POST", "/api/auth/users", {
      cookie: setup.cookie,
      body: { username: "bob", password: "bob-pass", role: "member" },
    });
    assert.equal(bobCreated.status, 201);
    const bobLogin = await api(gwBase, "POST", "/api/auth/login", { body: { username: "bob", password: "bob-pass" } });
    const bobCookie = cookieOf(bobLogin.res);
    const bobPoll = await api(entry, "GET", `/api/transport/p2p/sessions/${sessionId}/signal?participant=client`, {
      cookie: bobCookie,
    });
    assert.equal(bobPoll.status, 403);
    const bobPost = await api(entry, "POST", `/api/transport/p2p/sessions/${sessionId}/signal`, {
      cookie: bobCookie,
      body: { kind: "ice", payload: { candidate: "x" } },
    });
    assert.equal(bobPost.status, 403);

    // Host signals wrong host rejected.
    const hostWrong = await api(gwBase, "POST", `/api/host/p2p/sessions/${sessionId}/signal`, {
      headers: { "x-host-id": "admin-pc", "x-host-secret": "wrong" },
      body: { kind: "answer", payload: { sdp: "x" } },
    });
    assert.equal(hostWrong.status, 401);

    // Metrics expose non-breaking transport fields.
    const metrics = await api(gwBase, "GET", "/api/admin/metrics", { cookie: setup.cookie });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.body.transport.v2, true);
    assert.equal(metrics.body.transport.p2p.enabled, true);
    assert.equal(metrics.body.transport.p2p.signaling.created, 2);
    assert.equal(metrics.body.transport.relay.connectedHosts, 1);

    // ---- Host v2 offline: existing client bridge closes/resets; new upgrade rejected ----
    const holdChannel = clientMux.openChannel(ChannelType.Agent, { name: "hold" });
    await waitFor(() => hostOpened.length === 3, 3000, "host opened hold channel");
    const resetPromise = waitFor(
      () => clientResets.find((item) => item.id === holdChannel.id)?.reason,
      3000,
      "client channel reset on host offline",
    );
    const clientClosed = new Promise<number>((resolve) => {
      clientWs!.once("close", (code) => resolve(code));
    });
    hostWs.close();
    const resetReason = await resetPromise;
    assert.match(String(resetReason), /host disconnected|host offline|disconnected/i);
    const closeCode = await clientClosed;
    assert.equal(closeCode, 1011);
    await waitFor(async () => {
      const listed = await api(gwBase, "GET", "/api/hosts", { cookie: setup.cookie });
      return listed.body.hosts?.find((item: any) => item.id === "admin-pc")?.status === "offline";
    }, 4000, "host offline after v2 disconnect");
    assert.equal(gateway.transportHub?.hasV2("admin-pc"), false);

    const rejected = await wsRejectionStatus(`${entryWs}/api/transport/relay?transport=v2`, {
      headers: { cookie: setup.cookie },
    });
    assert.equal(rejected, 503);
  } finally {
    hostSseAbort?.abort();
    try {
      clientWs?.terminate();
    } catch {
      // ignore
    }
    try {
      hostWs?.terminate();
    } catch {
      // ignore
    }
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gateway Transport v2/P2P 默认关闭：返回 P2P_DISABLED 与拒绝 v2 升级", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-v2-disabled-"));
  const gateway = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    entryPort: 0,
    admin: { username: "admin", password: "admin-pass" },
    transportV2: false,
    p2pEnabled: false,
  });
  try {
    const gwBase = gateway.url.replace(/\/$/, "");
    const gwWs = gwBase.replace(/^http/, "ws");
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const setup = await setupAdminAndHost(gateway, gwBase);
    const hostHeaders = { "x-host-id": "admin-pc", "x-host-secret": setup.hostSecret };

    const ice = await api(entry, "GET", "/api/transport/p2p/ice", { cookie: setup.cookie });
    assert.equal(ice.status, 409);
    assert.equal(ice.body.error.code, "P2P_DISABLED");

    const session = await api(entry, "POST", "/api/transport/p2p/sessions", {
      cookie: setup.cookie,
      body: { hostId: "admin-pc", deviceId: "dev" },
    });
    assert.equal(session.status, 409);
    assert.equal(session.body.error.code, "P2P_DISABLED");

    const hostRejected = await wsRejectionStatus(`${gwWs}/api/host/tunnel?transport=v2`, { headers: hostHeaders });
    assert.equal(hostRejected, 503);

    const entryRejected = await wsRejectionStatus(`${entry.replace(/^http/, "ws")}/api/transport/relay?transport=v2`, {
      headers: { cookie: setup.cookie },
    });
    assert.equal(entryRejected, 503);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
