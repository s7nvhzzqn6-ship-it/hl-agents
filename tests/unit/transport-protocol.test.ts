import { test } from "vitest";
import assert from "node:assert/strict";
import {
  ChannelType,
  FRAME_HEADER_SIZE,
  FrameType,
  MAX_FRAME_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  TransportFrameError,
  TransportMux,
  TransportMuxError,
  channelPriority,
  channelPriorityRank,
  decodeCreditPayload,
  decodeFrame,
  encodeCreditPayload,
  encodeFrame,
  validateFrame,
} from "../../packages/transport/src/index.ts";
import type { TransportFrame, TransportMuxOptions } from "../../packages/transport/src/index.ts";

type MuxOverrides = Partial<Omit<TransportMuxOptions, "send" | "role">>;

function createLoopback(config: { a?: MuxOverrides; b?: MuxOverrides } = {}): {
  a: TransportMux;
  b: TransportMux;
  framesAToB: TransportFrame[];
  framesBToA: TransportFrame[];
} {
  const framesAToB: TransportFrame[] = [];
  const framesBToA: TransportFrame[] = [];
  let a!: TransportMux;
  let b!: TransportMux;
  a = new TransportMux({
    role: "client",
    ...config.a,
    send: (frame) => {
      framesAToB.push(frame);
      b.handleFrame(frame);
    },
  });
  b = new TransportMux({
    role: "server",
    ...config.b,
    send: (frame) => {
      framesBToA.push(frame);
      a.handleFrame(frame);
    },
  });
  return { a, b, framesAToB, framesBToA };
}

test("frame：编码/解码往返保持所有字段与 payload", () => {
  const payload = new TextEncoder().encode("hello-transport");
  const encoded = encodeFrame({
    type: FrameType.DATA,
    flags: 0x1234,
    channelId: 0x01020304,
    seq: 0xdeadbeef,
    ack: 42,
    payload,
  });
  assert.equal(encoded.byteLength, FRAME_HEADER_SIZE + payload.byteLength);
  assert.equal(encoded[0], PROTOCOL_VERSION);
  assert.equal(encoded[1], FrameType.DATA);
  // Header is big-endian (network byte order).
  assert.deepEqual([...encoded.subarray(2, 20)], [
    0x12, 0x34,
    0x01, 0x02, 0x03, 0x04,
    0xde, 0xad, 0xbe, 0xef,
    0x00, 0x00, 0x00, 0x2a,
    0x00, 0x00, 0x00, payload.byteLength,
  ]);

  const decoded = decodeFrame(encoded);
  assert.equal(decoded.version, PROTOCOL_VERSION);
  assert.equal(decoded.type, FrameType.DATA);
  assert.equal(decoded.flags, 0x1234);
  assert.equal(decoded.channelId, 0x01020304);
  assert.equal(decoded.seq, 0xdeadbeef);
  assert.equal(decoded.ack, 42);
  assert.deepEqual(decoded.payload, new Uint8Array(payload));
  validateFrame(decoded);

  // Omitted scalar fields use defaults.
  const minimal = decodeFrame(encodeFrame({ type: FrameType.PING }));
  assert.equal(minimal.version, PROTOCOL_VERSION);
  assert.equal(minimal.type, FrameType.PING);
  assert.equal(minimal.flags, 0);
  assert.equal(minimal.channelId, 0);
  assert.equal(minimal.seq, 0);
  assert.equal(minimal.ack, 0);
  assert.equal(minimal.payload.byteLength, 0);

  // Node Buffer input is accepted; decoded payload is a detached copy.
  const nodeBuffer = Buffer.from(encoded);
  const fromBuffer = decodeFrame(nodeBuffer);
  assert.deepEqual(fromBuffer, decoded);
  nodeBuffer.fill(0);
  assert.deepEqual(fromBuffer.payload, new Uint8Array(payload));

  // CREDIT payload codec.
  assert.equal(decodeCreditPayload(encodeCreditPayload(12345)), 12345);
  assert.equal(decodeCreditPayload(encodeCreditPayload(0)), 0);
  assert.throws(
    () => encodeCreditPayload(-1),
    (error: unknown) => error instanceof TransportFrameError && error.code === "INVALID_CREDIT",
  );
  assert.throws(
    () => decodeCreditPayload(new Uint8Array(3)),
    (error: unknown) => error instanceof TransportFrameError && error.code === "INVALID_CREDIT",
  );
});

