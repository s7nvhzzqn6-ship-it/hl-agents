/**
 * Multiplexer/flow-control engine for the shared Gateway/Host/Client
 * transport. A {@link TransportMux} owns channel state and turns logical
 * channel writes into framed DATA chunks respecting per-channel credit
 * windows, queue limits and priority-based fair scheduling.
 *
 * The mux is transport agnostic: callers supply `send` which hands a
 * {@link TransportFrame} to their carrier (WebSocket, stdio pipe, relay,
 * in-memory loopback, ...), and feed inbound frames into
 * {@link TransportMux.handleFrame} (decoded via `decodeFrame` when coming off
 * the wire).
 */

import {
  FrameType,
  PROTOCOL_VERSION,
  TransportFrameError,
  decodeCreditPayload,
  decodeFrame,
  encodeCreditPayload,
  validateFrame,
} from "./frame.ts";
import type { TransportFrame } from "./frame.ts";
import {
  CHANNEL_PRIORITY_ORDER,
  CHANNEL_PRIORITY_RANK,
  CONTROL_CHANNEL_ID,
  TRANSPORT_DEFAULT_MAX_CHANNELS,
  TRANSPORT_INITIAL_WINDOW_BYTES,
  TRANSPORT_MAX_CHUNK_BYTES,
  TRANSPORT_MAX_QUEUE_BYTES,
  TRANSPORT_MAX_WINDOW_BYTES,
  channelPriority,
  decodeOpenPayload,
  encodeOpenPayload,
  isChannelType,
} from "./channel.ts";
import type {
  ChannelMetadata,
  ChannelPriority,
  ChannelSnapshot,
  ChannelState,
  ChannelType,
} from "./channel.ts";

/** Which side of the connection this mux is (controls local channel id parity). */
export type TransportMuxRole = "client" | "server";

/** Error codes thrown by {@link TransportMux}. */
export type TransportMuxErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_CHANNEL"
  | "INVALID_CHANNEL_TYPE"
  | "INVALID_CREDIT"
  | "INVALID_FIELD"
  | "CHANNEL_LIMIT_EXCEEDED"
  | "CHANNEL_NOT_FOUND"
  | "CHANNEL_CLOSED"
  | "QUEUE_LIMIT_EXCEEDED"
  | "PROTOCOL_ERROR"
  | "WINDOW_EXCEEDED";

/** Typed error raised for mux misuse or protocol violations. */
export class TransportMuxError extends Error {
  readonly code: TransportMuxErrorCode;

  constructor(code: TransportMuxErrorCode, message: string) {
    super(message);
    this.name = "TransportMuxError";
    this.code = code;
  }
}

/** Event handler signatures exposed via {@link TransportMux.on}. */
export interface TransportMuxEventHandlers {
  /** Incoming OPEN from the peer created a channel. */
  open: (channel: ChannelSnapshot, metadata: ChannelMetadata | undefined) => void;
  /** Peer acknowledged a locally opened channel. */
  openAck: (channel: ChannelSnapshot) => void;
  /** Inbound DATA chunk was accepted on a channel. */
  data: (channel: ChannelSnapshot, payload: Uint8Array) => void;
  /** Channel closed gracefully (locally or by peer). */
  close: (channel: ChannelSnapshot) => void;
  /** Channel was reset, optionally with a human readable reason. */
  reset: (channel: ChannelSnapshot, reason: string | undefined) => void;
  /** Channel was canceled (local or peer cancellation). */
  cancel: (channel: ChannelSnapshot) => void;
  /** PONG reply received for a PING sent via `sendPing()`. */
  pong: (payload: Uint8Array) => void;
  /** Non-fatal or protocol error observed while handling frames. */
  error: (error: TransportMuxError) => void;
}

