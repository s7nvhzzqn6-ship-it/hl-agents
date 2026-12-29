/**
 * Host-side WebRTC peer abstraction for P2P transport.
 *
 * The coordinator never depends on a concrete WebRTC implementation: it talks
 * to {@link HostPeerFactory} / {@link HostPeerHandle}. Concrete implementations
 * (Electron hidden renderer, node-datachannel, werift, tests) plug in here.
 *
 * DataChannels are exposed as {@link TransportCarrier} instances so they can be
 * attached to {@link HostTransportSession.attachCarrier} unchanged. A clean
 * adapter ({@link wrapRtcPeerConnection} / {@link createRtcDataChannelCarrier})
 * wraps browser-like `RTCPeerConnection` / `RTCDataChannel` objects, while
 * {@link createInMemoryPeerPair} / {@link LoopbackPeerFactory} provide a
 * dependency-free in-memory pair for unit tests.
 */
import { decodeFrame, encodeFrame } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import type { TransportCarrier, TransportCarrierCloseInfo } from "./carrier.ts";

export type HostPeerLogger = (event: Record<string, unknown>) => void;

/** Subset of Web RTCIceServer accepted by injected peer implementations. */
export interface HostPeerIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
  credentialType?: string;
}

export interface HostPeerCreateOptions {
  sessionId: string;
  hostId: string;
  iceServers?: readonly HostPeerIceServer[];
  logger?: HostPeerLogger;
}

/**
 * Host-side peer handle. Mirrors the Host side of the client P2P handshake:
 * the client creates the offer and DataChannel, the Host answers and receives
 * the opened DataChannel via `onDataChannel`.
 */
export interface HostPeerHandle {
  setRemoteDescription(kind: "offer" | "answer", sdp: string): Promise<void>;
  createAnswer(): Promise<string>;
  addIceCandidate(candidate: unknown): Promise<void>;
  /** Registers a callback for locally gathered ICE candidates (payload ready for signaling). */
  onIceCandidate(cb: (candidate: unknown) => void): () => void;
  /** Registers a callback for an opened DataChannel, already wrapped as a transport carrier. */
  onDataChannel(cb: (carrier: TransportCarrier) => void): () => void;
  /** Registers peer connection state changes (e.g. `connecting`, `connected`, `failed`, `closed`). */
  onStateChange(cb: (state: string) => void): () => void;
  close(): void;
}

export interface HostPeerFactory {
  createPeer(options: HostPeerCreateOptions): Promise<HostPeerHandle>;
}

// ---------------------------------------------------------------------------
// Byte channel abstraction + TransportCarrier adapter
// ---------------------------------------------------------------------------

/**
 * Minimal message-oriented DataChannel-like contract carrying one encoded
 * transport frame (bytes) per message. This is the shape concrete peer
 * implementations (or the Electron IPC bridge) should produce.
 */
export interface HostPeerByteChannel {
  readonly isOpen: boolean;
  send(frame: Uint8Array): void;
  onMessage(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void;
  onError?(listener: (error: Error) => void): () => void;
  close(code?: number, reason?: string): void;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Wrap a {@link HostPeerByteChannel} (raw frame bytes) as the
 * {@link TransportCarrier} consumed by `HostTransportSession.attachCarrier`.
 */
export function createByteChannelCarrier(channel: HostPeerByteChannel): TransportCarrier {
  const frameListeners = new Set<(frame: TransportFrame) => void>();
  const closeListeners = new Set<(info: TransportCarrierCloseInfo) => void>();
  const errorListeners = new Set<(error: Error) => void>();

  let closedFlag = false;
  let closeInfo: TransportCarrierCloseInfo | null = null;
  let closeDispatched = false;
  let pendingFrames: TransportFrame[] = [];

  const emitError = (error: Error): void => {
    for (const listener of Array.from(errorListeners)) {
      try {
        listener(error);
      } catch {
        // listener failures must not break the carrier
      }
    }
  };

  const dispatchFrame = (frame: TransportFrame): void => {
    for (const listener of Array.from(frameListeners)) {
      try {
        listener(frame);
      } catch (error) {
        emitError(toError(error));
      }
    }
  };

  const dispatchClose = (info: TransportCarrierCloseInfo): void => {
    if (closeDispatched) return;
    closeDispatched = true;
    const listeners = Array.from(closeListeners);
    closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener(info);
      } catch (error) {
        emitError(toError(error));
      }
    }
  };

