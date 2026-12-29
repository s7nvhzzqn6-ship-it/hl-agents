/**
 * WebSocket carrier for transport v2.
 *
 * A carrier is the minimal byte/frame transport underneath {@link TransportMux}:
 * it encodes outbound {@link TransportFrame}s into binary WebSocket messages and
 * decodes inbound binary messages back into frames. Text messages are not part
 * of the v2 wire protocol and are ignored (or rejected) by default.
 */
import type WebSocket from "ws";
import {
  FRAME_HEADER_SIZE,
  MAX_FRAME_PAYLOAD_BYTES,
  TransportFrameError,
  decodeFrame,
  encodeFrame,
} from "@hl/transport";
import type { TransportFrame } from "@hl/transport";

/** Close metadata reported by a carrier. */
export interface TransportCarrierCloseInfo {
  code: number;
  reason: string;
  wasClean: boolean;
}

/**
 * Minimal carrier contract consumed by {@link TransportMux}. Any transport
 * capable of carrying framed messages (WebSocket relay, WebRTC data channel,
 * in-memory loopback) can implement it.
 */
export interface TransportCarrier {
  readonly closed: boolean;
  /** Sends one frame. Throws when the carrier is closed or the frame is invalid. */
  send(frame: TransportFrame): void;
  /** Registers a frame listener; returns an unsubscribe function. */
  onFrame(listener: (frame: TransportFrame) => void): () => void;
  /** Registers a close listener; returns an unsubscribe function. */
  onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void;
  /** Registers an error listener; returns an unsubscribe function. */
  onError(listener: (error: Error) => void): () => void;
  /** Initiates a carrier close. */
  close(code?: number, reason?: string): void;
}

/** Options for {@link createWebSocketCarrier}. */
export interface WebSocketCarrierOptions {
  /** Maximum accepted/emitted encoded frame size in bytes (header included). */
  maxFrameBytes?: number;
  /** What to do with inbound text messages: ignore (default) or reject. */
  textMessages?: "ignore" | "reject";
  /** Called for ignored inbound text messages (useful for diagnostics/tests). */
  onTextMessage?: (text: string) => void;
  /** Close the WebSocket with 1009 when an oversized frame arrives. Default true. */
  closeOnOversizedFrame?: boolean;
  /** Close the WebSocket with 1002 when a malformed binary frame arrives. Default false. */
  closeOnInvalidFrame?: boolean;
}

const DEFAULT_MAX_FRAME_BYTES = FRAME_HEADER_SIZE + MAX_FRAME_PAYLOAD_BYTES;

function rawDataToBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Buffer.concat((data as unknown[]).map((item) => rawDataToBuffer(item)));
  }
  if (typeof data === "string") return Buffer.from(data, "utf8");
  return Buffer.alloc(0);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

class WebSocketTransportCarrier implements TransportCarrier {
  private readonly ws: WebSocket;
  private readonly maxFrameBytes: number;
  private readonly textMessages: "ignore" | "reject";
  private readonly onTextMessage?: (text: string) => void;
  private readonly closeOnOversizedFrame: boolean;
  private readonly closeOnInvalidFrame: boolean;

  private readonly frameListeners = new Set<(frame: TransportFrame) => void>();
  private readonly closeListeners = new Set<(info: TransportCarrierCloseInfo) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  private pendingFrames: TransportFrame[] = [];
  private closeInfo: TransportCarrierCloseInfo | null = null;
  private closedFlag = false;
  private closeDispatched = false;
  private detached = false;

  private readonly handleMessage = (data: unknown, isBinary: boolean): void => {
    if (this.closedFlag) return;
    const buffer = rawDataToBuffer(data);
    if (!isBinary) {
      const text = buffer.toString("utf8");
      try {
        this.onTextMessage?.(text);
      } catch {
        // ignore diagnostics callback errors
      }
      if (this.textMessages === "reject") {
        this.emitError(new Error("transport v2 does not accept text frames"));
        this.closeWithCode(1003, "text frames unsupported");
      }
      return;
    }

    if (buffer.byteLength > this.maxFrameBytes) {
      this.emitError(
        new TransportFrameError(
          "PAYLOAD_TOO_LARGE",
          `incoming frame of ${buffer.byteLength} bytes exceeds ${this.maxFrameBytes} byte limit`,
        ),
      );
      if (this.closeOnOversizedFrame) this.closeWithCode(1009, "frame too large");
      return;
    }

    let frame: TransportFrame;
    try {
      frame = decodeFrame(buffer);
    } catch (error) {
      this.emitError(toError(error));
      if (this.closeOnInvalidFrame) this.closeWithCode(1002, "invalid frame");
      return;
    }

    if (this.frameListeners.size === 0) {
      this.pendingFrames.push(frame);
      return;
    }
    this.dispatchFrame(frame);
  };

