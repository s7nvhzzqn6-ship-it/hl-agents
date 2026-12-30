import { test } from "vitest";
import assert from "node:assert/strict";
import { ChannelType, TransportMux, decodeFrame, encodeFrame } from "@hl/transport";
import type { ChannelMetadata, ChannelSnapshot, TransportMuxOptions } from "@hl/transport";
import { RelayBridge, TransportRelayHub } from "../../packages/gateway/src/modules/transport/relay-hub.ts";

type MuxOverrides = Partial<Omit<TransportMuxOptions, "send" | "role">>;

function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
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
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout waiting for ${label}`));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Links two muxes with an asynchronous in-memory carrier carrying encoded
 * frames (so frame codec is exercised too).
 */
function linkPair(
  roleA: "client" | "server",
  roleB: "client" | "server",
  config: { a?: MuxOverrides; b?: MuxOverrides } = {},
): { a: TransportMux; b: TransportMux; errors: unknown[] } {
  const queueAB: Uint8Array[] = [];
  const queueBA: Uint8Array[] = [];
  const errors: unknown[] = [];
  let scheduled = false;
  let a!: TransportMux;
  let b!: TransportMux;
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      let guard = 0;
      while ((queueAB.length > 0 || queueBA.length > 0) && guard < 10_000) {
        guard += 1;
        const ab = queueAB.shift();
        if (ab) {
          try {
            b.handleFrame(decodeFrame(ab));
          } catch (error) {
            errors.push(error);
          }
        }
        const ba = queueBA.shift();
        if (ba) {
          try {
            a.handleFrame(decodeFrame(ba));
          } catch (error) {
            errors.push(error);
          }
        }
      }
      if (queueAB.length > 0 || queueBA.length > 0) schedule();
    });
  };
  a = new TransportMux({
    autoFlush: true,
    autoCredit: true,
    ...config.a,
    role: roleA,
    send: (frame) => {
      queueAB.push(encodeFrame(frame));
      schedule();
    },
  });
  b = new TransportMux({
    autoFlush: true,
    autoCredit: true,
    ...config.b,
    role: roleB,
    send: (frame) => {
      queueBA.push(encodeFrame(frame));
      schedule();
    },
  });
  return { a, b, errors };
}

test("RelayBridge：HTTP/WS 通道 data/credit/close/reset/cancel 双向转发与清理", async () => {
  const windowOptions = { initialWindow: 1024, maxWindow: 8192 };
  const clientPair = linkPair("client", "server", { a: windowOptions, b: windowOptions });
  const hostPair = linkPair("client", "server", { a: windowOptions, b: windowOptions });
  const clientPeer = clientPair.a;
  const clientGateway = clientPair.b;
  const hostGateway = hostPair.a;
  const hostPeer = hostPair.b;
  const bridge = new RelayBridge({
    clientMux: clientGateway,
    hostMux: hostGateway,
    hostId: "host-1",
    userId: "user-1",
    maxChannels: 8,
  });

  const hostOpened: Array<{ channel: ChannelSnapshot; metadata?: ChannelMetadata }> = [];
  const hostData = new Map<number, Uint8Array[]>();
  const hostClosed: number[] = [];
  const hostResets: Array<{ id: number; reason?: string }> = [];
  const hostCancels: number[] = [];
  hostPeer.on("open", (channel, metadata) => {
    hostOpened.push({ channel, ...(metadata ? { metadata } : {}) });
  });
  hostPeer.on("data", (channel, payload) => {
    const list = hostData.get(channel.id) ?? [];
    list.push(payload);
    hostData.set(channel.id, list);
  });
  hostPeer.on("close", (channel) => hostClosed.push(channel.id));
  hostPeer.on("reset", (channel, reason) => hostResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) }));
  hostPeer.on("cancel", (channel) => hostCancels.push(channel.id));

  const clientData = new Map<number, Uint8Array[]>();
  const clientClosed: number[] = [];
  const clientResets: Array<{ id: number; reason?: string }> = [];
  const clientCancels: number[] = [];
  clientPeer.on("data", (channel, payload) => {
    const list = clientData.get(channel.id) ?? [];
    list.push(payload);
    clientData.set(channel.id, list);
  });
  clientPeer.on("close", (channel) => clientClosed.push(channel.id));
  clientPeer.on("reset", (channel, reason) => clientResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) }));
  clientPeer.on("cancel", (channel) => clientCancels.push(channel.id));

  // 1) Client opens HTTP channel with metadata → Host receives matching OPEN.
  const httpMetadata = { method: "POST", path: "/api/echo", headers: { "x-test": "1" } };
  const httpChannel = clientPeer.openChannel(ChannelType.Http, httpMetadata);
  await waitFor(() => hostOpened.length === 1, "host open http channel");
  const hostHttp = hostOpened[0]!;
  assert.equal(hostHttp.channel.type, ChannelType.Http);
  assert.deepEqual(hostHttp.metadata, httpMetadata);
  assert.equal(hostHttp.channel.id % 2, 1, "gateway host mux uses client role (odd ids)");
  await waitFor(() => clientPeer.getChannel(httpChannel.id)?.state === "open", "client http channel open");

  // 2) Host response DATA reaches client.
  const response = new TextEncoder().encode("hello-from-host");
  hostPeer.sendData(hostHttp.channel.id, response);
  hostPeer.flush();
  await waitFor(() => concatBytes(clientData.get(httpChannel.id) ?? []).byteLength >= response.byteLength, "client response data");
  assert.deepEqual(concatBytes(clientData.get(httpChannel.id) ?? []), response);

  // 3) Large request DATA respects per-hop credit (small 1 KiB window, 3 KiB body).
  const body = new Uint8Array(3000);
  for (let index = 0; index < body.length; index += 1) body[index] = index % 251;
  clientPeer.sendData(httpChannel.id, body);
  clientPeer.flush();
  await waitFor(() => concatBytes(hostData.get(hostHttp.channel.id) ?? []).byteLength >= body.byteLength, "host request data");
  assert.deepEqual(concatBytes(hostData.get(hostHttp.channel.id) ?? []), body);
  await waitFor(
    () => clientPeer.getChannel(httpChannel.id)?.sendWindow === windowOptions.initialWindow,
    "client send window replenished by CREDIT",
  );

  // 4) Large host→client DATA also flows across credit replenishment.
  const responseBody = new Uint8Array(2600).fill(7);
  hostPeer.sendData(hostHttp.channel.id, responseBody);
  hostPeer.flush();
  const expectedClientBytes = response.byteLength + responseBody.byteLength;
  await waitFor(() => concatBytes(clientData.get(httpChannel.id) ?? []).byteLength >= expectedClientBytes, "client large data");
  const clientAll = concatBytes(clientData.get(httpChannel.id) ?? []);
  assert.deepEqual(clientAll.subarray(response.byteLength), responseBody);
  await waitFor(
    () => hostPeer.getChannel(hostHttp.channel.id)?.sendWindow === windowOptions.initialWindow,
    "host send window replenished by CREDIT",
  );

  const midMetrics = bridge.metrics();
  assert.equal(midMetrics.activeChannels, 1);
  assert.equal(midMetrics.totalChannels, 1);
  assert.equal(midMetrics.bytesIn, body.byteLength);
  assert.equal(midMetrics.bytesOut, response.byteLength + responseBody.byteLength);

  // 5) CLOSE forwarded client → host, mapping cleaned up.
  clientPeer.closeChannel(httpChannel.id);
  await waitFor(() => hostClosed.includes(hostHttp.channel.id), "host receives close");
  assert.equal(bridge.metrics().activeChannels, 0);
  assert.equal(bridge.metrics().closes, 1);

  // 6) RESET forwarded client → host and host → client.
  const resetClient1 = clientPeer.openChannel(ChannelType.Ws, { path: "/api/shell/ws" });
  await waitFor(() => hostOpened.length === 2, "host open reset channel");
  const hostReset1 = hostOpened[1]!;
  clientPeer.resetChannel(resetClient1.id, "client-boom");
  await waitFor(() => hostResets.some((item) => item.id === hostReset1.channel.id), "host receives reset");
  assert.equal(hostResets.find((item) => item.id === hostReset1.channel.id)?.reason, "client-boom");

  const resetClient2 = clientPeer.openChannel(ChannelType.Ws, { path: "/api/shell/ws" });
  await waitFor(() => hostOpened.length === 3, "host open host-reset channel");
  const hostReset2 = hostOpened[2]!;
  hostPeer.resetChannel(hostReset2.channel.id, "host-boom");
  await waitFor(() => clientResets.some((item) => item.id === resetClient2.id), "client receives reset");
  assert.equal(clientResets.find((item) => item.id === resetClient2.id)?.reason, "host-boom");

  // 7) CANCEL forwarded both directions.
  const cancelClient1 = clientPeer.openChannel(ChannelType.Http, { method: "GET", path: "/api/slow" });
  await waitFor(() => hostOpened.length === 4, "host open cancel channel 1");
  const hostCancel1 = hostOpened[3]!;
  clientPeer.cancelChannel(cancelClient1.id);
  await waitFor(() => hostCancels.includes(hostCancel1.channel.id), "host receives cancel");

  const cancelClient2 = clientPeer.openChannel(ChannelType.Http, { method: "GET", path: "/api/slow" });
  await waitFor(() => hostOpened.length === 5, "host open cancel channel 2");
  const hostCancel2 = hostOpened[4]!;
  hostPeer.cancelChannel(hostCancel2.channel.id);
  await waitFor(() => clientCancels.includes(cancelClient2.id), "client receives cancel");

  assert.equal(bridge.metrics().activeChannels, 0);
  assert.equal(bridge.metrics().resets, 2);
  assert.equal(bridge.metrics().cancels, 2);
  assert.deepEqual(clientPair.errors, []);
  assert.deepEqual(hostPair.errors, []);

  bridge.close("test done");
  assert.equal(bridge.closed, true);
});

test("RelayBridge：pending 通道计数与通道上限", async () => {
  // Host mux swallows frames, so its channel stays in "opening" until OPEN_ACK.
  const silentHost = new TransportMux({
    role: "client",
    autoFlush: true,
    autoCredit: true,
    send: () => undefined,
  });
  const clientPair = linkPair("client", "server");
  const bridge = new RelayBridge({
    clientMux: clientPair.b,
    hostMux: silentHost,
    hostId: "host-pending",
    maxChannels: 2,
  });
  const peerResets: Array<{ id: number; reason?: string }> = [];
  clientPair.a.on("reset", (channel, reason) => peerResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) }));

  clientPair.a.openChannel(ChannelType.Http, { method: "GET", path: "/api/a" });
  await waitFor(() => bridge.metrics().pendingChannels === 1, "pending channel counted");
  assert.equal(bridge.metrics().activeChannels, 1);

  const second = clientPair.a.openChannel(ChannelType.Http, { method: "GET", path: "/api/b" });
  await waitFor(() => bridge.metrics().activeChannels === 2, "second channel mapped");
  await waitFor(() => bridge.metrics().pendingChannels === 2, "two pending channels");

  const third = clientPair.a.openChannel(ChannelType.Http, { method: "GET", path: "/api/c" });
  await waitFor(() => peerResets.some((item) => item.id === third.id), "third channel rejected");
  assert.equal(peerResets.find((item) => item.id === third.id)?.reason, "channel limit exceeded");
  assert.ok(bridge.metrics().rejectedChannels >= 1);
  assert.equal(bridge.metrics().activeChannels, 2);
  assert.notEqual(second.id, third.id);

  bridge.close("done");
});

test("TransportRelayHub：Host v2 注册、桥接、通道上限、离线与 openSession", async () => {
  const hub = new TransportRelayHub({ maxChannelsPerHost: 1 });
  const hostPair = linkPair("client", "server");
  const hostPeer = hostPair.b;
  const attach = hub.attachHostMux("host-hub", hostPair.a);
  assert.equal(hub.hasV2("host-hub"), true);
  assert.equal(hub.stats().connectedHosts, 1);

  const hostOpened: Array<{ channel: ChannelSnapshot; metadata?: ChannelMetadata }> = [];
  const hostData: Uint8Array[] = [];
  hostPeer.on("open", (channel, metadata) => hostOpened.push({ channel, ...(metadata ? { metadata } : {}) }));
  hostPeer.on("data", (_channel, payload) => hostData.push(payload));

  const clientPair = linkPair("client", "server");
  const bridge = hub.createClientBridge("host-hub", clientPair.b, {
    userId: "user-1",
    clientConnectionId: "conn-1",
  });
  assert.ok(bridge);
  assert.equal(hub.createClientBridge("missing-host", clientPair.b), null);

  const clientResets: Array<{ id: number; reason?: string }> = [];
  const clientData: Uint8Array[] = [];
  clientPair.a.on("reset", (channel, reason) => clientResets.push({ id: channel.id, ...(reason !== undefined ? { reason } : {}) }));
  clientPair.a.on("data", (_channel, payload) => clientData.push(payload));

  const channel = clientPair.a.openChannel(ChannelType.Http, { method: "GET", path: "/api/one" });
  await waitFor(() => hostOpened.length === 1, "hub host open channel");
  clientPair.a.sendData(channel.id, new TextEncoder().encode("ping"));
  clientPair.a.flush();
  await waitFor(() => hostData.length > 0, "hub forwards client data to host");
  assert.equal(new TextDecoder().decode(concatBytes(hostData)), "ping");

  // Per-host channel cap enforced via hub reservation.
  const capped = clientPair.a.openChannel(ChannelType.Http, { method: "GET", path: "/api/two" });
  await waitFor(() => clientResets.some((item) => item.id === capped.id), "hub rejects over-cap channel");
  assert.equal(clientResets.find((item) => item.id === capped.id)?.reason, "channel limit exceeded");
  assert.equal(bridge.metrics().rejectedChannels, 1);

  hostPeer.sendData(hostOpened[0]!.channel.id, new TextEncoder().encode("pong"));
  hostPeer.flush();
  await waitFor(() => clientData.length > 0, "hub forwards host data to client");
  assert.equal(new TextDecoder().decode(concatBytes(clientData)), "pong");

  const stats = hub.stats();
  assert.equal(stats.connectedHosts, 1);
  assert.equal(stats.clientConnections, 1);
  assert.equal(stats.activeChannels, 1);
  assert.equal(stats.bytesIn, 4);
  assert.equal(stats.bytesOut, 4);
  assert.equal(stats.hosts["host-hub"]?.bridges, 1);
  assert.equal(stats.hosts["host-hub"]?.activeChannels, 1);

  // Host goes offline: client channel is reset, bridge cleaned up, new bridges rejected.
  const clientResetPromise = waitFor(() => clientResets.some((item) => item.id === channel.id), "client channel reset on host offline");
  hub.disconnectHost("host-hub", 4001, "host offline");
  await clientResetPromise;
  assert.equal(hub.hasV2("host-hub"), false);
  assert.equal(bridge.metrics().activeChannels, 0);
  assert.equal(hub.createClientBridge("host-hub", clientPair.b), null);
  assert.equal(hub.openSession("host-hub", { name: "x" }), null);
  assert.equal(hub.stats().connectedHosts, 0);
  assert.equal(hub.stats().activeChannels, 0);

  // openSession on a live host opens an agent channel and forwards data/close.
  const hostPair2 = linkPair("client", "server");
  const hostPeer2 = hostPair2.b;
  const attach2 = hub.attachHostMux("host-session", hostPair2.a);
  const hostSessions: Array<{ channel: ChannelSnapshot; metadata?: ChannelMetadata }> = [];
  const hostSessionData: Uint8Array[] = [];
  const hostSessionClosed: number[] = [];
  hostPeer2.on("open", (ch, metadata) => hostSessions.push({ channel: ch, ...(metadata ? { metadata } : {}) }));
  hostPeer2.on("data", (_ch, payload) => hostSessionData.push(payload));
  hostPeer2.on("close", (ch) => hostSessionClosed.push(ch.id));

  const session = hub.openSession("host-session", { type: "agent", name: "internal" });
  assert.ok(session);
  await waitFor(() => hostSessions.length === 1, "openSession sends OPEN");
  assert.equal(hostSessions[0]!.channel.type, ChannelType.Agent);
  assert.deepEqual(hostSessions[0]!.metadata, { name: "internal" });
  session.send("hello-host");
  await waitFor(() => hostSessionData.length > 0, "openSession sends data");
  assert.equal(new TextDecoder().decode(concatBytes(hostSessionData)), "hello-host");
  const inbound: Uint8Array[] = [];
  session.onData((payload) => inbound.push(payload));
  hostPeer2.sendData(hostSessions[0]!.channel.id, new TextEncoder().encode("hello-session"));
  hostPeer2.flush();
  await waitFor(() => inbound.length > 0, "openSession receives data");
  assert.equal(new TextDecoder().decode(concatBytes(inbound)), "hello-session");
  assert.equal(hub.stats().hosts["host-session"]?.localSessions, 1);
  session.close("done");
  await waitFor(() => session.closed && hostSessionClosed.length === 1, "openSession close forwarded");
  assert.equal(hub.stats().hosts["host-session"]?.localSessions, 0);
  assert.equal(hub.stats().activeChannels, 0);

  attach2.detach();
  attach.detach();
  assert.equal(hub.hasV2("host-session"), false);
  hub.close();
});
