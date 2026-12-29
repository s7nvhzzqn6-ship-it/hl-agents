/**
 * WebRTC `RTCDataChannel` carrier for the shared binary multiplexed transport
 * (`@hl/transport`).
 *
 * Each binary DataChannel message carries one encoded transport frame. Incoming
 * `ArrayBuffer` / typed-array / `Blob` messages are decoded with `decodeFrame`
 * and dispatched to frame listeners. `Blob` conversion is async and strictly
 * order-preserving (all messages pass through a single decode queue). Text
 * messages are ignored (transport v2 is binary-only); an optional
 * `onTextMessage` hook is available for diagnostics.
 *
 * The carrier is browser/PWA-safe (no Node imports) and implements the same
 * `TransportCarrier` contract as `websocket-carrier.ts` so it can be wrapped by
 * `HostTransportSession` with `{ kind: "p2p" }`.
 *
 * Backpressure: the carrier configures `bufferedAmountLowThreshold` and
 * exposes `bufferedAmount`, `onBufferedAmountLow()` and
 * `waitForBufferedAmountLow()` for callers that want to throttle sends. `send()`
 * itself stays synchronous (one frame per DataChannel message) so it fits the
 * `TransportCarrier` contract; the FrameCodec limits a single frame to 64 KiB
 * and `TransportMux` chunks DATA payloads to <= 16 KiB for Safari/iOS
 * compatibility.
 */
import { decodeFrame, encodeFrame } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import { TransportError, toTransportError } from "./types.ts";
import type { CarrierCloseInfo, TransportCarrier } from "./websocket-carrier.ts";

const DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD = 64 * 1024;

type Listener<T> = (value: T) => void;

export interface RtcDataChannelCarrierOptions {
  /** Called for every successfully decoded inbound frame. */
  onFrame?: (frame: TransportFrame) => void;
  /** Called for inbound text messages (ignored otherwise). */
  onTextMessage?: (text: string) => void;
  /** Called when an inbound binary message cannot be decoded. */
  onProtocolError?: (error: Error) => void;
  onOpen?: () => void;
  onClose?: (info: CarrierCloseInfo) => void;
  onError?: (error: Error) => void;
  /** Threshold applied to `channel.bufferedAmountLowThreshold`. Default 64 KiB. */
  bufferedAmountLowThreshold?: number;
}

export interface WaitForBufferedAmountLowOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RtcDataChannelCarrier extends TransportCarrier {
  readonly channel: RTCDataChannel;
  readonly isOpen: boolean;
  readonly isClosed: boolean;
  readonly bufferedAmount: number;
  readonly bufferedAmountLowThreshold: number;
  send(frame: TransportFrame): void;
  onFrame(listener: (frame: TransportFrame) => void): () => void;
  onOpen(listener: () => void): () => void;
  onClose(listener: (info: CarrierCloseInfo) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  onBufferedAmountLow(listener: (bufferedAmount: number) => void): () => void;
  setBufferedAmountLowThreshold(bytes: number): void;
  waitForBufferedAmountLow(options?: WaitForBufferedAmountLowOptions): Promise<void>;
  /** Close the underlying DataChannel (if still open) and release all listeners. */
  close(code?: number, reason?: string): void;
  /** Remove DataChannel event listeners and clear subscribers without closing the channel. */
  cleanup(): void;
  /** Alias for {@link cleanup}. */
  dispose(): void;
}

function safeInvoke<T>(listener: Listener<T>, value: T): void {
  try {
    listener(value);
  } catch {
    // Listener failures must never break the receive pipeline.
  }
}

function safeCall(listener: () => void): void {
  try {
    listener();
  } catch {
    // Listener failures must never break the receive pipeline.
  }
}

function isBlobLike(value: unknown): value is Blob {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Blob).arrayBuffer === "function" &&
    typeof (value as Blob).size === "number"
  );
}

