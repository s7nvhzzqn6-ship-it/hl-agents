import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { ChannelType, TransportMux } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import { startGateway } from "@hl/gateway";
import { GatewayLink } from "@hl/host";
import {
  CHANNEL_RECORD_KIND,
  ChannelRecordDecoder,
  HostP2PCoordinator,
  LoopbackPeerFactory,
  decodeResponseRecord,
  type ChannelRecord,
  type HostPeerFactory,
} from "../../packages/host/src/transport/index.ts";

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

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000,
  label = "condition",
): Promise<T> {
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

function waitOpen(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
  });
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
      if (url.startsWith("/api/ping")) {
        const out = Buffer.from(
          JSON.stringify({
            ok: true,
            method,
            path: url,
            via: req.headers["x-via"] ?? null,
            pong: "from-local-host",
          }),
          "utf8",
        );
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(out.byteLength),
        });
        res.end(out);
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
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

test(
  "Host P2P 集成：真实 Gateway 信令 + GatewayLink + HostP2PCoordinator + 内存 Peer 对，DataChannel 承载本机 HTTP 与 fallback 上报",
  { timeout: 25_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-host-p2p-"));
    const gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
      transportV2: true,
      p2pEnabled: true,
      stunUrls: ["stun:stun.test.example:3478"],
      turnUrls: ["turn:turn.test.example:3478?transport=udp"],
      turnSecret: "turn-secret-for-tests",
      p2pTurnTtlSeconds: 300,
      hostHeartbeatTimeoutMs: 10_000,
    });
    let local: LocalHostServer | undefined;
    let link: GatewayLink | undefined;
    let coordinator: HostP2PCoordinator | undefined;
    const loopback = new LoopbackPeerFactory();
    let tunnelWs: WebSocket | undefined;
    try {
      const gwBase = gateway.url.replace(/\/$/, "");
      const gwWs = gwBase.replace(/^http/, "ws");

      const login = await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "admin", password: "admin-pass" },
      });
      assert.equal(login.status, 200);
      const cookie = cookieOf(login.res);
      const userId = login.body.user.id as string;

      const hostId = "p2p-e2e-pc";
      const registered = await api(gwBase, "POST", "/api/hosts", {
        cookie,
        body: { id: hostId, name: "P2P E2E PC", platform: "win32" },
      });
      assert.equal(registered.status, 201);
      const hostSecret = registered.body.hostSecret as string;
      const hostHeaders = { "x-host-id": hostId, "x-host-secret": hostSecret };

      local = await startLocalHostServer();

      // First session uses the real loopback peer pair; later sessions simulate
      // an unavailable WebRTC stack (factory throws) so the Host reports fallback.
      let createdPeers = 0;
      const peerFactory: HostPeerFactory = {
        async createPeer(options) {
          createdPeers += 1;
          if (createdPeers === 1) return loopback.createPeer(options);
          throw new Error("e2e simulated peer factory failure");
        },
      };

      const coordinatorStates: Array<{ sessionId: string; state: string; reason?: string }> = [];
      coordinator = new HostP2PCoordinator({
        gatewayUrl: gwBase,
        hostId,
        hostSecret,
        localPort: local.port,
        peerFactory,
        onState: (event) => coordinatorStates.push(event),
      });

      link = new GatewayLink({
        url: gwBase,
        hostId,
        hostSecret,
        heartbeatMs: 2000,
        reconnectMs: 100,
        onEvent: (event) => {
          if (
            event.type === "p2p.session" ||
            event.type === "p2p.signal" ||
            event.type === "p2p.session.state"
          ) {
            void coordinator!.handleHostEvent(event);
          }
        },
      });
      link.start();
      await waitFor(() => link!.state === "connected", 5000, "gateway link connected");

      // A real Host always keeps a relay tunnel alongside GatewayLink; Gateway's
      // hostOnline gate requires a tunnel (v1/v2) plus a fresh heartbeat.
      tunnelWs = new WebSocket(`${gwWs}/api/host/tunnel?transport=v2`, { headers: hostHeaders });
      await waitOpen(tunnelWs);
      tunnelWs.on("error", () => {
        // ignore test teardown socket errors
      });
      tunnelWs.on("message", () => {
        // ignore relay mux frames; only presence matters for this P2P test
      });
      await waitFor(
        async () => {
          const listed = await api(gwBase, "GET", "/api/hosts", { cookie });
          return listed.body.hosts?.find((item: any) => item.id === hostId)?.status === "online";
        },
        5000,
        "host online",
      );

      // ---- Session 1: real signaling through Gateway and both Host components ----
      const created = await api(gwBase, "POST", "/api/transport/p2p/sessions", {
        cookie,
        body: { hostId, deviceId: "e2e-device", scopes: ["http:api"] },
      });
      assert.equal(created.status, 201);
      const sessionId = created.body.session.id as string;
      assert.ok(sessionId.startsWith("p2p_"));
      assert.ok(String(created.body.ticket).startsWith("hl1."));
      assert.equal(created.body.session.hostId, hostId);
      assert.equal(created.body.session.state, "created");

      const pair = await waitFor(() => loopback.getPair(sessionId), 5000, "loopback peer pair created");

      const clientCandidates: unknown[] = [];
      let clientPeerState = "";
      pair.client.onIceCandidate((candidate) => clientCandidates.push(candidate));
      pair.client.onStateChange((state) => {
        clientPeerState = state;
      });
      const offerSdp = await pair.client.createOffer();
      assert.match(offerSdp, /^v=0/);

      const offerResponse = await api(gwBase, "POST", `/api/transport/p2p/sessions/${sessionId}/signal`, {
        cookie,
        body: { kind: "offer", payload: { type: "offer", sdp: offerSdp }, seq: 1 },
      });
      assert.equal(offerResponse.status, 200);
      assert.equal(offerResponse.body.signal.type, "offer");
      assert.equal(offerResponse.body.state, "connecting");

      // Exercise client → Host ICE candidate delivery through Gateway as well.
      await waitFor(() => clientCandidates.length > 0, 3000, "client ICE candidate");
      const candidateResponse = await api(
        gwBase,
        "POST",
        `/api/transport/p2p/sessions/${sessionId}/signal`,
        {
          cookie,
          body: { kind: "ice", payload: clientCandidates[0], seq: 2 },
        },
      );
      assert.equal(candidateResponse.status, 200);
      assert.equal(candidateResponse.body.signal.type, "candidate");

      // Poll the Gateway client queue for the Host answer + Host ICE candidates.
      let answerSdp: string | undefined;
      const hostCandidates: Array<{ candidate?: string }> = [];
      await waitFor(
        async () => {
          const poll = await api(
            gwBase,
            "GET",
            `/api/transport/p2p/sessions/${sessionId}/signal?after=0&participant=client`,
            { cookie },
          );
          assert.equal(poll.status, 200);
          for (const signal of poll.body.events as Array<{ type: string; payload: any }>) {
            if (signal.type === "answer" && !answerSdp) {
              answerSdp = signal.payload?.sdp;
              assert.equal(signal.payload?.type, "answer");
              await pair.client.setRemoteDescription("answer", answerSdp!);
            } else if (signal.type === "candidate") {
              hostCandidates.push(signal.payload);
              await pair.client.addIceCandidate(signal.payload);
            }
          }
          return Boolean(answerSdp) && hostCandidates.length >= 2;
        },
        6000,
        "answer and host ICE candidates from Gateway poll",
      );
      assert.match(answerSdp!, /^v=0/);
      assert.ok(hostCandidates.length >= 2);
      for (const candidate of hostCandidates) {
        assert.match(String(candidate.candidate), /^candidate:/);
      }

      await waitFor(() => clientPeerState === "connected", 5000, "client peer connected");

      // ---- DataChannel → HostTransportSession → local /api/ping ----
      const clientErrors: unknown[] = [];
      const clientMux = new TransportMux({
        role: "client",
        autoFlush: true,
        send: (frame: TransportFrame) => {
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
        method: "GET",
        path: "/api/ping?via=p2p",
        headers: { accept: "application/json", "x-via": "p2p" },
      });
      const decoder = new ChannelRecordDecoder();
      const records: ChannelRecord[] = [];
      let channelClosed = false;
      let channelReset: string | undefined;
      clientMux.on("data", (channel, payload) => {
        if (channel.id !== snapshot.id) return;
        records.push(...decoder.push(payload));
      });
      clientMux.on("close", (channel) => {
        if (channel.id === snapshot.id) channelClosed = true;
      });
      clientMux.on("reset", (channel, reason) => {
        if (channel.id === snapshot.id) channelReset = reason;
      });

      await waitFor(
        () => channelClosed && records.some((record) => record.kind === CHANNEL_RECORD_KIND.Response),
        6000,
        "HTTP response over P2P DataChannel",
      );
      assert.equal(channelReset, undefined);
      assert.deepEqual(clientErrors, []);

      const responseHeads = records
        .filter((record) => record.kind === CHANNEL_RECORD_KIND.Response)
        .map((record) => decodeResponseRecord(record.payload));
      assert.equal(responseHeads.length, 1);
      assert.equal(responseHeads[0]!.status, 200);
      const bodyText = Buffer.concat(
        records
          .filter((record) => record.kind === CHANNEL_RECORD_KIND.Binary)
          .map((record) => Buffer.from(record.payload)),
      ).toString("utf8");
      assert.deepEqual(JSON.parse(bodyText), {
        ok: true,
        method: "GET",
        path: "/api/ping?via=p2p",
        via: "p2p",
        pong: "from-local-host",
      });
      assert.equal(local.requests.length, 1);
      assert.equal(local.requests[0]!.method, "GET");
      assert.equal(local.requests[0]!.url, "/api/ping?via=p2p");
      assert.equal(local.requests[0]!.body, "");

      // Gateway recorded the Host's "connected" report after the DataChannel attached.
      const connectedView = await waitFor(
        () => {
          const view = gateway.transportSignaling?.getSession(sessionId);
          return view?.state === "connected" ? view : undefined;
        },
        5000,
        "gateway session state connected",
      );
      assert.equal(connectedView.userId, userId);
      assert.ok(connectedView.connectedAt);
      assert.ok(
        coordinatorStates.some((event) => event.sessionId === sessionId && event.state === "connected"),
        "coordinator reported connected state",
      );

      // ---- Session 2: peer factory throws → Host reports fallback to Gateway ----
      const second = await api(gwBase, "POST", "/api/transport/p2p/sessions", {
        cookie,
        body: { hostId, deviceId: "e2e-device-fallback", scopes: ["http:api"] },
      });
      assert.equal(second.status, 201);
      const fallbackSessionId = second.body.session.id as string;
      assert.notEqual(fallbackSessionId, sessionId);

      const fallbackView = await waitFor(
        () => {
          const view = gateway.transportSignaling?.getSession(fallbackSessionId);
          return view?.state === "fallback" ? view : undefined;
        },
        5000,
        "gateway session state fallback",
      );
      assert.equal(fallbackView.reason, "peer_factory_failed");
      assert.equal(fallbackView.connectedAt, undefined);
      await waitFor(
        () =>
          coordinatorStates.some(
            (event) =>
              event.sessionId === fallbackSessionId &&
              event.state === "fallback" &&
              event.reason === "peer_factory_failed",
          ),
        3000,
        "coordinator fallback state",
      );
      assert.equal(coordinator.hasActiveSession(fallbackSessionId), false);
      assert.equal(loopback.getPair(fallbackSessionId), undefined);

      // Admin metrics expose the signaling counters observed through real Gateway.
      const metrics = await api(gwBase, "GET", "/api/admin/metrics", { cookie });
      assert.equal(metrics.status, 200);
      assert.equal(metrics.body.transport.v2, true);
      assert.equal(metrics.body.transport.p2p.enabled, true);
      assert.equal(metrics.body.transport.p2p.signaling.created, 2);
      assert.equal(metrics.body.transport.p2p.signaling.connected, 1);
      assert.equal(metrics.body.transport.p2p.signaling.fallback, 1);

      for (const channel of clientMux.channelsSnapshot()) {
        if (channel.id === 0) continue;
        try {
          clientMux.resetChannel(channel.id, "test teardown");
        } catch {
          // ignore
        }
      }
    } finally {
      link?.stop();
      coordinator?.close();
      loopback.close();
      try {
        tunnelWs?.terminate();
      } catch {
        // ignore
      }
      await local?.close();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
