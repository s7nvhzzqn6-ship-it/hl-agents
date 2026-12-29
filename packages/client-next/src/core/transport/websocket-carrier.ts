/**
 * WebSocket carrier for the shared binary multiplexed transport (`@hl/transport`).
 *
 * Protocol frames are carried as binary WebSocket messages (one encoded frame
 * per message). Incoming `ArrayBuffer` / typed-array / `Blob` messages are
 * decoded with `decodeFrame` and dispatched to frame listeners; `Blob`
 * conversion is async but strictly order-preserving (all messages are chained
 * through a single decode queue). Text messages are ignored by default because
 * transport v2 is binary-only (v1 JSON tunnels are a different protocol); an
 * optional `onTextMessage` hook is provided for diagnostics.
 *
 * The carrier is intentionally DOM/Web-standard only (no Node imports) so it
 * can be used from browser, PWA, Electron renderer, or worker contexts.
 */
import { decodeFrame, encodeFrame } from "@hl/transport";
import type { TransportFrame } from "@hl/transport";
import { TransportError, toTransportError } from "./types.ts";

/** Close information reported by a transport carrier. */
export interface CarrierCloseInfo {
  readonly code?: number;
  readonly reason?: string;
  readonly wasClean?: boolean;
  /** True when the close was initiated locally via `carrier.close()`. */
  readonly local?: boolean;
}

/**
 * Minimal carrier contract consumed by {@link HostTransportSession}.
 * A carrier only needs `send` + `onFrame`; lifecycle hooks are optional so
 * in-memory / WebRTC carriers can implement just the data path if desired.
 */
export interface TransportCarrier {
  send(frame: TransportFrame): void;
  onFrame(listener: (frame: TransportFrame) => void): () => void;
  onOpen?(listener: () => void): () => void;
  onClose?(listener: (info: CarrierCloseInfo) => void): () => void;
  onError?(listener: (error: Error) => void): () => void;
  readonly isOpen?: boolean;
  readonly isClosed?: boolean;
  close?(code?: number, reason?: string): void;
}

export interface WebSocketCarrierOptions {
  /** Called for every successfully decoded inbound frame. */
  onFrame?: (frame: TransportFrame) => void;
  /** Called for inbound text WebSocket messages (ignored otherwise). */
  onTextMessage?: (text: string) => void;
  /** Called when an inbound binary message cannot be decoded. */
  onProtocolError?: (error: Error) => void;
  onOpen?: () => void;
  onClose?: (info: CarrierCloseInfo) => void;
  onError?: (error: Error) => void;
}