function readReadyState(channel: RTCDataChannel): string | undefined {
  const state = (channel as { readyState?: unknown }).readyState;
  return typeof state === "string" ? state : undefined;
}

function normalizeThreshold(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Wrap an `RTCDataChannel` as a carrier for `TransportMux` /
 * `HostTransportSession`.
 *
 * Usage:
 * ```ts
 * const carrier = createRtcDataChannelCarrier(channel);
 * const session = new HostTransportSession(carrier, { kind: "p2p" });
 * ```
 */
export function createRtcDataChannelCarrier(
  channel: RTCDataChannel,
  options: RtcDataChannelCarrierOptions = {},
): RtcDataChannelCarrier {
  const frameListeners = new Set<Listener<TransportFrame>>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<Listener<CarrierCloseInfo>>();
  const errorListeners = new Set<Listener<Error>>();
  const bufferedLowListeners = new Set<Listener<number>>();

  if (options.onFrame) frameListeners.add(options.onFrame);
  if (options.onOpen) openListeners.add(options.onOpen);
  if (options.onClose) closeListeners.add(options.onClose);
  if (options.onError) errorListeners.add(options.onError);

  const initialState = readReadyState(channel);
  let open = initialState === undefined || initialState === "open";
  let closed = initialState === "closing" || initialState === "closed";
  let disposed = false;
  let closeRequested = false;

  // DOM messaging: binary frames must come back as ArrayBuffer (Safari/WebKit).
  try {
    if (channel.binaryType !== "arraybuffer") channel.binaryType = "arraybuffer";
  } catch {
    // Some mock/fake channels expose a read-only binaryType; ignore.
  }

  let lowThreshold = normalizeThreshold(
    options.bufferedAmountLowThreshold ?? DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD,
  );
  try {
    channel.bufferedAmountLowThreshold = lowThreshold;
  } catch {
    // Mock/fake channels may not implement bufferedAmountLowThreshold.
  }

  const bufferedAmount = (): number => {
    const amount = (channel as { bufferedAmount?: unknown }).bufferedAmount;
    return typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : 0;
  };

  const emitError = (error: Error): void => {
    for (const listener of [...errorListeners]) safeInvoke(listener, error);
  };

  const reportProtocolError = (error: unknown): void => {
    const err = toTransportError(error, "request-failed", "Failed to decode transport frame");
    try {
      options.onProtocolError?.(err);
    } catch {
      // ignore callback errors
    }
    emitError(err);
  };

  const emitFrame = (frame: TransportFrame): void => {
    for (const listener of [...frameListeners]) safeInvoke(listener, frame);
  };

  const decodeAndEmit = (bytes: Uint8Array): void => {
    if (disposed) return;
    let frame: TransportFrame;
    try {
      frame = decodeFrame(bytes);
    } catch (error) {
      reportProtocolError(error);
      return;
    }
    emitFrame(frame);
  };

  // Single promise chain keeps Blob conversion from reordering frames relative
  // to ArrayBuffer / typed-array messages.
  let decodeChain: Promise<void> = Promise.resolve();
  const enqueueDecode = (task: () => void | Promise<void>): void => {
    decodeChain = decodeChain.then(task).catch((error: unknown) => {
      reportProtocolError(error);
    });
  };

  const handleOpenEvent = (): void => {
    if (disposed || closeRequested) return;
    const wasOpen = open;
    open = true;
    closed = false;
    if (!wasOpen) {
      for (const listener of [...openListeners]) safeCall(listener);
    }
  };

  const handleMessageEvent = (event: unknown): void => {
    if (disposed || closeRequested) return;
    const data = (event as { data?: unknown } | null)?.data;
    if (typeof data === "string") {
      try {
        options.onTextMessage?.(data);
      } catch {
        // ignore text callback errors
      }
      return;
    }
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      enqueueDecode(() => {
        decodeAndEmit(bytes);
      });
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      // Copy now: the underlying buffer may be reused before the queued task runs.
      const copy = new Uint8Array(view);
      enqueueDecode(() => {
        decodeAndEmit(copy);
      });
      return;
    }
    if (isBlobLike(data)) {
      const blob = data;
      enqueueDecode(async () => {
        const buffer = await blob.arrayBuffer();
        decodeAndEmit(new Uint8Array(buffer));
      });
      return;
    }
    // Unknown payload shape: ignore rather than breaking the connection.
  };

  const handleCloseEvent = (event: unknown): void => {
    if (disposed) return;
    const info = (event ?? {}) as { code?: number; reason?: string; wasClean?: boolean };
    finishRemoteClose({
      ...(typeof info.code === "number" ? { code: info.code } : {}),
      ...(typeof info.reason === "string" ? { reason: info.reason } : {}),
      ...(typeof info.wasClean === "boolean" ? { wasClean: info.wasClean } : {}),
    });
  };

  const handleErrorEvent = (event: unknown): void => {
    if (disposed || closeRequested) return;
    const info = (event ?? {}) as { message?: string; error?: unknown };
    const cause = info.error instanceof Error ? info.error : undefined;
    const message = info.message || cause?.message || "RTCDataChannel error";
    emitError(new TransportError(message, "unknown", cause ? { cause } : {}));
  };

  const handleBufferedAmountLowEvent = (): void => {
    if (disposed) return;
    const amount = bufferedAmount();
    for (const listener of [...bufferedLowListeners]) safeInvoke(listener, amount);
  };

  const bindings: Array<{ type: string; listener: (event: unknown) => void }> = [];
  const previousHandlers = new Map<string, unknown>();

  const addDomListener = (type: string, listener: (event: unknown) => void): void => {
    bindings.push({ type, listener });
    if (typeof channel.addEventListener === "function") {
      channel.addEventListener(type, listener as EventListener);
      return;
    }
    const prop = `on${type}`;
    const target = channel as unknown as Record<string, unknown>;
    if (!previousHandlers.has(prop)) previousHandlers.set(prop, target[prop] ?? null);
    target[prop] = listener;
  };

  const removeDomListeners = (): void => {
    if (bindings.length === 0) return;
    const target = channel as unknown as Record<string, unknown>;
    for (const binding of bindings) {
      if (typeof channel.removeEventListener === "function") {
        try {
          channel.removeEventListener(binding.type, binding.listener as EventListener);
        } catch {
          // ignore
        }
      } else {
        const prop = `on${binding.type}`;
        if (previousHandlers.has(prop)) target[prop] = previousHandlers.get(prop);
      }
    }
    bindings.length = 0;
    previousHandlers.clear();
  };

  addDomListener("open", handleOpenEvent);
  addDomListener("message", handleMessageEvent);
  addDomListener("close", handleCloseEvent);
  addDomListener("error", handleErrorEvent);
  addDomListener("bufferedamountlow", handleBufferedAmountLowEvent);

  const clearSubscribers = (): void => {
    frameListeners.clear();
    openListeners.clear();
    closeListeners.clear();
    errorListeners.clear();
    bufferedLowListeners.clear();
  };

  const finishRemoteClose = (info: CarrierCloseInfo): void => {
    if (disposed) return;
    open = false;
    closed = true;
    removeDomListeners();
    for (const listener of [...closeListeners]) safeInvoke(listener, info);
    disposed = true;
    clearSubscribers();
  };

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    open = false;
    removeDomListeners();
    clearSubscribers();
  };

  const close = (code = 1000, reason = ""): void => {
    if (closeRequested || disposed) return;
    closeRequested = true;
    const wasClosed = closed;
    open = false;
    closed = true;
    removeDomListeners();
    if (!wasClosed) {
      try {
        const state = readReadyState(channel);
        if (state === undefined || state === "connecting" || state === "open") {
          channel.close();
        }
      } catch {
        // Ignore close errors (channel may already be closing/closed).
      }
    }
    const info: CarrierCloseInfo = { code, reason, wasClean: true, local: true };
    for (const listener of [...closeListeners]) safeInvoke(listener, info);
    disposed = true;
    clearSubscribers();
  };

  const carrier: RtcDataChannelCarrier = {
    channel,
    get isOpen() {
      return open && !disposed;
    },
    get isClosed() {
      return closed || disposed;
    },
    get bufferedAmount() {
      return bufferedAmount();
    },
    get bufferedAmountLowThreshold() {
      return lowThreshold;
    },
    send(frame: TransportFrame): void {
      if (closed || disposed || closeRequested) {
        throw new TransportError("RTCDataChannel carrier is closed", "closed");
      }
      const encoded = encodeFrame(frame);
      // Copy into a Uint8Array backed by a plain ArrayBuffer so the DataChannel
      // send() overload accepts it across browser implementations.
      const buffer = new ArrayBuffer(encoded.byteLength);
      const view = new Uint8Array(buffer);
      view.set(encoded);
      try {
        channel.send(buffer);
      } catch (error) {
        const failure = new TransportError(
          "Failed to send transport frame over RTCDataChannel",
          "closed",
          { cause: error },
        );
        emitError(failure);
        throw failure;
      }
    },
    onFrame(listener: (frame: TransportFrame) => void): () => void {
      if (disposed) return () => {};
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onOpen(listener: () => void): () => void {
      if (disposed) return () => {};
      openListeners.add(listener);
      return () => {
        openListeners.delete(listener);
      };
    },
    onClose(listener: (info: CarrierCloseInfo) => void): () => void {
      if (disposed) return () => {};
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    onError(listener: (error: Error) => void): () => void {
      if (disposed) return () => {};
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    onBufferedAmountLow(listener: (amount: number) => void): () => void {
      if (disposed) return () => {};
      bufferedLowListeners.add(listener);
      return () => {
        bufferedLowListeners.delete(listener);
      };
    },
    setBufferedAmountLowThreshold(bytes: number): void {
      lowThreshold = normalizeThreshold(bytes);
      try {
        channel.bufferedAmountLowThreshold = lowThreshold;
      } catch {
        // ignore read-only mocks
      }
    },
    waitForBufferedAmountLow(waitOptions: WaitForBufferedAmountLowOptions = {}): Promise<void> {
      const signal = waitOptions.signal;
      if (signal?.aborted) {
        return Promise.reject(
          new TransportError("Waiting for DataChannel buffer aborted", "aborted", {
            cause: signal.reason,
          }),
        );
      }
      if (disposed || closed) {
        return Promise.reject(new TransportError("RTCDataChannel carrier is closed", "closed"));
      }
      if (bufferedAmount() <= lowThreshold) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let offClose: () => void = () => {};
        let offError: () => void = () => {};
        const onLow = (): void => finish();
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          bufferedLowListeners.delete(onLow);
          offClose();
          offError();
          signal?.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve();
        };
        const onAbort = (): void => {
          finish(
            new TransportError("Waiting for DataChannel buffer aborted", "aborted", {
              cause: signal?.reason,
            }),
          );
        };
        const timeoutMs = waitOptions.timeoutMs;
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(() => {
            finish(
              new TransportError(
                `Timed out waiting for DataChannel bufferedAmount <= ${lowThreshold}`,
                "request-failed",
              ),
            );
          }, timeoutMs);
        }
        bufferedLowListeners.add(onLow);
        offClose = carrier.onClose((info) => {
          const suffix = info.reason ? `: ${info.reason}` : "";
          finish(new TransportError(`RTCDataChannel carrier closed${suffix}`, "closed"));
        });
        offError = carrier.onError((error) => finish(error));
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    close,
    cleanup,
    dispose: cleanup,
  };

  return carrier;
}