test("frame：拒绝畸形、截断、超长帧", () => {
  assert.throws(
    () => decodeFrame(new Uint8Array(FRAME_HEADER_SIZE - 1)),
    (error: unknown) => error instanceof TransportFrameError && error.code === "FRAME_TOO_SHORT",
  );

  const valid = encodeFrame({ type: FrameType.DATA, channelId: 3, payload: new Uint8Array([1, 2, 3]) });

  const badVersion = valid.slice();
  badVersion[0] = PROTOCOL_VERSION + 1;
  assert.throws(
    () => decodeFrame(badVersion),
    (error: unknown) => error instanceof TransportFrameError && error.code === "UNSUPPORTED_VERSION",
  );

  const badType = valid.slice();
  badType[1] = 99;
  assert.throws(
    () => decodeFrame(badType),
    (error: unknown) => error instanceof TransportFrameError && error.code === "UNKNOWN_FRAME_TYPE",
  );

  const truncated = valid.subarray(0, valid.byteLength - 1);
  assert.throws(
    () => decodeFrame(truncated),
    (error: unknown) => error instanceof TransportFrameError && error.code === "TRUNCATED_PAYLOAD",
  );

  const trailing = new Uint8Array(valid.byteLength + 1);
  trailing.set(valid);
  trailing[valid.byteLength] = 0;
  assert.throws(
    () => decodeFrame(trailing),
    (error: unknown) => error instanceof TransportFrameError && error.code === "LENGTH_MISMATCH",
  );

  const oversizedHeader = encodeFrame({ type: FrameType.DATA });
  new DataView(oversizedHeader.buffer, oversizedHeader.byteOffset, oversizedHeader.byteLength).setUint32(
    16,
    MAX_FRAME_PAYLOAD_BYTES + 1,
    false,
  );
  assert.throws(
    () => decodeFrame(oversizedHeader),
    (error: unknown) => error instanceof TransportFrameError && error.code === "PAYLOAD_TOO_LARGE",
  );

  // Max payload is accepted, one byte more is rejected at encode time.
  const maxFrame = encodeFrame({
    type: FrameType.DATA,
    payload: new Uint8Array(MAX_FRAME_PAYLOAD_BYTES),
  });
  assert.equal(maxFrame.byteLength, FRAME_HEADER_SIZE + MAX_FRAME_PAYLOAD_BYTES);
  assert.equal(decodeFrame(maxFrame).payload.byteLength, MAX_FRAME_PAYLOAD_BYTES);
  assert.throws(
    () => encodeFrame({ type: FrameType.DATA, payload: new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1) }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "PAYLOAD_TOO_LARGE",
  );

  // Field range validation.
  assert.throws(
    () => encodeFrame({ type: FrameType.DATA, channelId: 0x1_0000_0000 }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "INVALID_FIELD",
  );
  assert.throws(
    () => encodeFrame({ type: FrameType.DATA, flags: 0x10000 }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "INVALID_FIELD",
  );
  assert.throws(
    () => encodeFrame({ type: FrameType.DATA, seq: -1 }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "INVALID_FIELD",
  );
  assert.throws(
    () => encodeFrame({ type: FrameType.DATA, version: PROTOCOL_VERSION + 1 }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "UNSUPPORTED_VERSION",
  );
  assert.throws(
    () => encodeFrame({ type: 999 as FrameType }),
    (error: unknown) => error instanceof TransportFrameError && error.code === "UNKNOWN_FRAME_TYPE",
  );
});

test("channel：优先级映射", () => {
  assert.equal(channelPriority(ChannelType.Control), "control");
  assert.equal(channelPriority(ChannelType.Agent), "control");
  assert.equal(channelPriority(ChannelType.Ws), "interactive");
  assert.equal(channelPriority(ChannelType.Sse), "stream");
  assert.equal(channelPriority(ChannelType.Http), "stream");
  assert.equal(channelPriority(ChannelType.Bulk), "bulk");

  assert.ok(channelPriorityRank(ChannelType.Agent) < channelPriorityRank(ChannelType.Ws));
  assert.ok(channelPriorityRank(ChannelType.Ws) < channelPriorityRank(ChannelType.Sse));
  assert.equal(channelPriorityRank(ChannelType.Sse), channelPriorityRank(ChannelType.Http));
  assert.ok(channelPriorityRank(ChannelType.Http) < channelPriorityRank(ChannelType.Bulk));
});

test("mux：通道生命周期 open/ack/data/close/reset/cancel", () => {
  const { a, b } = createLoopback();
  const control = a.getChannel(0);
  assert.ok(control);
  assert.equal(control.type, ChannelType.Control);
  assert.equal(control.state, "open");
  assert.equal(control.priority, "control");

  const eventsA: string[] = [];
  const eventsB: string[] = [];
  a.on("openAck", (ch) => eventsA.push(`openAck:${ch.id}`));
  a.on("open", (ch) => eventsA.push(`open:${ch.id}`));
  a.on("data", (ch, payload) => eventsA.push(`data:${ch.id}:${new TextDecoder().decode(payload)}`));
  a.on("close", (ch) => eventsA.push(`close:${ch.id}`));
  a.on("reset", (ch, reason) => eventsA.push(`reset:${ch.id}:${reason ?? ""}`));
  a.on("cancel", (ch) => eventsA.push(`cancel:${ch.id}`));

  b.on("open", (ch, meta) => eventsB.push(`open:${ch.id}:${ch.type}:${String(meta?.name)}`));
  b.on("openAck", (ch) => eventsB.push(`openAck:${ch.id}`));
  b.on("data", (ch, payload) => eventsB.push(`data:${ch.id}:${new TextDecoder().decode(payload)}`));
  b.on("close", (ch) => eventsB.push(`close:${ch.id}`));
  b.on("reset", (ch, reason) => eventsB.push(`reset:${ch.id}:${reason ?? ""}`));
  b.on("cancel", (ch) => eventsB.push(`cancel:${ch.id}`));

  const opened = a.openChannel(ChannelType.Agent, { name: "alpha" });
  assert.equal(opened.id, 1); // client uses odd ids
  assert.equal(opened.state, "open"); // synchronous loopback already acked
  assert.equal(opened.priority, "control");
  assert.deepEqual(opened.metadata, { name: "alpha" });
  assert.equal(b.getChannel(1)?.type, ChannelType.Agent);
  assert.equal(b.getChannel(1)?.state, "open");
  assert.deepEqual(eventsA, ["openAck:1"]);
  assert.deepEqual(eventsB, ["open:1:agent:alpha"]);

  a.sendData(1, new TextEncoder().encode("ping"));
  assert.equal(a.flush(), 1);
  assert.deepEqual(eventsB, ["open:1:agent:alpha", "data:1:ping"]);
  assert.deepEqual(eventsA, ["openAck:1"]);

  b.sendData(1, new TextEncoder().encode("pong"));
  assert.equal(b.flush(), 1);
  assert.deepEqual(eventsA, ["openAck:1", "data:1:pong"]);

  a.closeChannel(1);
  assert.equal(a.getChannel(1), undefined);
  assert.equal(b.getChannel(1), undefined);
  assert.ok(eventsA.includes("close:1"));
  assert.ok(eventsB.includes("close:1"));

  const second = a.openChannel(ChannelType.Ws);
  assert.equal(second.id, 3);
  b.resetChannel(3, "boom");
  assert.equal(a.getChannel(3), undefined);
  assert.equal(b.getChannel(3), undefined);
  assert.ok(eventsA.includes("reset:3:boom"));
  assert.ok(eventsB.includes("reset:3:boom"));

  const third = b.openChannel(ChannelType.Bulk); // server uses even ids
  assert.equal(third.id, 2);
  assert.equal(a.getChannel(2)?.type, ChannelType.Bulk);
  a.cancelChannel(2);
  assert.equal(a.getChannel(2), undefined);
  assert.equal(b.getChannel(2), undefined);
  assert.ok(eventsA.includes("cancel:2"));
  assert.ok(eventsB.includes("cancel:2"));

  assert.equal(a.activeChannelCount, 0);
  assert.throws(
    () => a.closeChannel(0),
    (error: unknown) => error instanceof TransportMuxError && error.code === "INVALID_CHANNEL",
  );
  assert.throws(
    () => a.resetChannel(0),
    (error: unknown) => error instanceof TransportMuxError && error.code === "INVALID_CHANNEL",
  );
});

test("mux：OPEN_ACK 前保持 opening 并暂缓 DATA 发送", () => {
  const frames: TransportFrame[] = [];
  const mux = new TransportMux({
    send: (frame) => frames.push(frame),
    role: "client",
  });

  const opened = mux.openChannel(ChannelType.Sse, { path: "/events" });
  assert.equal(opened.id, 1);
  assert.equal(opened.state, "opening");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, FrameType.OPEN);
  const wireOpen = decodeFrame(encodeFrame(frames[0]));
  assert.equal(wireOpen.type, FrameType.OPEN);
  assert.equal(wireOpen.channelId, 1);

  mux.sendData(1, new Uint8Array([1, 2, 3]));
  assert.equal(mux.flush(), 0);
  assert.equal(mux.getChannel(1)?.queuedBytes, 3);
  assert.equal(frames.length, 1);

  // handleFrame also accepts raw encoded bytes.
  mux.handleFrame(encodeFrame({ type: FrameType.OPEN_ACK, channelId: 1 }));
  assert.equal(mux.getChannel(1)?.state, "open");
  assert.equal(mux.flush(), 1);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].type, FrameType.DATA);
  assert.equal(frames[1].channelId, 1);
  assert.equal(frames[1].seq, 0);
  assert.deepEqual(frames[1].payload, new Uint8Array([1, 2, 3]));
  assert.equal(mux.getChannel(1)?.queuedBytes, 0);
});

test("mux：信用窗口耗尽暂停发送，CREDIT 后恢复队列", () => {
  const { a, b, framesAToB } = createLoopback({
    a: { initialWindow: 8, maxWindow: 16, maxChunkSize: 4 },
    b: { initialWindow: 8, maxWindow: 16, maxChunkSize: 4, autoCredit: false },
  });
  const received: Uint8Array[] = [];
  b.on("data", (_channel, payload) => received.push(payload));

  const channel = a.openChannel(ChannelType.Ws);
  assert.equal(channel.sendWindow, 8);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 8);

  const input = new TextEncoder().encode("abcdefghijklmnop"); // 16 bytes
  a.sendData(channel.id, input);
  assert.equal(a.flush(), 2); // 2 chunks * 4 bytes exhausts 8 byte window
  assert.equal(received.length, 2);
  assert.equal(new TextDecoder().decode(received[0]), "abcd");
  assert.equal(new TextDecoder().decode(received[1]), "efgh");
  assert.equal(a.getChannel(channel.id)?.sendWindow, 0);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 0);
  assert.equal(a.getChannel(channel.id)?.queuedBytes, 8);
  assert.equal(framesAToB.filter((frame) => frame.type === FrameType.DATA).length, 2);

  // Window exhausted: further flushes send nothing.
  assert.equal(a.flush(), 0);
  assert.equal(framesAToB.filter((frame) => frame.type === FrameType.DATA).length, 2);

  // Receiver grants 4 bytes -> one more chunk is released.
  assert.equal(b.grantCredit(channel.id, 4), 4);
  assert.equal(a.getChannel(channel.id)?.sendWindow, 4);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 4);
  assert.equal(a.flush(), 1);
  assert.equal(new TextDecoder().decode(received[2]), "ijkl");
  assert.equal(a.getChannel(channel.id)?.sendWindow, 0);
  assert.equal(a.flush(), 0);

  // Granting beyond maxWindow clamps to the 16 byte cap.
  assert.equal(b.grantCredit(channel.id, 100), 16);
  assert.equal(a.getChannel(channel.id)?.sendWindow, 16);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 16);

  assert.equal(a.flush(), 1);
  assert.equal(new TextDecoder().decode(received[3]), "mnop");
  assert.equal(a.getChannel(channel.id)?.sendWindow, 12);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 12);
  assert.equal(a.getChannel(channel.id)?.queuedBytes, 0);
  assert.equal(a.flush(), 0);
  assert.equal(new TextDecoder().decode(Buffer.concat(received)), "abcdefghijklmnop");
});