export interface WebSocketCarrier extends TransportCarrier {
  readonly ws: WebSocket;
  readonly isOpen: boolean;
  readonly isClosed: boolean;
  send(frame: TransportFrame): void;
  onFrame(listener: (frame: TransportFrame) => void): () => void;
  onOpen(listener: () => void): () => void;
  onClose(listener: (info: CarrierCloseInfo) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  /** Close the underlying WebSocket (if still open) and release all listeners. */
  close(code?: number, reason?: string): void;
  /** Remove WebSocket event listeners and clear subscribers without closing the socket. */
  cleanup(): void;
  /** Alias for {@link cleanup}. */
  dispose(): void;
}

type Listener<T> = (value: T) => void;

function safeInvoke<T>(listener: Listener<T>, value: T): void {
  try {
    listener(value);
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

/**
 * Wrap a WebSocket as a carrier for `TransportMux`.
 *
 * Usage:
 * ```ts
 * const carrier = createWebSocketCarrier(ws);
 * const mux = new TransportMux({ send: (frame) => carrier.send(frame) });
 * const off = carrier.onFrame((frame) => mux.handleFrame(frame));
 * ```
 * The returned object's `cleanup()` removes every event listener registered on
 * the WebSocket and drops all carrier subscribers.
 */
export function createWebSocketCarrier(
  ws: WebSocket,
  options: WebSocketCarrierOptions = {},
): WebSocketCarrier {
  const frameListeners = new Set<Listener<TransportFrame>>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<Listener<CarrierCloseInfo>>();
  const errorListeners = new Set<Listener<Error>>();

  if (options.onFrame) frameListeners.add(options.onFrame);
  if (options.onOpen) openListeners.add(options.onOpen);
  if (options.onClose) closeListeners.add(options.onClose);
  if (options.onError) errorListeners.add(options.onError);

  const initialReadyState = (ws as { readyState?: number }).readyState;
  let open = initialReadyState === undefined || initialReadyState === 1;
  let closed = initialReadyState === 2 || initialReadyState === 3;
  let disposed = false;
  let closeRequested = false;
  let domListenersAttached = false;

  // DOM messaging: binary frames must come back as ArrayBuffer.
  try {
    if (ws.binaryType !== "arraybuffer") ws.binaryType = "arraybuffer";
  } catch {
    // Some mock/fake sockets expose a read-only binaryType; ignore.
  }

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
    let frame: TransportFrame;
    try {
      frame = decodeFrame(bytes);
    } catch (error) {
      reportProtocolError(error);
      return;
    }
    emitFrame(frame);
  };

  // All inbound binary messages flow through one promise chain so Blob
  // conversion cannot reorder frames relative to ArrayBuffer messages.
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
      for (const listener of [...openListeners]) {
        try {
          listener();
        } catch {
          // ignore listener errors
        }
      }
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
    const message = info.message || cause?.message || "WebSocket error";
    emitError(new TransportError(message, "unknown", cause ? { cause } : {}));
  };

  const bindings: Array<{ type: string; listener: (event: unknown) => void }> = [];
  const previousHandlers = new Map<string, unknown>();

  const addDomListener = (type: string, listener: (event: unknown) => void): void => {
    bindings.push({ type, listener });
    if (typeof ws.addEventListener === "function") {
      ws.addEventListener(type, listener as EventListener);
      return;
    }
    const prop = `on${type}`;
    const target = ws as unknown as Record<string, unknown>;
    if (!previousHandlers.has(prop)) previousHandlers.set(prop, target[prop] ?? null);
    target[prop] = listener;
  };

  const removeDomListeners = (): void => {
    if (!domListenersAttached && bindings.length === 0) return;
    domListenersAttached = false;
    const target = ws as unknown as Record<string, unknown>;
    for (const binding of bindings) {
      if (typeof ws.removeEventListener === "function") {
        try {
          ws.removeEventListener(binding.type, binding.listener as EventListener);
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
  domListenersAttached = true;

  const clearSubscribers = (): void => {
    frameListeners.clear();
    openListeners.clear();
    closeListeners.clear();
    errorListeners.clear();
  };

  const finishRemoteClose = (info: CarrierCloseInfo): void => {
    if (disposed) return;
    open = false;
    closed = true;
    domListenersAttached = false;
    removeDomListeners();
    for (const listener of [...closeListeners]) safeInvoke(listener, info);
    disposed = true;
    clearSubscribers();
  };

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    domListenersAttached = false;
    removeDomListeners();
    clearSubscribers();
  };

  const close = (code = 1000, reason = ""): void => {
    if (closeRequested || disposed) return;
    closeRequested = true;
    const wasClosed = closed;
    open = false;
    closed = true;
    domListenersAttached = false;
    removeDomListeners();
    if (!wasClosed) {
      try {
        const readyState = (ws as { readyState?: number }).readyState;
        if (readyState === undefined || readyState === 0 || readyState === 1) {
          ws.close(code, reason);
        }
      } catch {
        // Ignore close errors (socket may already be closing/closed).
      }
    }
    const info: CarrierCloseInfo = { code, reason, wasClean: true, local: true };
    for (const listener of [...closeListeners]) safeInvoke(listener, info);
    disposed = true;
    clearSubscribers();
  };

  return {
    ws,
    get isOpen() {
      return open && !disposed;
    },
    get isClosed() {
      return closed || disposed;
    },
    send(frame: TransportFrame): void {
      if (closed || disposed || closeRequested) {
        throw new TransportError("WebSocket carrier is closed", "closed");
      }
      const encoded = encodeFrame(frame);
      // Copy into a Uint8Array backed by a plain ArrayBuffer so the DOM send()
      // overload accepts it regardless of the typed-array buffer generic.
      const buffer = new ArrayBuffer(encoded.byteLength);
      const view = new Uint8Array(buffer);
      view.set(encoded);
      try {
        ws.send(view);
      } catch (error) {
        const failure = new TransportError("Failed to send transport frame over WebSocket", "closed", {
          cause: error,
        });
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
    close,
    cleanup,
    dispose: cleanup,
  };
}