/** Construction options for {@link TransportMux}. */
export interface TransportMuxOptions {
  /** Carrier callback receiving every outbound frame. */
  send: (frame: TransportFrame) => void;
  /** Local id parity; defaults to `"client"` (odd ids, server uses even ids). */
  role?: TransportMuxRole;
  /** Initial per-channel send/receive window. Default 1 MiB. */
  initialWindow?: number;
  /** Maximum per-channel send/receive window. Default 8 MiB. */
  maxWindow?: number;
  /** Maximum DATA payload per frame. Default 16 KiB. */
  maxChunkSize?: number;
  /** Maximum queued bytes per channel. Default 8 MiB. */
  maxQueueBytes?: number;
  /** Maximum concurrent non-control channels. Default 256. */
  maxChannels?: number;
  /**
   * When true, automatically pumps queued DATA after enqueueing in
   * `sendData`, after OPEN_ACK and after CREDIT frames. Default false:
   * callers explicitly call `flush()` / `pump()` (typical usage: flush once
   * per turn after enqueueing writes). Regardless of this flag, receiving
   * CREDIT replenishes the window so the next flush resumes the queue.
   */
  autoFlush?: boolean;
  /**
   * When true (default), inbound DATA is immediately credited back to the
   * peer via `grantCredit` after the `data` handler runs. Set false when the
   * consumer buffers data itself and wants to grant credit manually once the
   * buffer is drained.
   */
  autoCredit?: boolean;
  /** Convenience handlers registered on construction (same as `on`). */
  handlers?: Partial<TransportMuxEventHandlers>;
}

interface QueuedChunk {
  bytes: Uint8Array;
  offset: number;
}

interface ChannelRecord {
  id: number;
  type: ChannelType;
  priority: ChannelPriority;
  priorityRank: number;
  state: ChannelState;
  local: boolean;
  metadata?: ChannelMetadata;
  sendWindow: number;
  receiveWindow: number;
  nextSendSeq: number;
  nextRecvSeq: number;
  queue: QueuedChunk[];
  queuedBytes: number;
}

type EventKey = keyof TransportMuxEventHandlers;
type AnyListener = (...args: never[]) => void;

const EMPTY_PAYLOAD = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeReason(reason: string): Uint8Array {
  return reason.length > 0 ? encoder.encode(reason) : EMPTY_PAYLOAD;
}

function decodeReason(payload: Uint8Array): string | undefined {
  if (payload.byteLength === 0) return undefined;
  const text = decoder.decode(payload);
  return text.length > 0 ? text : undefined;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TransportMuxError("INVALID_CONFIG", `${name} must be a positive integer, got ${String(value)}`);
  }
}

/**
 * Multiplexes typed channels over an abstract frame carrier with credit-based
 * flow control and priority scheduling.
 */
export class TransportMux {
  private readonly sendFn: (frame: TransportFrame) => void;
  private readonly role: TransportMuxRole;
  private readonly initialWindow: number;
  private readonly maxWindow: number;
  private readonly maxChunkSize: number;
  private readonly maxQueueBytes: number;
  private readonly maxChannels: number;
  private readonly autoFlush: boolean;
  private readonly autoCredit: boolean;

  private readonly channels = new Map<number, ChannelRecord>();
  private readonly listeners = new Map<EventKey, Set<AnyListener>>();
  private readonly roundRobinLastId = new Map<number, number>();

  private nextChannelId: number;
  private flushing = false;