test("mux：默认自动回补信用使窗口持续可用", () => {
  const windowConfig: MuxOverrides = { initialWindow: 8, maxWindow: 16, maxChunkSize: 4 };
  const { a, b } = createLoopback({ a: windowConfig, b: windowConfig });
  const chunks: Uint8Array[] = [];
  b.on("data", (_channel, payload) => chunks.push(payload));
  const channel = a.openChannel(ChannelType.Http);
  a.sendData(channel.id, new TextEncoder().encode("12345678"));
  assert.equal(a.flush(), 2);
  assert.equal(a.getChannel(channel.id)?.sendWindow, 8);
  assert.equal(b.getChannel(channel.id)?.receiveWindow, 8);
  assert.equal(new TextDecoder().decode(Buffer.concat(chunks)), "12345678");
});

test("mux：按优先级调度并在同级通道间轮转", () => {
  const frames: TransportFrame[] = [];
  const mux = new TransportMux({
    send: (frame) => frames.push(frame),
    maxChunkSize: 4,
    initialWindow: 1024,
    maxWindow: 1024,
  });

  const order: ChannelType[] = [
    ChannelType.Ws,
    ChannelType.Sse,
    ChannelType.Http,
    ChannelType.Bulk,
    ChannelType.Agent,
  ];
  const ids = new Map<ChannelType, number>();
  for (const type of order) {
    const channel = mux.openChannel(type);
    ids.set(type, channel.id);
    mux.handleFrame(encodeFrame({ type: FrameType.OPEN_ACK, channelId: channel.id }));
  }
  frames.length = 0; // drop OPEN frames

  for (const type of order) {
    const id = ids.get(type);
    assert.ok(id !== undefined);
    mux.sendData(id, new Uint8Array([1, 2, 3, 4]));
    mux.sendData(id, new Uint8Array([5, 6, 7, 8]));
  }
  assert.equal(mux.flush(), 10);

  const dataFrames = frames.filter((frame) => frame.type === FrameType.DATA);
  assert.equal(dataFrames.length, 10);
  const typeById = new Map<number, ChannelType>();
  for (const [type, id] of ids) typeById.set(id, type);
  const scheduled = dataFrames.map((frame) => typeById.get(frame.channelId));
  assert.deepEqual(scheduled, [
    ChannelType.Agent,
    ChannelType.Agent,
    ChannelType.Ws,
    ChannelType.Ws,
    ChannelType.Sse,
    ChannelType.Http,
    ChannelType.Sse,
    ChannelType.Http,
    ChannelType.Bulk,
    ChannelType.Bulk,
  ]);

  for (const id of ids.values()) {
    const seqs = dataFrames.filter((frame) => frame.channelId === id).map((frame) => frame.seq);
    assert.deepEqual(seqs, [0, 1]);
  }
});

