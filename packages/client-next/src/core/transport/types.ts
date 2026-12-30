/** Shared transport types for browser/desktop clients (LAN / P2P / Relay). Pure TypeScript, no React/DOM-only APIs beyond web standards. */

export type TransportKind = "lan" | "p2p" | "relay";

export type TransportState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed"
  | "closed";

export type TransportErrorCode =
  | "connect-timeout"
  | "aborted"
  | "connect-failed"
  | "not-connected"
  | "closed"
  | "superseded"
  | "no-adapter"
  | "unsupported"
  | "request-failed"
  | "p2p-disabled"
  | "p2p-unsupported"
  | "p2p-timeout"
  | "p2p-failed"
  | "p2p-session-not-found"
  | "unauthorized"
  | "forbidden"
  | "host-offline"
  | "unknown";

export interface TransportErrorOptions {
  cause?: unknown;
  kind?: TransportKind;
}

export class TransportError extends Error {
  readonly code: TransportErrorCode;
  readonly kind?: TransportKind;

  constructor(
    message: string,
    code: TransportErrorCode = "unknown",
    options: TransportErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TransportError";
    this.code = code;
    if (options.kind !== undefined) this.kind = options.kind;
  }
}

export function createAbortError(message = "Operation aborted", reason?: unknown): TransportError {
  return new TransportError(message, "aborted", reason !== undefined ? { cause: reason } : {});
}

export function toTransportError(
  error: unknown,
  code: TransportErrorCode = "unknown",
  message?: string,
): TransportError {
  if (error instanceof TransportError) return error;
  if (error instanceof Error) {
    return new TransportError(error.message || message || "Transport operation failed", code, {
      cause: error,
    });
  }
  if (typeof error === "string") {
    return new TransportError(error || message || "Transport operation failed", code);
  }
  return new TransportError(message ?? "Transport operation failed", code, { cause: error });
}

export interface TransportStateChange {
  readonly kind: TransportKind;
  readonly state: TransportState;
  readonly previousState: TransportState;
  readonly error?: Error;
  readonly timestamp: number;
}

export type TransportStateListener = (change: TransportStateChange) => void;

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

export type HttpHeaders = Record<string, string>;

export type HttpBody =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | URLSearchParams
  | ReadableStream<Uint8Array>;

export interface HttpRequest {
  method?: string;
  url?: string;
  path?: string;
  headers?: HttpHeaders;
  body?: HttpBody;
  signal?: AbortSignal;
}

export type TransportBody = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export interface HttpResponse {
  status: number;
  statusText?: string;
  headers: HttpHeaders;
  body: TransportBody;
  url?: string;
}

/* -------------------------------------------------------------------------- */
/* SSE                                                                        */
/* -------------------------------------------------------------------------- */

export interface SseRequest {
  url?: string;
  path?: string;
  method?: string;
  headers?: HttpHeaders;
  body?: HttpBody;
  signal?: AbortSignal;
  lastEventId?: string;
  withCredentials?: boolean;
}

export interface SseEvent {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

export interface SseStream extends AsyncIterable<SseEvent> {
  close(): void;
}

/* -------------------------------------------------------------------------- */
/* WebSocket                                                                  */
/* -------------------------------------------------------------------------- */

export interface WsRequest {
  url?: string;
  path?: string;
  protocols?: string | string[];
  headers?: HttpHeaders;
  signal?: AbortSignal;
}

export type WsData = string | Uint8Array | ArrayBuffer;

export interface WsOpenEventLike {
  type?: string;
}

export interface WsMessageEventLike {
  type?: string;
  data: WsData;
}

export interface WsCloseEventLike {
  type?: string;
  code: number;
  reason: string;
  wasClean?: boolean;
}

export interface WsErrorEventLike {
  type?: string;
  message?: string;
  error?: unknown;
}

export interface WsLike {
  readonly readyState?: number;
  readonly url?: string;
  binaryType?: string;
  send(data: WsData): void;
  close(code?: number, reason?: string): void;
  onopen?: ((event: WsOpenEventLike) => void) | null;
  onmessage?: ((event: WsMessageEventLike) => void) | null;
  onclose?: ((event: WsCloseEventLike) => void) | null;
  onerror?: ((event: WsErrorEventLike) => void) | null;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

/* -------------------------------------------------------------------------- */
/* Channel metadata                                                           */
/* -------------------------------------------------------------------------- */

export type ChannelType = "control" | "agent" | "http" | "sse" | "ws" | "bulk";

export interface ChannelMetadata {
  readonly id: string;
  readonly type: ChannelType;
  readonly transport?: TransportKind;
  readonly label?: string;
  readonly createdAt?: number;
  readonly attributes?: Record<string, string | number | boolean | null>;
}

export interface ChannelDescriptor extends ChannelMetadata {
  readonly maxPayloadBytes?: number;
  readonly ordered?: boolean;
  readonly reliable?: boolean;
  readonly streaming?: boolean;
}

export interface ChannelStats {
  readonly id: string;
  readonly type: ChannelType;
  readonly state?: TransportState;
  readonly createdAt: number;
  readonly lastActivityAt?: number;
  readonly messagesSent: number;
  readonly messagesReceived: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

/* -------------------------------------------------------------------------- */
/* Transport                                                                  */
/* -------------------------------------------------------------------------- */

export interface Transport {
  readonly kind: TransportKind;
  readonly state: TransportState;
  connect(signal?: AbortSignal): Promise<void>;
  close(): void | Promise<void>;
  request(request: HttpRequest): Promise<HttpResponse>;
  openSse(request: SseRequest): Promise<SseStream>;
  openWs(request: WsRequest): Promise<WsLike>;
  onStateChange(listener: TransportStateListener): () => void;
}
