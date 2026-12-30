import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { FrameType, TransportMux } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import {
  GatewayTunnelV2,
  buildHostTransportCapability,
  createWebSocketCarrier,
  gatewayTunnelV2Url,
} from "../../packages/host/src/transport/index.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      let ready = false;
      try {
        ready = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (ready) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timeout waiting for ${label}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

interface TestWsServer {
  url: string;
  close: () => Promise<void>;
}

async function listenServer(
  configure: (server: http.Server, wss: WebSocketServer) => void,
): Promise<TestWsServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  configure(server, wss);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function attachServerMux(ws: WebSocket): TransportFrame[] {
  const frames: TransportFrame[] = [];
  const carrier = createWebSocketCarrier(ws);
  const mux = new TransportMux({
    role: "client",
    send: (frame) => {
      try {
        carrier.send(frame);
      } catch {
        // connection closing
      }
    },
  });
  carrier.onFrame((frame) => {
    frames.push(frame);
    try {
      mux.handleFrame(frame);
    } catch {
      // keep test server alive on unexpected frames
    }
  });
  return frames;
}

test("gatewayTunnelV2Url：追加 transport=v2 并切换为 ws/wss", () => {
  assert.equal(
    gatewayTunnelV2Url("https://gateway.example.com/"),
    "wss://gateway.example.com/api/host/tunnel?transport=v2",
  );
  assert.equal(
    gatewayTunnelV2Url("http://127.0.0.1:9999/base/"),
    "ws://127.0.0.1:9999/base/api/host/tunnel?transport=v2",
  );
});

test("buildHostTransportCapability：按开关上报 v1/v2 能力摘要", () => {
  assert.deepEqual(buildHostTransportCapability(false), {
    transport: { versions: [1], p2p: false },
  });
  assert.deepEqual(buildHostTransportCapability(true), {
    transport: { versions: [1, 2], p2p: false },
    channels: ["http", "sse", "ws", "agent"],
  });
});

test("GatewayTunnelV2：连接成功、解析 v2 帧、断线重连并响应会话撤销", async () => {
  const connections: Array<{
    ws: WebSocket;
    url: string;
    hostId: string | undefined;
    secret: string | undefined;
  }> = [];
  const framesByConnection: TransportFrame[][] = [];
  const revoked: string[] = [];
  const server = await listenServer((_server, wss) => {
    wss.on("connection", (ws, req) => {
      connections.push({
        ws,
        url: req.url ?? "",
        hostId: req.headers["x-host-id"] as string | undefined,
        secret: req.headers["x-host-secret"] as string | undefined,
      });
      framesByConnection.push(attachServerMux(ws));
    });
  });
  const statuses: string[] = [];
  const tunnel = new GatewayTunnelV2({
    url: server.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: 65534,
    reconnectMs: 100,
    maxReconnectMs: 200,
    onStatus: (status) => statuses.push(status),
    onSessionRevoked: (userId) => revoked.push(userId),
  });
  try {
    tunnel.start();
    await waitFor(() => tunnel.state === "connected", "first connection");
    assert.equal(connections.length, 1);
    assert.match(connections[0]!.url, /\/api\/host\/tunnel\?transport=v2$/);
    assert.equal(connections[0]!.hostId, "host-1");
    assert.equal(connections[0]!.secret, "secret-1");
    assert.equal(tunnel.unsupported, false);

    // 客户端发送的 HELLO 是合法二进制 v2 帧，可被服务端 TransportMux 解码
    await waitFor(
      () => framesByConnection[0]!.some((frame) => frame.type === FrameType.HELLO),
      "HELLO frame",
    );

    // 文本控制帧 session-revoked 与 v1 语义一致
    connections[0]!.ws.send(JSON.stringify({ type: "session-revoked", userId: "user-1" }));
    await waitFor(() => revoked.includes("user-1"), "session revoked callback");

    // 服务端主动断开：客户端按退避重连
    connections[0]!.ws.close(4002, "gateway restart");
    await waitFor(() => connections.length === 2, "reconnect");
    await waitFor(() => tunnel.state === "connected", "second connection");
    await waitFor(
      () => framesByConnection[1]!.some((frame) => frame.type === FrameType.HELLO),
      "second HELLO frame",
    );
    assert.ok(statuses.includes("connecting"));
    assert.ok(statuses.includes("connected"));
    assert.ok(statuses.includes("reconnecting"));

    tunnel.stop();
    assert.equal(tunnel.state, "stopped");
    await delay(250);
    assert.equal(connections.length, 2);
    assert.equal(tunnel.unsupported, false);
  } finally {
    tunnel.stop();
    await server.close();
  }
});

test("GatewayTunnelV2：握手 401 调用 onAuthRejected 并停止重试", async () => {
  let attempts = 0;
  const server = await listenServer((_server, wss) => {
    wss.options.verifyClient = (_info, callback) => {
      attempts += 1;
      callback(false, 401, "Unauthorized");
    };
  });
  const events: Array<Record<string, unknown>> = [];
  let authRejected = 0;
  let unsupported = 0;
  const tunnel = new GatewayTunnelV2({
    url: server.url,
    hostId: "host-1",
    hostSecret: "bad-secret",
    localPort: 65534,
    reconnectMs: 100,
    maxReconnectMs: 200,
    logger: (event) => events.push(event),
    onAuthRejected: () => {
      authRejected += 1;
    },
    onUnsupported: () => {
      unsupported += 1;
    },
  });
  try {
    tunnel.start();
    await waitFor(() => authRejected === 1, "auth rejected");
    assert.equal(tunnel.state, "stopped");
    assert.equal(tunnel.unsupported, false);
    assert.equal(unsupported, 0);
    assert.ok(
      events.some((event) => event.event === "gateway.tunnel.v2.unexpected_response" && event.status === 401),
    );
    assert.ok(events.some((event) => event.event === "gateway.tunnel.v2.auth_rejected"));
    await delay(250);
    assert.equal(attempts, 1);
  } finally {
    tunnel.stop();
    await server.close();
  }
});

test("GatewayTunnelV2：HTTP 404 触发 onUnsupported 并停止重连", async () => {
  let attempts = 0;
  const server = await listenServer((_server, wss) => {
    wss.options.verifyClient = (_info, callback) => {
      attempts += 1;
      callback(false, 404, "Not Found");
    };
  });
  const events: Array<Record<string, unknown>> = [];
  const unsupportedCalls: Array<{ reason: string; status?: number; code?: number }> = [];
  const tunnel = new GatewayTunnelV2({
    url: server.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: 65534,
    reconnectMs: 100,
    maxReconnectMs: 200,
    logger: (event) => events.push(event),
    onUnsupported: (info) => unsupportedCalls.push(info),
  });
  try {
    tunnel.start();
    await waitFor(() => unsupportedCalls.length === 1, "unsupported callback");
    assert.equal(unsupportedCalls[0]!.status, 404);
    assert.equal(tunnel.unsupported, true);
    assert.equal(tunnel.state, "stopped");
    assert.ok(
      events.some((event) => event.event === "gateway.tunnel.v2.unsupported" && event.status === 404),
    );
    await delay(250);
    assert.equal(attempts, 1);
  } finally {
    tunnel.stop();
    await server.close();
  }
});

test("GatewayTunnelV2：不支持关闭码触发 onUnsupported", async () => {
  let connections = 0;
  const server = await listenServer((_server, wss) => {
    wss.on("connection", (ws) => {
      connections += 1;
      ws.close(4004, "v2 unsupported");
    });
  });
  const unsupportedCalls: Array<{ reason: string; status?: number; code?: number }> = [];
  const tunnel = new GatewayTunnelV2({
    url: server.url,
    hostId: "host-1",
    hostSecret: "secret-1",
    localPort: 65534,
    reconnectMs: 100,
    maxReconnectMs: 200,
    onUnsupported: (info) => unsupportedCalls.push(info),
  });
  try {
    tunnel.start();
    await waitFor(() => unsupportedCalls.length === 1, "unsupported close callback");
    assert.equal(unsupportedCalls[0]!.code, 4004);
    assert.equal(tunnel.unsupported, true);
    assert.equal(tunnel.state, "stopped");
    await delay(250);
    assert.equal(connections, 1);
  } finally {
    tunnel.stop();
    await server.close();
  }
});