  private readonly handleClose = (code: number, reason: Buffer): void => {
    this.closedFlag = true;
    this.detachSocket();
    const closeInfo: TransportCarrierCloseInfo = {
      code,
      reason: reason.toString("utf8"),
      wasClean: code === 1000 || code === 1001,
    };
    this.closeInfo = closeInfo;
    this.pendingFrames = [];
    this.dispatchClose(closeInfo);
  };

  private readonly handleError = (error: Error): void => {
    this.emitError(toError(error));
  };

  constructor(ws: WebSocket, options: WebSocketCarrierOptions = {}) {
    this.ws = ws;
    const requested = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (!Number.isInteger(requested) || requested < FRAME_HEADER_SIZE) {
      throw new TransportFrameError(
        "INVALID_FIELD",
        `maxFrameBytes must be an integer >= ${FRAME_HEADER_SIZE}, got ${String(options.maxFrameBytes)}`,
      );
    }
    this.maxFrameBytes = requested;
    this.textMessages = options.textMessages ?? "ignore";
    this.onTextMessage = options.onTextMessage;
    this.closeOnOversizedFrame = options.closeOnOversizedFrame ?? true;
    this.closeOnInvalidFrame = options.closeOnInvalidFrame ?? false;

    if (ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) {
      this.closedFlag = true;
      this.closeInfo = {
        code: 1006,
        reason: "socket already closed",
        wasClean: false,
      };
    } else {
      ws.on("message", this.handleMessage);
      ws.on("error", this.handleError);
      ws.on("close", this.handleClose);
    }
  }

  get closed(): boolean {
    return (
      this.closedFlag ||
      this.ws.readyState === this.ws.CLOSING ||
      this.ws.readyState === this.ws.CLOSED
    );
  }

  send(frame: TransportFrame): void {
    if (this.ws.readyState !== this.ws.OPEN) {
      throw new TransportFrameError("INVALID_INPUT", "carrier WebSocket is not open");
    }
    const encoded = encodeFrame(frame);
    if (encoded.byteLength > this.maxFrameBytes) {
      throw new TransportFrameError(
        "PAYLOAD_TOO_LARGE",
        `outgoing frame of ${encoded.byteLength} bytes exceeds ${this.maxFrameBytes} byte limit`,
      );
    }
    this.ws.send(encoded, { binary: true }, (error) => {
      if (error) this.emitError(toError(error));
    });
  }

  onFrame(listener: (frame: TransportFrame) => void): () => void {
    this.frameListeners.add(listener);
    if (this.pendingFrames.length > 0) {
      const queued = this.pendingFrames;
      this.pendingFrames = [];
      for (const frame of queued) {
        try {
          listener(frame);
        } catch (error) {
          this.emitError(toError(error));
        }
      }
    }
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void {
    this.closeListeners.add(listener);
    if (this.closeInfo) {
      const info = this.closeInfo;
      queueMicrotask(() => {
        if (this.closeListeners.has(listener)) listener(info);
      });
    }
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  close(code = 1000, reason = ""): void {
    this.closedFlag = true;
    this.closeWithCode(code, reason);
  }

  private closeWithCode(code: number, reason: string): void {
    const ws = this.ws;
    if (ws.readyState === ws.CLOSED || ws.readyState === ws.CLOSING) return;
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
  }

  private dispatchFrame(frame: TransportFrame): void {
    for (const listener of Array.from(this.frameListeners)) {
      try {
        listener(frame);
      } catch (error) {
        this.emitError(toError(error));
      }
    }
  }

  private dispatchClose(info: TransportCarrierCloseInfo): void {
    if (this.closeDispatched) return;
    this.closeDispatched = true;
    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener(info);
      } catch (error) {
        this.emitError(toError(error));
      }
    }
  }

  private emitError(error: Error): void {
    for (const listener of Array.from(this.errorListeners)) {
      try {
        listener(error);
      } catch {
        // listener errors must not break the carrier
      }
    }
  }

  private detachSocket(): void {
    if (this.detached) return;
    this.detached = true;
    try {
      this.ws.off("message", this.handleMessage);
      this.ws.off("error", this.handleError);
    } catch {
      // ignore
    }
  }
}

/** Wraps a `ws` WebSocket as a transport v2 carrier. */
export function createWebSocketCarrier(
  ws: WebSocket,
  options: WebSocketCarrierOptions = {},
): TransportCarrier {
  return new WebSocketTransportCarrier(ws, options);
}