test("mux：最大通道数与每通道队列上限", () => {
  const frames: TransportFrame[] = [];
  const mux = new TransportMux({
    send: (frame) => frames.push(frame),
    maxChannels: 2,
    maxQueueBytes: 10,
    maxChunkSize: 4,
    initialWindow: 1024,
  });

  const c1 = mux.openChannel(ChannelType.Http);
  const c2 = mux.openChannel(ChannelType.Bulk);
  assert.equal(mux.activeChannelCount, 2);
  assert.equal(c1.id, 1);
  assert.equal(c2.id, 3);
  assert.throws(
    () => mux.openChannel(ChannelType.Ws),
    (error: unknown) => error instanceof TransportMuxError && error.code === "CHANNEL_LIMIT_EXCEEDED",
  );

  assert.equal(mux.sendData(c1.id, new Uint8Array(10)), 10);
  assert.equal(mux.getChannel(c1.id)?.queuedBytes, 10);
  assert.throws(
    () => mux.sendData(c1.id, new Uint8Array([1])),
    (error: unknown) => error instanceof TransportMuxError && error.code === "QUEUE_LIMIT_EXCEEDED",
  );
  assert.equal(mux.getChannel(c1.id)?.queuedBytes, 10); // unchanged

  // Other channels keep their own budget.
  assert.equal(mux.sendData(c2.id, new Uint8Array(4)), 4);

  // Closing frees a slot; ids are not reused.
  mux.closeChannel(c1.id);
  assert.equal(mux.activeChannelCount, 1);
  const c3 = mux.openChannel(ChannelType.Ws);
  assert.equal(c3.id, 5);
  assert.equal(c3.state, "opening");

  assert.throws(
    () => mux.sendData(999, new Uint8Array(1)),
    (error: unknown) => error instanceof TransportMuxError && error.code === "CHANNEL_NOT_FOUND",
  );
});