  constructor(options: TransportMuxOptions) {
    this.sendFn = options.send;
    this.role = options.role ?? "client";
    this.initialWindow = options.initialWindow ?? TRANSPORT_INITIAL_WINDOW_BYTES;
    this.maxWindow = options.maxWindow ?? TRANSPORT_MAX_WINDOW_BYTES;
    this.maxChunkSize = options.maxChunkSize ?? TRANSPORT_MAX_CHUNK_BYTES;
    this.maxQueueBytes = options.maxQueueBytes ?? TRANSPORT_MAX_QUEUE_BYTES;
    this.maxChannels = options.maxChannels ?? TRANSPORT_DEFAULT_MAX_CHANNELS;
    this.autoFlush = options.autoFlush ?? false;
    this.autoCredit = options.autoCredit ?? true;

    assertPositiveInteger("initialWindow", this.initialWindow);
    assertPositiveInteger("maxWindow", this.maxWindow);
    assertPositiveInteger("maxChunkSize", this.maxChunkSize);
    assertPositiveInteger("maxQueueBytes", this.maxQueueBytes);
    assertPositiveInteger("maxChannels", this.maxChannels);
    if (this.initialWindow > this.maxWindow) {
      throw new TransportMuxError(
        "INVALID_CONFIG",
        `initialWindow (${this.initialWindow}) must not exceed maxWindow (${this.maxWindow})`,
      );
    }
    if (this.maxChunkSize > TRANSPORT_MAX_CHUNK_BYTES) {
      throw new TransportMuxError(
        "INVALID_CONFIG",
        `maxChunkSize (${this.maxChunkSize}) must not exceed ${TRANSPORT_MAX_CHUNK_BYTES}`,
      );
    }

    this.nextChannelId = this.role === "client" ? 1 : 2;

    // Channel 0 is always present as the implicit control channel.
    this.channels.set(CONTROL_CHANNEL_ID, {
      id: CONTROL_CHANNEL_ID,
      type: "control",
      priority: channelPriority("control"),
      priorityRank: CHANNEL_PRIORITY_RANK[channelPriority("control")],
      state: "open",
      local: false,
      sendWindow: this.initialWindow,
      receiveWindow: this.initialWindow,
      nextSendSeq: 0,
      nextRecvSeq: 0,
      queue: [],
      queuedBytes: 0,
    });

    if (options.handlers) {
      for (const key of Object.keys(options.handlers) as EventKey[]) {
        const listener = options.handlers[key];
        if (typeof listener === "function") {
          this.on(key, listener as never);
        }
      }
    }
  }

  /** Current role of this mux (`client` allocates odd channel ids). */
  get muxRole(): TransportMuxRole {
    return this.role;
  }

  /** Number of active non-control channels. */
  get activeChannelCount(): number {
    return this.channels.size - 1;
  }