  channel.onMessage((bytes) => {
    if (closedFlag) return;
    let frame: TransportFrame;
    try {
      frame = decodeFrame(bytes);
    } catch (error) {
      emitError(toError(error));
      return;
    }
    if (frameListeners.size === 0) {
      pendingFrames.push(frame);
      return;
    }
    dispatchFrame(frame);
  });

  channel.onClose((info) => {
    closedFlag = true;
    closeInfo = info;
    pendingFrames = [];
    dispatchClose(info);
  });

  channel.onError?.((error) => {
    emitError(toError(error));
  });

  return {
    get closed() {
      return closedFlag;
    },
    send(frame: TransportFrame): void {
      if (closedFlag) throw new Error("peer data channel carrier is closed");
      const encoded = encodeFrame(frame);
      try {
        channel.send(encoded);
      } catch (error) {
        const failure = toError(error);
        emitError(failure);
        throw failure;
      }
    },
    onFrame(listener: (frame: TransportFrame) => void): () => void {
      frameListeners.add(listener);
      if (pendingFrames.length > 0) {
        const queued = pendingFrames;
        pendingFrames = [];
        for (const frame of queued) {
          try {
            listener(frame);
          } catch (error) {
            emitError(toError(error));
          }
        }
      }
      return () => {
        frameListeners.delete(listener);
      };
    },
    onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void {
      closeListeners.add(listener);
      if (closeInfo) {
        const info = closeInfo;
        queueMicrotask(() => {
          if (closeListeners.has(listener)) listener(info);
        });
      }
      return () => {
        closeListeners.delete(listener);
      };
    },
    onError(listener: (error: Error) => void): () => void {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    close(code = 1000, reason = ""): void {
      if (closedFlag) return;
      closedFlag = true;
      try {
        channel.close(code, reason);
      } catch {
        // ignore close errors
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Browser-like RTCDataChannel / RTCPeerConnection adapter
// ---------------------------------------------------------------------------

export interface RtcDataChannelLike {
  readyState?: string;
  binaryType?: string;
  bufferedAmount?: number;
  bufferedAmountLowThreshold?: number;
  send(data: ArrayBuffer | Uint8Array | string): void;
  close?(): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
}

export interface RtcSessionDescriptionLike {
  type?: string;
  sdp?: string;
}

export interface RtcPeerConnectionLike {
  connectionState?: string;
  iceConnectionState?: string;
  createAnswer(): Promise<RtcSessionDescriptionLike | string>;
  setLocalDescription?(description: { type: "answer"; sdp: string }): Promise<void> | void;
  setRemoteDescription(description: { type: "offer" | "answer"; sdp: string }): Promise<void> | void;
  addIceCandidate(candidate: unknown): Promise<void> | void;
  close(): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onicecandidate?: ((event: unknown) => void) | null;
  ondatachannel?: ((event: unknown) => void) | null;
  onconnectionstatechange?: ((event: unknown) => void) | null;
  oniceconnectionstatechange?: ((event: unknown) => void) | null;
}

/** Registers an EventTarget-style or `on*`-property listener; returns an unsubscribe. */
function addTargetListener(
  target: object,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  let removed = false;
  const maybeTarget = target as {
    addEventListener?: (type: string, listener: (event: unknown) => void) => void;
    removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  };
  if (typeof maybeTarget.addEventListener === "function") {
    maybeTarget.addEventListener(type, listener);
    return () => {
      if (removed) return;
      removed = true;
      if (typeof maybeTarget.removeEventListener === "function") {
        try {
          maybeTarget.removeEventListener(type, listener);
        } catch {
          // ignore
        }
      }
    };
  }
  const record = target as Record<string, unknown>;
  const prop = `on${type}`;
  const previous = record[prop];
  record[prop] = listener;
  return () => {
    if (removed) return;
    removed = true;
    record[prop] = previous ?? null;
  };
}

function isBlobLike(value: unknown): value is Blob {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Blob).arrayBuffer === "function" &&
    typeof (value as Blob).size === "number"
  );
}

function copyBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  return null;
}

/** Adapt a browser-like `RTCDataChannel` to the byte-channel contract. */
export function rtcDataChannelToByteChannel(channel: RtcDataChannelLike): HostPeerByteChannel {
  const messageListeners = new Set<(frame: Uint8Array) => void>();
  const closeListeners = new Set<(info: TransportCarrierCloseInfo) => void>();
  const errorListeners = new Set<(error: Error) => void>();

  const initial = channel.readyState;
  let open = initial === "open" || initial === undefined;
  let closed = initial === "closing" || initial === "closed";
  let closeInfo: TransportCarrierCloseInfo | null = null;
  let pending: Uint8Array[] = [];
  let disposed = false;
  let receiveChain: Promise<void> = Promise.resolve();

  try {
    if (channel.binaryType !== "arraybuffer") channel.binaryType = "arraybuffer";
  } catch {
    // ignore read-only mocks
  }

  const emitError = (error: Error): void => {
    for (const listener of Array.from(errorListeners)) {
      try {
        listener(error);
      } catch {
        // ignore
      }
    }
  };

  const emitMessage = (bytes: Uint8Array): void => {
    if (disposed || closed) return;
    if (messageListeners.size === 0) {
      pending.push(bytes);
      return;
    }
    for (const listener of Array.from(messageListeners)) {
      try {
        listener(bytes);
      } catch (error) {
        emitError(toError(error));
      }
    }
  };

  const emitClose = (info: TransportCarrierCloseInfo): void => {
    if (closeInfo) return;
    closed = true;
    open = false;
    closeInfo = info;
    pending = [];
    for (const listener of Array.from(closeListeners)) {
      try {
        listener(info);
      } catch (error) {
        emitError(toError(error));
      }
    }
  };

  const bindings: Array<() => void> = [];
  bindings.push(
    addTargetListener(channel, "open", () => {
      if (closed) return;
      open = true;
    }),
  );
  bindings.push(
    addTargetListener(channel, "message", (event) => {
      if (disposed || closed) return;
      const raw =
        typeof event === "object" && event !== null && "data" in event
          ? (event as { data?: unknown }).data
          : event;
      if (typeof raw === "string") return;
      const bytes = copyBytes(raw);
      if (bytes) {
        receiveChain = receiveChain.then(() => emitMessage(bytes)).catch(() => undefined);
        return;
      }
      if (isBlobLike(raw)) {
        const blob = raw;
        receiveChain = receiveChain
          .then(async () => {
            const buffer = await blob.arrayBuffer();
            emitMessage(new Uint8Array(buffer));
          })
          .catch((error: unknown) => {
            emitError(toError(error));
          });
      }
    }),
  );
  bindings.push(
    addTargetListener(channel, "close", (event) => {
      if (disposed || closeInfo) return;
      const info = (event ?? {}) as { code?: unknown; reason?: unknown; wasClean?: unknown };
      emitClose({
        code: typeof info.code === "number" ? info.code : 1000,
        reason: typeof info.reason === "string" ? info.reason : "",
        wasClean: typeof info.wasClean === "boolean" ? info.wasClean : true,
      });
    }),
  );
  bindings.push(
    addTargetListener(channel, "error", (event) => {
      if (disposed || closed) return;
      const info = (event ?? {}) as { message?: unknown; error?: unknown };
      const cause = info.error instanceof Error ? info.error : undefined;
      const message =
        typeof info.message === "string" && info.message
          ? info.message
          : cause?.message ?? "RTCDataChannel error";
      emitError(new Error(message, cause ? { cause } : undefined));
    }),
  );

  const cleanupListeners = (): void => {
    for (const off of bindings.splice(0)) {
      try {
        off();
      } catch {
        // ignore
      }
    }
  };

  const byteChannel: HostPeerByteChannel = {
    get isOpen() {
      return open && !closed && !disposed;
    },
    send(frame: Uint8Array): void {
      if (!byteChannel.isOpen) throw new Error("RTCDataChannel is not open");
      const copy = new ArrayBuffer(frame.byteLength);
      new Uint8Array(copy).set(frame);
      try {
        channel.send(copy);
      } catch (error) {
        const failure = toError(error);
        emitError(failure);
        throw failure;
      }
    },
    onMessage(listener: (frame: Uint8Array) => void): () => void {
      if (disposed) return () => {};
      messageListeners.add(listener);
      if (pending.length > 0) {
        const queued = pending;
        pending = [];
        for (const bytes of queued) {
          try {
            listener(bytes);
          } catch (error) {
            emitError(toError(error));
          }
        }
      }
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void {
      if (closeInfo) {
        const info = closeInfo;
        queueMicrotask(() => {
          if (closeListeners.has(listener)) listener(info);
        });
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    onError(listener: (error: Error) => void): () => void {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    close(code = 1000, reason = ""): void {
      if (closed) return;
      open = false;
      cleanupListeners();
      try {
        channel.close?.();
      } catch {
        // ignore
      }
      emitClose({ code, reason, wasClean: true });
      disposed = true;
    },
  };
  return byteChannel;
}

/** Wrap a browser-like `RTCDataChannel` as a transport carrier. */
export function createRtcDataChannelCarrier(channel: RtcDataChannelLike): TransportCarrier {
  return createByteChannelCarrier(rtcDataChannelToByteChannel(channel));
}

function candidateToPayload(candidate: unknown): unknown {
  if (typeof candidate === "string") return candidate.length > 0 ? candidate : undefined;
  if (candidate === null || candidate === undefined || typeof candidate !== "object") {
    return undefined;
  }
  const record = candidate as {
    toJSON?: () => unknown;
    candidate?: unknown;
    sdpMid?: unknown;
    sdpMLineIndex?: unknown;
    usernameFragment?: unknown;
  };
  if (typeof record.toJSON === "function") {
    try {
      const json = record.toJSON();
      if (json !== undefined && json !== null) return json;
    } catch {
      // fall through to manual serialization
    }
  }
  if (typeof record.candidate !== "string") return undefined;
  const payload: Record<string, unknown> = { candidate: record.candidate };
  if (typeof record.sdpMid === "string" || record.sdpMid === null) payload.sdpMid = record.sdpMid;
  if (typeof record.sdpMLineIndex === "number" || record.sdpMLineIndex === null) {
    payload.sdpMLineIndex = record.sdpMLineIndex;
  }
  if (typeof record.usernameFragment === "string" || record.usernameFragment === null) {
    payload.usernameFragment = record.usernameFragment;
  }
  return payload;
}

function normalizeRemoteCandidate(candidate: unknown): unknown {
  if (typeof candidate === "string") return candidate.length > 0 ? { candidate } : undefined;
  return candidate;
}

export interface WrapRtcPeerOptions {
  logger?: HostPeerLogger;
}

/**
 * Wrap a browser-like `RTCPeerConnection` as a {@link HostPeerHandle}.
 * Useful for injected implementations (Electron renderer bridge, tests, ...).
 */
export function wrapRtcPeerConnection(
  peer: RtcPeerConnectionLike,
  options: WrapRtcPeerOptions = {},
): HostPeerHandle {
  const iceListeners = new Set<(candidate: unknown) => void>();
  const dataChannelListeners = new Set<(carrier: TransportCarrier) => void>();
  const stateListeners = new Set<(state: string) => void>();
  const bindings: Array<() => void> = [];
  let closed = false;
  let lastState = "";
  let pendingCarrier: TransportCarrier | null = null;

  const emitState = (raw: unknown): void => {
    if (typeof raw !== "string" || raw.length === 0) return;
    if (raw === lastState) return;
    lastState = raw;
    for (const listener of Array.from(stateListeners)) {
      try {
        listener(raw);
      } catch {
        // ignore
      }
    }
  };

  bindings.push(
    addTargetListener(peer, "icecandidate", (event) => {
      if (closed) return;
      const candidate = (event as { candidate?: unknown } | null)?.candidate;
      if (candidate === null || candidate === undefined) return;
      const payload = candidateToPayload(candidate);
      if (payload === undefined) return;
      for (const listener of Array.from(iceListeners)) {
        try {
          listener(payload);
        } catch {
          // ignore
        }
      }
    }),
  );
  bindings.push(
    addTargetListener(peer, "datachannel", (event) => {
      if (closed) return;
      const channel =
        (event as { channel?: RtcDataChannelLike } | null)?.channel ??
        (event as unknown as RtcDataChannelLike | null);
      if (!channel || typeof channel.send !== "function") return;
      const carrier = createRtcDataChannelCarrier(channel);
      if (dataChannelListeners.size === 0) {
        pendingCarrier = carrier;
        return;
      }
      for (const listener of Array.from(dataChannelListeners)) {
        try {
          listener(carrier);
        } catch {
          // ignore
        }
      }
    }),
  );
  const stateHandler = (): void => {
    if (closed) return;
    emitState(peer.connectionState ?? peer.iceConnectionState);
  };
  bindings.push(addTargetListener(peer, "connectionstatechange", stateHandler));
  bindings.push(addTargetListener(peer, "iceconnectionstatechange", stateHandler));

  return {
    async setRemoteDescription(kind, sdp): Promise<void> {
      await peer.setRemoteDescription({ type: kind, sdp });
    },
    async createAnswer(): Promise<string> {
      const answer = await peer.createAnswer();
      const sdp = typeof answer === "string" ? answer : answer?.sdp;
      if (typeof sdp !== "string" || sdp.length === 0) {
        throw new Error("RTC peer createAnswer returned no SDP");
      }
      if (typeof peer.setLocalDescription === "function") {
        await peer.setLocalDescription({ type: "answer", sdp });
      }
      return sdp;
    },
    async addIceCandidate(candidate): Promise<void> {
      const normalized = normalizeRemoteCandidate(candidate);
      if (normalized === undefined) return;
      await peer.addIceCandidate(normalized);
    },
    onIceCandidate(cb): () => void {
      iceListeners.add(cb);
      return () => {
        iceListeners.delete(cb);
      };
    },
    onDataChannel(cb): () => void {
      dataChannelListeners.add(cb);
      if (pendingCarrier) {
        const carrier = pendingCarrier;
        pendingCarrier = null;
        queueMicrotask(() => {
          if (dataChannelListeners.has(cb) && !closed) cb(carrier);
        });
      }
      return () => {
        dataChannelListeners.delete(cb);
      };
    },
    onStateChange(cb): () => void {
      stateListeners.add(cb);
      return () => {
        stateListeners.delete(cb);
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      emitState("closed");
      for (const off of bindings.splice(0)) {
        try {
          off();
        } catch {
          // ignore
        }
      }
      pendingCarrier = null;
      iceListeners.clear();
      dataChannelListeners.clear();
      stateListeners.clear();
      try {
        peer.close();
      } catch (error) {
        options.logger?.({
          event: "host.p2p.peer.close_error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

export type RtcPeerConnectionProvider = (
  options: HostPeerCreateOptions,
) => Promise<RtcPeerConnectionLike> | RtcPeerConnectionLike;

/** Create a {@link HostPeerFactory} backed by injected browser-like peer connections. */
export function createRtcPeerFactory(provider: RtcPeerConnectionProvider): HostPeerFactory {
  return {
    async createPeer(options: HostPeerCreateOptions): Promise<HostPeerHandle> {
      const connection = await provider(options);
      return wrapRtcPeerConnection(connection, { logger: options.logger });
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory loopback peer pair (tests / deterministic dev)
// ---------------------------------------------------------------------------

interface InMemoryEndpointState {
  open: boolean;
  closed: boolean;
  closeInfo: TransportCarrierCloseInfo | null;
  messageListeners: Set<(frame: Uint8Array) => void>;
  closeListeners: Set<(info: TransportCarrierCloseInfo) => void>;
  pending: Uint8Array[];
}

interface InMemoryEndpoint extends HostPeerByteChannel {
  _open(): void;
  _remoteClose(info: TransportCarrierCloseInfo): void;
}

function createInMemoryByteChannelPair(): [InMemoryEndpoint, InMemoryEndpoint] {
  const makeState = (): InMemoryEndpointState => ({
    open: false,
    closed: false,
    closeInfo: null,
    messageListeners: new Set(),
    closeListeners: new Set(),
    pending: [],
  });
  const leftState = makeState();
  const rightState = makeState();

  const deliverTo = (target: InMemoryEndpointState, bytes: Uint8Array): void => {
    if (target.closed || !target.open) return;
    if (target.messageListeners.size === 0) {
      target.pending.push(bytes);
      return;
    }
    for (const listener of Array.from(target.messageListeners)) {
      try {
        listener(bytes);
      } catch {
        // ignore listener errors
      }
    }
  };

  const makeEndpoint = (self: InMemoryEndpointState, other: InMemoryEndpointState): InMemoryEndpoint => {
    const notifyClose = (info: TransportCarrierCloseInfo): void => {
      if (self.closeInfo) return;
      self.closeInfo = info;
      self.closed = true;
      self.open = false;
      self.pending = [];
      const listeners = Array.from(self.closeListeners);
      self.closeListeners.clear();
      for (const listener of listeners) {
        try {
          listener(info);
        } catch {
          // ignore
        }
      }
    };

    const endpoint: InMemoryEndpoint = {
      get isOpen() {
        return self.open && !self.closed;
      },
      send(frame: Uint8Array): void {
        if (self.closed || !self.open) throw new Error("in-memory DataChannel is not open");
        const copy = new Uint8Array(frame);
        queueMicrotask(() => {
          if (self.closed || other.closed) return;
          deliverTo(other, copy);
        });
      },
      onMessage(listener: (frame: Uint8Array) => void): () => void {
        if (self.closed) return () => {};
        self.messageListeners.add(listener);
        if (self.pending.length > 0) {
          const queued = self.pending;
          self.pending = [];
          for (const bytes of queued) {
            try {
              listener(bytes);
            } catch {
              // ignore
            }
          }
        }
        return () => {
          self.messageListeners.delete(listener);
        };
      },
      onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void {
        if (self.closeInfo) {
          const info = self.closeInfo;
          queueMicrotask(() => {
            if (self.closeListeners.has(listener)) listener(info);
          });
          return () => {};
        }
        self.closeListeners.add(listener);
        return () => {
          self.closeListeners.delete(listener);
        };
      },
      close(code = 1000, reason = ""): void {
        if (self.closed) return;
        const info: TransportCarrierCloseInfo = { code, reason, wasClean: true };
        notifyClose(info);
        queueMicrotask(() => {
          if (other.closed) return;
          const otherEndpoint = other === leftState ? leftEndpoint : rightEndpoint;
          otherEndpoint._remoteClose(info);
        });
      },
      _open(): void {
        if (self.closed || self.open) return;
        self.open = true;
      },
      _remoteClose(info: TransportCarrierCloseInfo): void {
        if (self.closed) return;
        notifyClose(info);
      },
    };

    return endpoint;
  };

  // Create circular references via lazy placeholders.
  let leftEndpoint!: InMemoryEndpoint;
  let rightEndpoint!: InMemoryEndpoint;
  leftEndpoint = makeEndpoint(leftState, rightState);
  rightEndpoint = makeEndpoint(rightState, leftState);
  return [leftEndpoint, rightEndpoint];
}

export interface InMemoryPeerPairOptions {
  sessionId?: string;
  hostId?: string;
  /** Number of local ICE candidates the answering (host) side emits. Default 2. */
  hostCandidateCount?: number;
}

export interface InMemoryClientPeerHandle extends HostPeerHandle {
  /** Creates the client offer SDP (simulates RTCPeerConnection.createOffer). */
  createOffer(): Promise<string>;
}

export interface InMemoryPeerPair {
  readonly sessionId: string;
  readonly hostId: string;
  readonly client: InMemoryClientPeerHandle;
  readonly host: HostPeerHandle;
  /** Client-side DataChannel carrier. Usable after the pair opens. */
  readonly clientCarrier: TransportCarrier;
  /** Close both handles and the underlying in-memory channels. */
  close(): void;
}

/** Create a connected client/host in-memory pair exchanging encoded transport frames. */
export function createInMemoryPeerPair(options: InMemoryPeerPairOptions = {}): InMemoryPeerPair {
  const sessionId = options.sessionId ?? "p2p_loopback";
  const hostId = options.hostId ?? "host_loopback";
  const hostCandidateCount = Math.max(1, options.hostCandidateCount ?? 2);
  const [clientEndpoint, hostEndpoint] = createInMemoryByteChannelPair();
  const clientCarrier = createByteChannelCarrier(clientEndpoint);
  const hostCarrier = createByteChannelCarrier(hostEndpoint);

  let clientClosed = false;
  let hostClosed = false;
  let channelOpened = false;
  let clientState = "new";
  let hostState = "new";
  let clientOfferSdp: string | null = null;
  let hostAnswerSdp: string | null = null;
  let hostHasRemoteOffer = false;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  let candidateTimer: ReturnType<typeof setTimeout> | null = null;

  const clientIceListeners = new Set<(candidate: unknown) => void>();
  const clientDcListeners = new Set<(carrier: TransportCarrier) => void>();
  const clientStateListeners = new Set<(state: string) => void>();
  const hostIceListeners = new Set<(candidate: unknown) => void>();
  const hostDcListeners = new Set<(carrier: TransportCarrier) => void>();
  const hostStateListeners = new Set<(state: string) => void>();
  let pendingHostCarrier: TransportCarrier | null = null;
  let pendingClientCarrier: TransportCarrier | null = null;

  const setClientState = (state: string): void => {
    if (clientState === state) return;
    clientState = state;
    for (const listener of Array.from(clientStateListeners)) {
      try {
        listener(state);
      } catch {
        // ignore
      }
    }
  };
  const setHostState = (state: string): void => {
    if (hostState === state) return;
    hostState = state;
    for (const listener of Array.from(hostStateListeners)) {
      try {
        listener(state);
      } catch {
        // ignore
      }
    }
  };

  const emitHostCandidates = (): void => {
    for (let index = 0; index < hostCandidateCount; index += 1) {
      const candidate = {
        candidate: `candidate:${index + 1} 1 udp 2122260223 127.0.0.1 ${52000 + index} typ host`,
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: `host-${index + 1}`,
      };
      for (const listener of Array.from(hostIceListeners)) {
        try {
          listener(candidate);
        } catch {
          // ignore
        }
      }
    }
  };

  const emitClientCandidates = (): void => {
    const candidate = {
      candidate: "candidate:1 1 udp 2122260223 127.0.0.1 51000 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "client-1",
    };
    for (const listener of Array.from(clientIceListeners)) {
      try {
        listener(candidate);
      } catch {
        // ignore
      }
    }
  };

  const openDataChannel = (): void => {
    if (channelOpened || clientClosed || hostClosed) return;
    channelOpened = true;
    clientEndpoint._open();
    hostEndpoint._open();
    setClientState("connected");
    setHostState("connected");
    if (hostDcListeners.size === 0) pendingHostCarrier = hostCarrier;
    else {
      for (const listener of Array.from(hostDcListeners)) {
        try {
          listener(hostCarrier);
        } catch {
          // ignore
        }
      }
    }
    if (clientDcListeners.size === 0) pendingClientCarrier = clientCarrier;
    else {
      for (const listener of Array.from(clientDcListeners)) {
        try {
          listener(clientCarrier);
        } catch {
          // ignore
        }
      }
    }
  };

  const scheduleOpen = (): void => {
    if (channelOpened || openTimer) return;
    openTimer = setTimeout(() => {
      openTimer = null;
      if (hostClosed || clientClosed) return;
      emitHostCandidates();
      openTimer = setTimeout(() => {
        openTimer = null;
        openDataChannel();
      }, 0);
      openTimer.unref?.();
    }, 0);
    openTimer.unref?.();
  };

  const closeTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer) clearTimeout(timer);
    return null;
  };

  const client: InMemoryClientPeerHandle = {
    async createOffer(): Promise<string> {
      if (clientClosed) throw new Error("in-memory client peer is closed");
      if (clientOfferSdp) return clientOfferSdp;
      clientOfferSdp = [
        "v=0",
        "o=- 1 1 IN IP4 127.0.0.1",
        "s=-",
        "t=0 0",
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
        "a=mid:0",
        "a=sctp-port:5000",
        `a=session:${sessionId}`,
      ].join("\r\n");
      setClientState("connecting");
      candidateTimer = closeTimer(candidateTimer);
      candidateTimer = setTimeout(() => {
        candidateTimer = null;
        if (!clientClosed) emitClientCandidates();
      }, 0);
      candidateTimer.unref?.();
      return clientOfferSdp;
    },
    async setRemoteDescription(kind, sdp): Promise<void> {
      if (clientClosed) throw new Error("in-memory client peer is closed");
      if (typeof sdp !== "string" || sdp.length === 0) {
        throw new Error("remote description SDP must not be empty");
      }
      if (kind === "answer") {
        hostAnswerSdp = sdp;
        scheduleOpen();
      }
    },
    async createAnswer(): Promise<string> {
      throw new Error("in-memory client peer does not create answers");
    },
    async addIceCandidate(): Promise<void> {
      // no-op in loopback pair
    },
    onIceCandidate(cb): () => void {
      clientIceListeners.add(cb);
      return () => {
        clientIceListeners.delete(cb);
      };
    },
    onDataChannel(cb): () => void {
      clientDcListeners.add(cb);
      if (pendingClientCarrier) {
        const carrier = pendingClientCarrier;
        pendingClientCarrier = null;
        queueMicrotask(() => {
          if (clientDcListeners.has(cb) && !clientClosed) cb(carrier);
        });
      }
      return () => {
        clientDcListeners.delete(cb);
      };
    },
    onStateChange(cb): () => void {
      clientStateListeners.add(cb);
      return () => {
        clientStateListeners.delete(cb);
      };
    },
    close(): void {
      if (clientClosed) return;
      clientClosed = true;
      setClientState("closed");
      clientIceListeners.clear();
      clientDcListeners.clear();
      clientStateListeners.clear();
      try {
        clientEndpoint.close(1000, "peer closed");
      } catch {
        // ignore
      }
      try {
        clientCarrier.close(1000, "peer closed");
      } catch {
        // ignore
      }
    },
  };

  const host: HostPeerHandle = {
    async setRemoteDescription(kind, sdp): Promise<void> {
      if (hostClosed) throw new Error("in-memory host peer is closed");
      if (typeof sdp !== "string" || sdp.length === 0) {
        throw new Error("remote description SDP must not be empty");
      }
      if (kind === "offer") {
        hostHasRemoteOffer = true;
        setHostState("connecting");
      }
    },
    async createAnswer(): Promise<string> {
      if (hostClosed) throw new Error("in-memory host peer is closed");
      if (!hostHasRemoteOffer) throw new Error("cannot create answer before remote offer");
      if (!hostAnswerSdp) {
        hostAnswerSdp = [
          "v=0",
          "o=- 2 2 IN IP4 127.0.0.1",
          "s=-",
          "t=0 0",
          "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
          "a=mid:0",
          "a=sctp-port:5000",
          `a=session:${sessionId}`,
        ].join("\r\n");
      }
      scheduleOpen();
      setHostState("connecting");
      return hostAnswerSdp;
    },
    async addIceCandidate(): Promise<void> {
      // no-op in loopback pair
    },
    onIceCandidate(cb): () => void {
      hostIceListeners.add(cb);
      return () => {
        hostIceListeners.delete(cb);
      };
    },
    onDataChannel(cb): () => void {
      hostDcListeners.add(cb);
      if (pendingHostCarrier) {
        const carrier = pendingHostCarrier;
        pendingHostCarrier = null;
        queueMicrotask(() => {
          if (hostDcListeners.has(cb) && !hostClosed) cb(carrier);
        });
      }
      return () => {
        hostDcListeners.delete(cb);
      };
    },
    onStateChange(cb): () => void {
      hostStateListeners.add(cb);
      return () => {
        hostStateListeners.delete(cb);
      };
    },
    close(): void {
      if (hostClosed) return;
      hostClosed = true;
      setHostState("closed");
      candidateTimer = closeTimer(candidateTimer);
      openTimer = closeTimer(openTimer);
      hostIceListeners.clear();
      hostDcListeners.clear();
      hostStateListeners.clear();
      pendingHostCarrier = null;
      try {
        hostEndpoint.close(1000, "peer closed");
      } catch {
        // ignore
      }
      try {
        hostCarrier.close(1000, "peer closed");
      } catch {
        // ignore
      }
    },
  };

  const close = (): void => {
    candidateTimer = closeTimer(candidateTimer);
    openTimer = closeTimer(openTimer);
    client.close();
    host.close();
  };

  // `hostId` is accepted for API completeness / logs; keep it referenced.
  void hostId;

  return {
    sessionId,
    hostId,
    client,
    host,
    clientCarrier,
    close,
  };
}

/**
 * Convenience {@link HostPeerFactory} that creates in-memory peer pairs and
 * exposes each client-side handle to tests via {@link getPair}.
 */
export class LoopbackPeerFactory implements HostPeerFactory {
  private readonly pairs = new Map<string, InMemoryPeerPair>();

  async createPeer(options: HostPeerCreateOptions): Promise<HostPeerHandle> {
    const existing = this.pairs.get(options.sessionId);
    if (existing) {
      existing.close();
      this.pairs.delete(options.sessionId);
    }
    const pair = createInMemoryPeerPair({
      sessionId: options.sessionId,
      hostId: options.hostId,
    });
    this.pairs.set(options.sessionId, pair);
    return pair.host;
  }

  getPair(sessionId: string): InMemoryPeerPair | undefined {
    return this.pairs.get(sessionId);
  }

  /** Close and forget all created in-memory pairs. */
  close(): void {
    for (const pair of this.pairs.values()) {
      try {
        pair.close();
      } catch {
        // ignore
      }
    }
    this.pairs.clear();
  }
}