test("mux：对端超过通道上限时回复 RESET", () => {
  const { a, framesBToA } = createLoopback({ b: { maxChannels: 1 } });
  const first = a.openChannel(ChannelType.Agent);
  assert.equal(first.id, 1);
  assert.equal(a.getChannel(1)?.state, "open");
  const rejected = a.openChannel(ChannelType.Ws);
  assert.equal(rejected.id, 3);
  assert.equal(rejected.state, "reset");
  const resets = framesBToA.filter((frame) => frame.type === FrameType.RESET);
  assert.equal(resets.length, 1);
  assert.equal(resets[0].channelId, 3);
  // First channel (id 1) survives; second was rejected and reset locally.
  assert.ok(a.getChannel(1));
  assert.equal(a.getChannel(3), undefined);
});

test("mux：PING 自动回复 PONG，控制通道 0 可收发", () => {
  const frames: TransportFrame[] = [];
  const mux = new TransportMux({ send: (frame) => frames.push(frame) });

  mux.handleFrame(
    encodeFrame({ type: FrameType.PING, channelId: 0, payload: new Uint8Array([7, 8]) }),
  );
  const pong = frames.at(-1);
  assert.ok(pong);
  assert.equal(pong.type, FrameType.PONG);
  assert.deepEqual(pong.payload, new Uint8Array([7, 8]));

  const received: Uint8Array[] = [];
  mux.on("data", (channel, payload) => {
    if (channel.id === 0) received.push(payload);
  });
  mux.sendData(0, new Uint8Array([1, 2, 3]));
  assert.equal(mux.flush(), 1);
  const dataFrame = frames.at(-1);
  assert.ok(dataFrame);
  assert.equal(dataFrame.type, FrameType.DATA);
  assert.equal(dataFrame.channelId, 0);

  mux.handleFrame(dataFrame);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], new Uint8Array([1, 2, 3]));
});

test("mux：sendPing 触发对端 PONG 并回调 pong 事件", () => {
  const { a, b } = createLoopback();
  const events: Uint8Array[] = [];
  a.on("pong", (payload) => events.push(payload));
  b.on("pong", (payload) => events.push(payload));

  a.sendPing();
  assert.equal(events.length, 1);
  assert.equal(events[0].byteLength, 0);

  a.sendPing(0, new Uint8Array([1, 2, 3]));
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], new Uint8Array([1, 2, 3]));
});