  /** Subscribe to a mux event. Returns an unsubscribe function. */
  on<E extends EventKey>(event: E, listener: TransportMuxEventHandlers[E]): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const stored = listener as unknown as AnyListener;
    set.add(stored);
    return () => {
      set?.delete(stored);
    };
  }

  private emit<E extends EventKey>(
    event: E,
    ...args: Parameters<TransportMuxEventHandlers[E]>
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of Array.from(set)) {
      (listener as unknown as (...a: Parameters<TransportMuxEventHandlers[E]>) => void)(...args);
    }
  }

  /** Returns a snapshot of the channel with `id`, or `undefined`. */
  getChannel(id: number): ChannelSnapshot | undefined {
    const channel = this.channels.get(id);
    return channel ? this.snapshot(channel) : undefined;
  }

  /** Returns snapshots of all active channels (including control channel 0). */
  channelsSnapshot(): ChannelSnapshot[] {
    return [...this.channels.values()].sort((a, b) => a.id - b.id).map((channel) => this.snapshot(channel));
  }

  /**
   * Opens a new locally initiated channel. Sends an OPEN frame immediately,
   * returns the channel in `"opening"` state (or `"open"` if the carrier is
   * synchronous and the peer already replied with OPEN_ACK). Outbound DATA
   * queues until OPEN_ACK arrives.
   *
   * Throws {@link TransportMuxError} with `CHANNEL_LIMIT_EXCEEDED` when the
   * concurrent non-control channel limit is reached.
   */
  openChannel(type: ChannelType, metadata?: ChannelMetadata): ChannelSnapshot {
    if (!isChannelType(type)) {
      throw new TransportMuxError("INVALID_CHANNEL_TYPE", `unknown channel type ${String(type)}`);
    }
    if (this.activeChannelCount >= this.maxChannels) {
      throw new TransportMuxError(
        "CHANNEL_LIMIT_EXCEEDED",
        `maximum concurrent channels (${this.maxChannels}) reached`,
      );
    }
    let payload: Uint8Array;
    try {
      payload = encodeOpenPayload(type, metadata);
    } catch (error) {
      if (error instanceof TransportFrameError) {
        throw new TransportMuxError("INVALID_FIELD", error.message);
      }
      throw error;
    }

    const id = this.allocateChannelId();
    const priority = channelPriority(type);
    const channel: ChannelRecord = {
      id,
      type,
      priority,
      priorityRank: CHANNEL_PRIORITY_RANK[priority],
      state: "opening",
      local: true,
      metadata,
      sendWindow: this.initialWindow,
      receiveWindow: this.initialWindow,
      nextSendSeq: 0,
      nextRecvSeq: 0,
      queue: [],
      queuedBytes: 0,
    };
    this.channels.set(id, channel);
    this.sendFrame(this.makeFrame(FrameType.OPEN, id, payload));
    return this.snapshot(channel);
  }

  /**
   * Queues payload bytes on a channel as DATA chunks (split at `maxChunkSize`).
   * Returns the number of bytes accepted. Enforces the per-channel queue byte
   * limit (`QUEUE_LIMIT_EXCEEDED`).
   */
  sendData(channelId: number, payload: Uint8Array): number {
    const channel = this.requireWritableChannel(channelId);
    if (!(payload instanceof Uint8Array)) {
      throw new TransportMuxError("INVALID_FIELD", "payload must be a Uint8Array");
    }
    const length = payload.byteLength;
    if (length === 0) return 0;
    if (channel.queuedBytes + length > this.maxQueueBytes) {
      throw new TransportMuxError(
        "QUEUE_LIMIT_EXCEEDED",
        `queueing ${length} bytes would exceed per-channel limit of ${this.maxQueueBytes} bytes`,
      );
    }
    const copy = new Uint8Array(length);
    copy.set(payload);
    for (let offset = 0; offset < length; offset += this.maxChunkSize) {
      const end = Math.min(offset + this.maxChunkSize, length);
      channel.queue.push({ bytes: copy.subarray(offset, end), offset: 0 });
    }
    channel.queuedBytes += length;
    this.maybeAutoFlush();
    return length;
  }

  /**
   * Pumps queued DATA chunks into the carrier. Channels are served by
   * priority class (control/agent > ws > sse/http > bulk); within one class
   * ready channels take turns round-robin so no channel starves its peers.
   * A channel is only served while both its queue and send window allow it.
   *
   * Returns the number of DATA frames handed to the carrier.
   */
  flush(): number {
    if (this.flushing) return 0;
    this.flushing = true;
    let sent = 0;
    try {
      for (;;) {
        const channel = this.pickReadyChannel();
        if (!channel) break;
        const chunk = this.takeChunk(channel);
        if (!chunk) break;
        const frame = this.makeFrame(FrameType.DATA, channel.id, chunk);
        frame.seq = channel.nextSendSeq;
        frame.ack = channel.nextRecvSeq;
        channel.nextSendSeq = (channel.nextSendSeq + 1) >>> 0;
        channel.sendWindow -= chunk.byteLength;
        channel.queuedBytes -= chunk.byteLength;
        sent += 1;
        this.sendFrame(frame);
      }
    } finally {
      this.flushing = false;
    }
    return sent;
  }

  /** Alias for {@link flush}. */
  pump(): number {
    return this.flush();
  }

  /**
   * Gracefully closes a channel (sends CLOSE, clears queued data, emits
   * `close`). Control channel 0 cannot be closed.
   */
  closeChannel(channelId: number, reason?: string): void {
    const channel = this.requireChannel(channelId);
    if (channelId === CONTROL_CHANNEL_ID) {
      throw new TransportMuxError("INVALID_CHANNEL", "cannot close the control channel");
    }
    this.sendFrame(this.makeFrame(FrameType.CLOSE, channelId, encodeReason(reason ?? "")));
    this.finishChannel(channel, "closed", "close", undefined);
  }

  /**
   * Abruptly resets a channel (sends RESET with optional reason, drops queued
   * data, emits `reset`).
   */
  resetChannel(channelId: number, reason?: string): void {
    const channel = this.requireChannel(channelId);
    if (channelId === CONTROL_CHANNEL_ID) {
      throw new TransportMuxError("INVALID_CHANNEL", "cannot reset the control channel");
    }
    this.sendFrame(this.makeFrame(FrameType.RESET, channelId, encodeReason(reason ?? "")));
    this.finishChannel(channel, "reset", "reset", reason);
  }

  /**
   * Cancels a channel/request (sends CANCEL, drops queued data, emits
   * `cancel`).
   */
  cancelChannel(channelId: number, reason?: string): void {
    const channel = this.requireChannel(channelId);
    if (channelId === CONTROL_CHANNEL_ID) {
      throw new TransportMuxError("INVALID_CHANNEL", "cannot cancel the control channel");
    }
    this.sendFrame(this.makeFrame(FrameType.CANCEL, channelId, encodeReason(reason ?? "")));
    this.finishChannel(channel, "canceled", "cancel", undefined);
  }

  /**
   * Grants receive credit to the peer for a channel, sending a CREDIT frame.
   * Returns the amount actually granted (clamped so the peer window never
   * exceeds `maxWindow`).
   */
  grantCredit(channelId: number, bytes: number): number {
    const channel = this.requireChannel(channelId);
    if (channel.state !== "open") {
      throw new TransportMuxError("CHANNEL_CLOSED", `channel ${channelId} is not open`);
    }
    if (!Number.isInteger(bytes) || bytes <= 0) {
      throw new TransportMuxError("INVALID_CREDIT", `credit must be a positive integer, got ${String(bytes)}`);
    }
    const capacity = this.maxWindow - channel.receiveWindow;
    const granted = Math.min(bytes, capacity);
    if (granted <= 0) return 0;
    channel.receiveWindow += granted;
    this.sendFrame(this.makeFrame(FrameType.CREDIT, channelId, encodeCreditPayload(granted)));
    return granted;
  }

  /**
   * Sends a PING control frame to the peer. Peers answer with PONG (see the
   * `pong` event) without touching any channel; transports use this for
   * keepalive/liveness probing.
   */
  sendPing(channelId: number = CONTROL_CHANNEL_ID, payload: Uint8Array = new Uint8Array(0)): void {
    this.sendFrame(this.makeFrame(FrameType.PING, channelId, payload));
  }

  /**
   * Handles an inbound frame, either a decoded {@link TransportFrame} or raw
   * encoded bytes. Dispatches lifecycle/data/credit handling and emits the
   * corresponding events.
   */
  handleFrame(input: TransportFrame | Uint8Array): void {
    let frame: TransportFrame;
    if (input instanceof Uint8Array) {
      frame = decodeFrame(input);
    } else {
      validateFrame(input);
      frame = input;
    }

    switch (frame.type) {
      case FrameType.HELLO:
      case FrameType.WELCOME:
      case FrameType.ERROR:
        return;
      case FrameType.PONG:
        this.emit("pong", new Uint8Array(frame.payload));
        return;
      case FrameType.PING:
        this.sendFrame({
          version: PROTOCOL_VERSION,
          type: FrameType.PONG,
          flags: 0,
          channelId: frame.channelId,
          seq: 0,
          ack: 0,
          payload: new Uint8Array(frame.payload),
        });
        return;
      case FrameType.OPEN:
        this.handleOpen(frame);
        return;
      case FrameType.OPEN_ACK:
        this.handleOpenAck(frame);
        return;
      case FrameType.DATA:
        this.handleData(frame);
        return;
      case FrameType.CREDIT:
        this.handleCredit(frame);
        return;
      case FrameType.CLOSE: {
        const channel = this.channels.get(frame.channelId);
        if (channel) this.finishChannel(channel, "closed", "close", undefined);
        return;
      }
      case FrameType.RESET: {
        const channel = this.channels.get(frame.channelId);
        if (channel) this.finishChannel(channel, "reset", "reset", decodeReason(frame.payload));
        return;
      }
      case FrameType.CANCEL: {
        const channel = this.channels.get(frame.channelId);
        if (channel) this.finishChannel(channel, "canceled", "cancel", undefined);
        return;
      }
      default:
        return;
    }
  }

  private handleOpen(frame: TransportFrame): void {
    const id = frame.channelId;
    if (id === CONTROL_CHANNEL_ID) {
      throw new TransportMuxError("PROTOCOL_ERROR", "OPEN cannot target reserved control channel 0");
    }
    if (this.channels.has(id)) {
      throw new TransportMuxError("PROTOCOL_ERROR", `OPEN for already active channel ${id}`);
    }
    let type: ChannelType;
    let metadata: ChannelMetadata | undefined;
    try {
      const parsed = decodeOpenPayload(frame.payload);
      type = parsed.type;
      metadata = parsed.metadata;
    } catch (error) {
      throw new TransportMuxError(
        "PROTOCOL_ERROR",
        `invalid OPEN payload on channel ${id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (this.activeChannelCount >= this.maxChannels) {
      const reason = "channel limit exceeded";
      this.sendFrame(this.makeFrame(FrameType.RESET, id, encodeReason(reason)));
      this.emit("error", new TransportMuxError("CHANNEL_LIMIT_EXCEEDED", `rejected incoming OPEN on channel ${id}: ${reason}`));
      return;
    }

    const priority = channelPriority(type);
    const channel: ChannelRecord = {
      id,
      type,
      priority,
      priorityRank: CHANNEL_PRIORITY_RANK[priority],
      state: "open",
      local: false,
      metadata,
      sendWindow: this.initialWindow,
      receiveWindow: this.initialWindow,
      nextSendSeq: 0,
      nextRecvSeq: 0,
      queue: [],
      queuedBytes: 0,
    };
    this.channels.set(id, channel);
    this.sendFrame(this.makeFrame(FrameType.OPEN_ACK, id, EMPTY_PAYLOAD));
    this.emit("open", this.snapshot(channel), metadata);
  }

  private handleOpenAck(frame: TransportFrame): void {
    const channel = this.channels.get(frame.channelId);
    if (!channel) return;
    if (channel.state !== "opening") return;
    channel.state = "open";
    this.emit("openAck", this.snapshot(channel));
    this.maybeAutoFlush();
  }

  private handleData(frame: TransportFrame): void {
    const channel = this.channels.get(frame.channelId);
    if (!channel) return; // late frame for a closed channel
    if (channel.state !== "open") {
      throw new TransportMuxError(
        "PROTOCOL_ERROR",
        `DATA received on channel ${channel.id} in state ${channel.state}`,
      );
    }
    const length = frame.payload.byteLength;
    if (length > channel.receiveWindow) {
      this.abortChannel(
        channel,
        "WINDOW_EXCEEDED",
        `received ${length} bytes exceeding receive window ${channel.receiveWindow}`,
      );
      return;
    }
    const expectedSeq = channel.nextRecvSeq;
    if (frame.seq !== expectedSeq) {
      this.abortChannel(
        channel,
        "PROTOCOL_ERROR",
        `unexpected DATA seq ${frame.seq} on channel ${channel.id} (expected ${expectedSeq})`,
      );
      return;
    }

    channel.nextRecvSeq = (frame.seq + 1) >>> 0;
    channel.receiveWindow -= length;
    const payload = new Uint8Array(length);
    if (length > 0) payload.set(frame.payload);

    this.emit("data", this.snapshot(channel), payload);

    // Only auto-replenish if enabled and the handler did not close/reset it.
    if (
      this.autoCredit &&
      length > 0 &&
      this.channels.get(channel.id) === channel &&
      channel.state === "open"
    ) {
      this.grantCredit(channel.id, length);
    }
  }

  private handleCredit(frame: TransportFrame): void {
    const channel = this.channels.get(frame.channelId);
    if (!channel) return;
    let amount: number;
    try {
      amount = decodeCreditPayload(frame.payload);
    } catch (error) {
      throw new TransportMuxError(
        "PROTOCOL_ERROR",
        `invalid CREDIT payload on channel ${channel.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (amount <= 0) {
      throw new TransportMuxError("PROTOCOL_ERROR", `CREDIT amount must be positive on channel ${channel.id}`);
    }
    channel.sendWindow = Math.min(this.maxWindow, channel.sendWindow + amount);
    this.maybeAutoFlush();
  }

  private abortChannel(
    channel: ChannelRecord,
    code: TransportMuxErrorCode,
    reason: string,
  ): void {
    if (!this.channels.has(channel.id)) return;
    this.sendFrame(this.makeFrame(FrameType.RESET, channel.id, encodeReason(reason)));
    this.emit("error", new TransportMuxError(code, reason));
    this.finishChannel(channel, "reset", "reset", reason);
  }

  private finishChannel(
    channel: ChannelRecord,
    state: ChannelState,
    kind: "close" | "reset" | "cancel",
    reason: string | undefined,
  ): void {
    if (!this.channels.has(channel.id)) return;
    this.channels.delete(channel.id);
    channel.state = state;
    channel.queue = [];
    channel.queuedBytes = 0;
    const snapshot = this.snapshot(channel);
    if (kind === "close") this.emit("close", snapshot);
    else if (kind === "reset") this.emit("reset", snapshot, reason);
    else this.emit("cancel", snapshot);
  }

  private pickReadyChannel(): ChannelRecord | undefined {
    for (const priority of CHANNEL_PRIORITY_ORDER) {
      const rank = CHANNEL_PRIORITY_RANK[priority];
      const candidates: ChannelRecord[] = [];
      for (const channel of this.channels.values()) {
        if (channel.priorityRank !== rank) continue;
        if (channel.state !== "open") continue;
        if (channel.queuedBytes <= 0 || channel.sendWindow <= 0) continue;
        candidates.push(channel);
      }
      if (candidates.length === 0) continue;
      candidates.sort((a, b) => a.id - b.id);
      const lastId = this.roundRobinLastId.get(rank);
      let chosen: ChannelRecord | undefined;
      if (lastId === undefined) {
        chosen = candidates[0];
      } else {
        chosen = candidates.find((channel) => channel.id > lastId) ?? candidates[0];
      }
      if (chosen) {
        this.roundRobinLastId.set(rank, chosen.id);
        return chosen;
      }
    }
    return undefined;
  }

  private takeChunk(channel: ChannelRecord): Uint8Array | undefined {
    const head = channel.queue[0];
    if (!head) return undefined;
    const remaining = head.bytes.byteLength - head.offset;
    const allowance = Math.min(this.maxChunkSize, channel.sendWindow);
    if (remaining <= 0 || allowance <= 0) return undefined;
    const take = Math.min(remaining, allowance);
    const payload =
      take === remaining
        ? head.bytes.subarray(head.offset)
        : head.bytes.subarray(head.offset, head.offset + take);
    head.offset += take;
    if (head.offset >= head.bytes.byteLength) channel.queue.shift();
    return payload;
  }

  private maybeAutoFlush(): void {
    if (this.autoFlush) this.flush();
  }

  private allocateChannelId(): number {
    const maxAttempts = 0x80000000;
    for (let attempts = 0; attempts < maxAttempts; attempts += 1) {
      const id = this.nextChannelId;
      this.nextChannelId = id >= 0xfffffffe ? (this.role === "client" ? 1 : 2) : id + 2;
      if (id === CONTROL_CHANNEL_ID) continue;
      if (!this.channels.has(id)) return id;
    }
    throw new TransportMuxError("CHANNEL_LIMIT_EXCEEDED", "no free local channel ids available");
  }

  private requireChannel(channelId: number): ChannelRecord {
    const channel = this.channels.get(channelId);
    if (!channel) {
      throw new TransportMuxError("CHANNEL_NOT_FOUND", `channel ${channelId} does not exist`);
    }
    return channel;
  }

  private requireWritableChannel(channelId: number): ChannelRecord {
    const channel = this.requireChannel(channelId);
    if (channel.state !== "open" && channel.state !== "opening") {
      throw new TransportMuxError("CHANNEL_CLOSED", `channel ${channelId} is ${channel.state}`);
    }
    return channel;
  }

  private snapshot(channel: ChannelRecord): ChannelSnapshot {
    const snapshot: ChannelSnapshot = {
      id: channel.id,
      type: channel.type,
      priority: channel.priority,
      state: channel.state,
      local: channel.local,
      sendWindow: channel.sendWindow,
      receiveWindow: channel.receiveWindow,
      queuedBytes: channel.queuedBytes,
    };
    return channel.metadata === undefined ? snapshot : { ...snapshot, metadata: channel.metadata };
  }

  private makeFrame(type: FrameType, channelId: number, payload: Uint8Array): TransportFrame {
    return {
      version: PROTOCOL_VERSION,
      type,
      flags: 0,
      channelId,
      seq: 0,
      ack: 0,
      payload,
    };
  }

  private sendFrame(frame: TransportFrame): void {
    this.sendFn(frame);
  }
}
