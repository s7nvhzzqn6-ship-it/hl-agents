/**
 * Browser/desktop client transport session (protocol v2) over `@hl/transport`'s
 * binary multiplexer, aligned with the Host transport implementation
 * (`packages/host/src/transport/host-transport.ts`).
 *
 * ## Channel payload protocol
 *
 * Every mux DATA stream is a sequence of records with a 5-byte header (see
 * `records.ts`):
 *
 * ```text
 * [kind: u8][payloadLength: u32 BE][payload bytes]
 * ```
 *
 * Kinds: `1 TEXT` (UTF-8), `2 BINARY`, `3 END` (request half-close),
 * `4 CLOSE` (JSON `{ code, reason }` WS close notification), `5 RESPONSE`
 * (JSON `{ status, headers }` HTTP/SSE response head).
 *
 * Records may be split across multiple mux DATA frames and multiple records
 * may arrive in one DATA frame; each channel has an incremental
 * `ChannelRecordDecoder`.
 *
 * ### `http` channel
 * - OPEN metadata: `{ method, path, headers }`.
 * - Client → Host request body: `BINARY` records followed by an `END` record
 *   (an `END` record is always sent, even for an empty body or for methods
 *   where the Host may already have ended the request).
 * - Host → Client response: a `RESPONSE` record (`{ status, headers }`, where
 *   header values may be strings or string arrays), then `BINARY` records
 *   carrying response body bytes, then channel `CLOSE` to finish the stream.
 *   An empty body/HEAD response is `RESPONSE` followed by `CLOSE`.
 *
 * ### `sse` channel
 * - OPEN metadata: `{ method, path, headers, lastEventId?, withCredentials? }`.
 *   `lastEventId` is also sent as `Last-Event-ID` when not already in headers.
 * - Client → Host request body: same `BINARY` + `END` records as `http`.
 * - Host → Client: `RESPONSE` record first, then `BINARY` record payloads are
 *   raw `text/event-stream` bytes fed into `sseParse` across chunk boundaries.
 *   Channel `CLOSE` ends the stream.
 *
 * ### `ws` channel
 * - OPEN metadata: `{ path, headers, protocols? }`.
 * - Both directions use `TEXT` records for UTF-8 WebSocket text messages,
 *   `BINARY` records for binary WebSocket messages, and a `CLOSE` record
 *   (`{ code, reason }`) to notify the peer of a WebSocket close. One record
 *   is one WebSocket message; large messages are carried as one large record
 *   split across multiple mux DATA frames and reassembled by the decoder.
 * - On a remote `CLOSE` record the client emits the WebSocket `close` event
 *   with the decoded code/reason (and sends a channel `CLOSE` to finish). On a
 *   local `ws.close(code, reason)` the client sends a `CLOSE` record (so the
 *   Host closes the upstream WebSocket with that code/reason) and then closes
 *   the mux channel.
 *
 * ### `agent` channel
 * - OPEN metadata: caller supplied object (optional).
 * - Both directions use `TEXT` records for UTF-8 text (for example JSON
 *   strings) and `BINARY` records for opaque binary payloads. Incoming
 *   records are decoded and their payload bytes are delivered to
 *   `AgentChannelHandle.onMessage` listeners. `END`/`CLOSE` records close the
 *   channel gracefully.
 *
 * ### Lifecycle / errors
 * - `OPEN_ACK` resolves open waiters; `DATA` records are routed per channel;
 *   graceful channel `CLOSE` ends streams/sockets; peer `RESET` rejects pending
 *   operations with a `TransportError` (`request-failed`), peer `CANCEL` with
 *   `aborted`, and an `ERROR` frame with its decoded message (also
 *   `request-failed`).
 * - Local `AbortSignal` aborts send `CANCEL` and reject the pending operation
 *   with a `TransportError` (`aborted`).
 * - Closing the session or losing the carrier rejects every pending request,
 *   open waiter, stream and socket with a `TransportError` (`closed` /
 *   `request-failed`).
 *
 * This module is browser-safe: only Web-standard APIs (WebSocket,
 * ReadableStream, AbortController, Blob, TextEncoder/Decoder, DataView) are
 * used.
 */
import {
  ChannelType as WireChannelType,
  FrameType,
  TRANSPORT_MAX_CHUNK_BYTES,
  TransportMux,
  TransportMuxError,
} from "@hl/transport";
import type { ChannelSnapshot, TransportFrame } from "@hl/transport";
import {
  CHANNEL_RECORD_HEADER_BYTES,
  CHANNEL_RECORD_KIND,
  ChannelRecordDecoder,
  DEFAULT_MAX_RECORD_BYTES,
  decodeCloseRecord,
  decodeResponseRecord,
  encodeBinaryRecord,
  encodeCloseRecord,
  encodeEndRecord,
  encodeTextRecord,
} from "./records.ts";
import type { ChannelRecord, DecodedResponseRecord } from "./records.ts";
import { sseParse } from "./streams.ts";
import { TransportError, createAbortError, toTransportError } from "./types.ts";
import type {
  HttpBody,
  HttpHeaders,
  HttpRequest,
  HttpResponse,
  SseEvent,
  SseRequest,
  SseStream,
  Transport,
  TransportErrorCode,
  TransportKind,
  TransportState,
  TransportStateChange,
  TransportStateListener,
  WsCloseEventLike,
  WsData,
  WsErrorEventLike,
  WsLike,
  WsMessageEventLike,
  WsOpenEventLike,
  WsRequest,
} from "./types.ts";
import { createWebSocketCarrier } from "./websocket-carrier.ts";
import type { CarrierCloseInfo, TransportCarrier } from "./websocket-carrier.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Max binary payload per body record so the 5-byte header fits one 16 KiB mux chunk. */
const MAX_BODY_RECORD_PAYLOAD = Math.max(1, TRANSPORT_MAX_CHUNK_BYTES - CHANNEL_RECORD_HEADER_BYTES);

export interface HostTransportSessionOptions {
  /** Transport kind reported in state changes/errors. Defaults to `"relay"`. */
  kind?: TransportKind;
  /** Mux role (local channel id parity). Defaults to `"client"`. */
  role?: "client" | "server";
  /** Maximum time to wait for the carrier/socket to open in `connect()`. Default 10s. */
  connectTimeoutMs?: number;
  /** Passed through to `TransportMux` (default true). */
  autoCredit?: boolean;
  /** Maximum accepted channel record payload size. Default 16 MiB (matches Host). */
  maxRecordBytes?: number;
  /** 应用层 PING 发送间隔（毫秒）；`0` 关闭心跳探测。默认 15000。 */
  heartbeatIntervalMs?: number;
  /** 发出 PING 后等待任意入站帧/PONG 的最长时间（毫秒）；超时判定链路失效。默认 10000。 */
  heartbeatTimeoutMs?: number;
}

export interface AgentChannelHandle {
  readonly channelId: number;
  readonly metadata?: Record<string, unknown>;
  readonly closed: boolean;
  send(payload: Uint8Array | string | ArrayBuffer): void;
  onMessage(listener: (payload: Uint8Array) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(reason?: string): void;
}

interface BaseChannelEntry {
  readonly id: number;
  readonly kind: "http" | "sse" | "ws" | "agent";
  readonly decoder: ChannelRecordDecoder;
  done: boolean;
  cleanup?: () => void;
}

interface HttpChannelEntry extends BaseChannelEntry {
  readonly kind: "http";
  readonly body: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  bodyClosed: boolean;
  headReceived: boolean;
  responseSettled: boolean;
  resolveResponse: (response: HttpResponse) => void;
  rejectResponse: (error: Error) => void;
}

interface SseChannelEntry extends BaseChannelEntry {
  readonly kind: "sse";
  readonly rawBody: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  bodyClosed: boolean;
  headReceived: boolean;
  responseSettled: boolean;
  resolveResponse: (head: DecodedResponseRecord) => void;
  rejectResponse: (error: Error) => void;
}

interface WsChannelEntry extends BaseChannelEntry {
  readonly kind: "ws";
  readonly socket: ChannelWebSocket;
  pendingMessages: WsMessageEventLike[];
  openStarted: boolean;
  openEventDispatched: boolean;
  openTimer?: ReturnType<typeof setTimeout>;
  localCloseCode?: number;
  localCloseReason?: string;
}

interface AgentChannelEntry extends BaseChannelEntry {
  readonly kind: "agent";
  messageListeners: Set<(payload: Uint8Array) => void>;
  closeListeners: Set<(error?: Error) => void>;
}

type ChannelEntry = HttpChannelEntry | SseChannelEntry | WsChannelEntry | AgentChannelEntry;

interface OpenWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface ConnectWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface WsSocketCallbacks {
  send: (data: WsData) => void;
  close: (code?: number, reason?: string) => void;
}

/** Client-side WsLike implementation backed by a `ws` mux channel. */
class ChannelWebSocket implements WsLike {
  readyState = 0;
  binaryType = "arraybuffer";
  readonly url: string;
  onopen: ((event: WsOpenEventLike) => void) | null = null;
  onmessage: ((event: WsMessageEventLike) => void) | null = null;
  onclose: ((event: WsCloseEventLike) => void) | null = null;
  onerror: ((event: WsErrorEventLike) => void) | null = null;

  private readonly callbacks: WsSocketCallbacks;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string, callbacks: WsSocketCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  send(data: WsData): void {
    if (this.readyState !== 1) {
      throw new TransportError("WebSocket channel is not open", "closed");
    }
    this.callbacks.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 2;
    this.callbacks.close(code, reason);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  markOpen(): void {
    if (this.readyState === 0) this.readyState = 1;
  }

  emitOpen(): void {
    this.dispatch("open", { type: "open" });
  }

  emitMessage(event: WsMessageEventLike): void {
    this.dispatch("message", event);
  }

  emitError(event: WsErrorEventLike): void {
    this.dispatch("error", event);
  }

  emitClose(event: WsCloseEventLike): void {
    this.readyState = 3;
    this.dispatch("close", event);
  }

  private dispatch(type: string, event: unknown): void {
    try {
      if (type === "open") this.onopen?.(event as WsOpenEventLike);
      else if (type === "message") this.onmessage?.(event as WsMessageEventLike);
      else if (type === "close") this.onclose?.(event as WsCloseEventLike);
      else if (type === "error") this.onerror?.(event as WsErrorEventLike);
    } catch {
      // Handler failures must not break the channel pipeline.
    }
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }
}

/** SSE stream backed by a mux channel's raw DATA stream. */
class HostMuxSseStream implements SseStream {
  private readonly abort = new AbortController();
  private readonly body: ReadableStream<Uint8Array>;
  private readonly lastEventId: string | undefined;
  private readonly onClose: () => void;
  private closed = false;
  private iterator: AsyncGenerator<SseEvent, void, void> | null = null;

  constructor(
    body: ReadableStream<Uint8Array>,
    lastEventId: string | undefined,
    onClose: () => void,
  ) {
    this.body = body;
    this.lastEventId = lastEventId;
    this.onClose = onClose;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.abort.signal.aborted) this.abort.abort();
    try {
      void this.body.cancel().catch(() => {});
    } catch {
      // Stream may already be closed/errored.
    }
    this.onClose();
  }

  [Symbol.asyncIterator](): AsyncIterator<SseEvent> {
    if (!this.iterator) this.iterator = this.iterate();
    return this.iterator;
  }

  private async *iterate(): AsyncGenerator<SseEvent, void, void> {
    let completed = false;
    try {
      const options =
        this.lastEventId !== undefined
          ? { signal: this.abort.signal, lastEventId: this.lastEventId }
          : { signal: this.abort.signal };
      for await (const event of sseParse(this.body, options)) {
        if (this.closed) return;
        yield event;
      }
      completed = true;
    } catch (error) {
      if (this.closed) return;
      throw error;
    } finally {
      if (!completed && !this.closed) {
        // Consumer stopped iterating early (break/return): close the channel.
        this.close();
      } else if (completed) {
        this.closed = true;
      }
    }
  }
}

function isTransportCarrier(value: WebSocket | TransportCarrier): value is TransportCarrier {
  const candidate = value as Partial<TransportCarrier> & Partial<WebSocket>;
  return typeof candidate.onFrame === "function" && typeof candidate.send === "function";
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function"
  );
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError("Operation aborted", signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError("Operation aborted", signal?.reason));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function headerExists(headers: HttpHeaders, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function toHttpHeaders(raw: Record<string, string | string[]>): HttpHeaders {
  const headers: HttpHeaders = {};
  for (const [key, value] of Object.entries(raw)) {
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

async function* iterateHttpBody(
  body: HttpBody,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void, void> {
  if (signal?.aborted) throw createAbortError("Request body aborted", signal.reason);

  if (typeof body === "string") {
    if (body.length > 0) yield encoder.encode(body);
    return;
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > 0) yield body;
    return;
  }
  if (body instanceof ArrayBuffer) {
    if (body.byteLength > 0) yield new Uint8Array(body);
    return;
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    const text = body.toString();
    if (text.length > 0) yield encoder.encode(text);
    return;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const buffer = await body.arrayBuffer();
    if (signal?.aborted) throw createAbortError("Request body aborted", signal.reason);
    if (buffer.byteLength > 0) yield new Uint8Array(buffer);
    return;
  }
  if (isReadableStream(body)) {
    const reader = body.getReader();
    const onAbort = (): void => {
      void reader.cancel(signal?.reason).catch(() => {});
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      for (;;) {
        if (signal?.aborted) throw createAbortError("Request body aborted", signal.reason);
        const result = await reader.read();
        if (result.done) break;
        if (signal?.aborted) throw createAbortError("Request body aborted", signal.reason);
        if (result.value.byteLength > 0) yield result.value;
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      try {
        reader.releaseLock();
      } catch {
        // ignore release errors
      }
    }
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function decodeErrorPayload(payload: Uint8Array): { message?: string } {
  if (payload.byteLength === 0) return {};
  const text = decoder.decode(payload).trim();
  if (text.length === 0) return {};
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (typeof record.message === "string") return { message: record.message };
        if (typeof record.reason === "string") return { message: record.reason };
      }
    } catch {
      // Fall through to plain text.
    }
  }
  return { message: text };
}

/**
 * A single WebSocket carrier session over the binary channel multiplexer.
 * Implements the shared client `Transport` interface (`request`, `openSse`,
 * `openWs`, `connect`, `close`, `onStateChange`).
 */
export class HostTransportSession implements Transport {
  readonly kind: TransportKind;
  readonly mux: TransportMux;

  private readonly carrier: TransportCarrier;
  private readonly connectTimeoutMs: number;
  private readonly maxRecordBytes: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatSentAt = 0;
  private heartbeatAwaitingPong = false;
  private lastInboundAt = 0;
  private readonly stateListeners = new Set<TransportStateListener>();
  private readonly channels = new Map<number, ChannelEntry>();
  private readonly pendingOpens = new Map<number, OpenWaiter>();
  private readonly connectWaiters = new Set<ConnectWaiter>();
  private readonly subscriptions: Array<() => void> = [];
  private readonly outbound: TransportFrame[] = [];

  private outboundScheduled = false;
  private _state: TransportState;
  private _closing = false;
  private _closedByUser = false;
  private _lastError: Error | null = null;
  private defaultAgentEntry: AgentChannelEntry | undefined;

  constructor(source: WebSocket | TransportCarrier, options: HostTransportSessionOptions = {}) {
    this.kind = options.kind ?? "relay";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 10_000;

    const carrier = isTransportCarrier(source) ? source : createWebSocketCarrier(source);
    this.carrier = carrier;

    if (carrier.isClosed === true) this._state = "closed";
    else if (carrier.isOpen === false) this._state = "connecting";
    else this._state = "connected";

    this.mux = new TransportMux({
      role: options.role ?? "client",
      send: (frame) => this.queueFrame(frame),
      autoFlush: true,
      autoCredit: options.autoCredit ?? true,
    });

    this.subscriptions.push(
      this.mux.on("openAck", (channel) => this.handleOpenAck(channel)),
      this.mux.on("data", (channel, payload) => this.handleData(channel, payload)),
      this.mux.on("close", (channel) => this.handleMuxClose(channel)),
      this.mux.on("reset", (channel, reason) => this.handleMuxReset(channel, reason)),
      this.mux.on("cancel", (channel) => this.handleMuxCancel(channel)),
      this.mux.on("pong", () => this.handlePong()),
      this.mux.on("error", (error) => this.handleMuxError(error)),
    );

    if (carrier.onFrame) {
      this.subscriptions.push(carrier.onFrame((frame) => this.handleInboundFrame(frame)));
    }
    if (carrier.onOpen) {
      this.subscriptions.push(carrier.onOpen(() => this.handleCarrierOpen()));
    }
    if (carrier.onClose) {
      this.subscriptions.push(carrier.onClose((info) => this.handleCarrierClose(info)));
    }
    if (carrier.onError) {
      this.subscriptions.push(carrier.onError((error) => this.handleCarrierError(error)));
    }
    if (this._state === "connected") {
      this.startHeartbeat();
    }
  }

  get state(): TransportState {
    return this._state;
  }

  get lastError(): Error | null {
    return this._lastError;
  }

  onStateChange(listener: TransportStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError("Transport connect aborted", signal.reason));
    }
    if (this._state === "connected") return Promise.resolve();
    if (this._state === "closed") {
      return Promise.reject(this.makeError("Transport session is closed", "closed"));
    }
    if (this._state === "failed") {
      return Promise.reject(
        this._lastError ?? this.makeError("Transport connection failed", "connect-failed"),
      );
    }
    if (this.carrier.isClosed === true) {
      const error = this.makeError("Transport carrier is closed", "connect-failed");
      this.failConnection(error);
      return Promise.reject(error);
    }
    if (this.carrier.isOpen === true) {
      this.handleCarrierOpen();
      return Promise.resolve();
    }
    if (this._state === "idle" || this._state === "reconnecting") {
      this.setState("connecting");
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: ConnectWaiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        cleanup: () => {},
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError("Transport connect aborted", signal?.reason));
      };
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
        this.connectWaiters.delete(waiter);
      };
      waiter.cleanup = cleanup;
      if (this.connectTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          const error = this.makeError(
            `Transport connection timed out after ${this.connectTimeoutMs}ms`,
            "connect-timeout",
          );
          // failConnection rejects every pending connect waiter including this one.
          this.failConnection(error);
        }, this.connectTimeoutMs);
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.connectWaiters.add(waiter);
      if (this._state === "connected") waiter.resolve();
    });
  }

  close(): void {
    if (this._closedByUser) return;
    this._closedByUser = true;
    this._closing = true;
    const error = this.makeError("Transport session closed", "closed");
    this.outbound.length = 0;
    this.outboundScheduled = false;
    this.teardownEntries(error);
    this.settleConnectWaiters(error);
    this.cleanupSubscriptions();
    try {
      this.carrier.close?.(1000, "transport closed");
    } catch {
      // ignore carrier close errors
    }
    this._closing = false;
    this.setState("closed");
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    this.requireConnected();
    const signal = request.signal;
    if (signal?.aborted) throw createAbortError("HTTP request aborted", signal.reason);

    const method = (request.method ?? "GET").toUpperCase();
    const path = request.path ?? request.url ?? "/";
    const headers: HttpHeaders = { ...(request.headers ?? {}) };

    let snapshot: ChannelSnapshot;
    try {
      snapshot = this.mux.openChannel(WireChannelType.Http, { method, path, headers });
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "Failed to open HTTP channel");
    }

    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let entryRef: HttpChannelEntry | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        if (entryRef) entryRef.controller = controller;
      },
      cancel: (reason) => {
        if (!entryRef || entryRef.done) return;
        this.abortEntry(
          entryRef,
          this.makeError("HTTP response stream canceled", "aborted", reason),
          "response stream canceled",
        );
      },
    });

    let resolveResponse!: (response: HttpResponse) => void;
    let rejectResponse!: (error: Error) => void;
    const responsePromise = new Promise<HttpResponse>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });

    const entry: HttpChannelEntry = {
      id: snapshot.id,
      kind: "http",
      done: false,
      decoder: new ChannelRecordDecoder(this.maxRecordBytes),
      body,
      controller: controllerRef,
      bodyClosed: false,
      headReceived: false,
      responseSettled: false,
      resolveResponse,
      rejectResponse,
    };
    entryRef = entry;
    this.channels.set(entry.id, entry);
    this.attachAbort(entry, signal, "HTTP request");
    void this.pumpRequestPayload(entry, request.body, signal, "HTTP request");
    return responsePromise;
  }

  async openSse(request: SseRequest): Promise<SseStream> {
    this.requireConnected();
    const signal = request.signal;
    if (signal?.aborted) throw createAbortError("SSE open aborted", signal.reason);

    const method = (request.method ?? "GET").toUpperCase();
    const path = request.path ?? request.url ?? "/api/events";
    const headers: HttpHeaders = { ...(request.headers ?? {}) };
    if (request.lastEventId !== undefined && !headerExists(headers, "last-event-id")) {
      headers["Last-Event-ID"] = request.lastEventId;
    }
    const metadata: Record<string, unknown> = { method, path, headers };
    if (request.lastEventId !== undefined) metadata.lastEventId = request.lastEventId;
    if (request.withCredentials !== undefined) metadata.withCredentials = request.withCredentials;

    let snapshot: ChannelSnapshot;
    try {
      snapshot = this.mux.openChannel(WireChannelType.Sse, metadata);
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "Failed to open SSE channel");
    }

    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
      },
    });

    let resolveResponse!: (head: DecodedResponseRecord) => void;
    let rejectResponse!: (error: Error) => void;
    const responsePromise = new Promise<DecodedResponseRecord>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });

    const entry: SseChannelEntry = {
      id: snapshot.id,
      kind: "sse",
      done: false,
      decoder: new ChannelRecordDecoder(this.maxRecordBytes),
      rawBody,
      controller: controllerRef,
      bodyClosed: false,
      headReceived: false,
      responseSettled: false,
      resolveResponse,
      rejectResponse,
    };
    this.channels.set(entry.id, entry);
    this.attachAbort(entry, signal, "SSE request");
    void this.pumpRequestPayload(entry, request.body, signal, "SSE request");

    try {
      await Promise.all([this.waitForOpen(entry.id), responsePromise]);
    } catch (error) {
      if (!entry.done) {
        this.abortEntry(
          entry,
          this.normalizeError(error, "request-failed", "SSE open failed"),
          "open failed",
        );
      }
      throw this.normalizeError(error, "request-failed", "SSE open failed");
    }

    return new HostMuxSseStream(rawBody, request.lastEventId, () => {
      if (!entry.done && this.channels.get(entry.id) === entry) {
        this.abortEntry(entry, this.makeError("SSE stream closed", "aborted"), "sse stream closed");
      }
    });
  }

  /** Convenience async generator over `openSse()` that closes the stream in `finally`. */
  async *openSseStream(request: SseRequest): AsyncGenerator<SseEvent, void, void> {
    const stream = await this.openSse(request);
    try {
      for await (const event of stream) yield event;
    } finally {
      stream.close();
    }
  }

  async openWs(request: WsRequest): Promise<WsLike> {
    this.requireConnected();
    const signal = request.signal;
    if (signal?.aborted) throw createAbortError("WebSocket open aborted", signal.reason);

    const path = request.path ?? request.url ?? "/";
    const metadata: Record<string, unknown> = { path, headers: { ...(request.headers ?? {}) } };
    if (request.protocols !== undefined) metadata.protocols = request.protocols;

    let snapshot: ChannelSnapshot;
    try {
      snapshot = this.mux.openChannel(WireChannelType.Ws, metadata);
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "Failed to open WebSocket channel");
    }

    let entry!: WsChannelEntry;
    const socket = new ChannelWebSocket(request.url ?? path, {
      send: (data) => {
        this.sendWsData(entry, data);
      },
      close: (code, reason) => {
        this.closeWsEntry(entry, code, reason);
      },
    });
    entry = {
      id: snapshot.id,
      kind: "ws",
      done: false,
      decoder: new ChannelRecordDecoder(this.maxRecordBytes),
      socket,
      pendingMessages: [],
      openStarted: false,
      openEventDispatched: false,
    };
    this.channels.set(entry.id, entry);
    this.attachAbort(entry, signal, "WebSocket");

    try {
      await this.waitForOpen(entry.id);
    } catch (error) {
      if (!entry.done) {
        this.abortEntry(
          entry,
          this.normalizeError(error, "request-failed", "WebSocket open failed"),
          "open failed",
        );
      }
      throw this.normalizeError(error, "request-failed", "WebSocket open failed");
    }

    return socket;
  }

  /** Open a dedicated agent channel and wait for `OPEN_ACK`. */
  async openAgent(metadata?: Record<string, unknown>): Promise<AgentChannelHandle> {
    this.requireConnected();
    let snapshot: ChannelSnapshot;
    try {
      snapshot = this.mux.openChannel(WireChannelType.Agent, metadata);
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "Failed to open agent channel");
    }
    const entry = this.registerAgentEntry(snapshot.id);
    try {
      await this.waitForOpen(entry.id);
    } catch (error) {
      if (!entry.done) {
        this.abortEntry(
          entry,
          this.normalizeError(error, "request-failed", "Agent channel open failed"),
          "open failed",
        );
      }
      throw this.normalizeError(error, "request-failed", "Agent channel open failed");
    }
    return this.createAgentHandle(entry, metadata);
  }

  /** Send a payload on the lazily opened default agent channel (queues until OPEN_ACK). */
  sendAgent(payload: Uint8Array | string | ArrayBuffer): void {
    this.requireConnected();
    let entry = this.defaultAgentEntry;
    if (!entry || entry.done) {
      let snapshot: ChannelSnapshot;
      try {
        snapshot = this.mux.openChannel(WireChannelType.Agent, { name: "default" });
      } catch (error) {
        throw this.normalizeError(error, "request-failed", "Failed to open agent channel");
      }
      entry = this.registerAgentEntry(snapshot.id);
      this.defaultAgentEntry = entry;
    }
    this.sendAgentOnEntry(entry, payload);
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: carrier / state                                                  */
  /* ------------------------------------------------------------------------ */

  private makeError(message: string, code: TransportErrorCode, cause?: unknown): TransportError {
    return new TransportError(message, code, {
      ...(cause !== undefined ? { cause } : {}),
      kind: this.kind,
    });
  }

  private normalizeError(error: unknown, code: TransportErrorCode, message: string): TransportError {
    if (error instanceof TransportError) {
      if (error.kind === this.kind) return error;
      return new TransportError(error.message, error.code, { cause: error, kind: this.kind });
    }
    const converted = toTransportError(error, code, message);
    return new TransportError(converted.message, converted.code, {
      cause: converted,
      kind: this.kind,
    });
  }

  private requireConnected(): void {
    if (this._state !== "connected") {
      throw this.makeError(
        this._state === "closed" ? "Transport session is closed" : "Transport session is not connected",
        this._state === "closed" ? "closed" : "not-connected",
      );
    }
  }

  private setState(next: TransportState, error?: Error): void {
    const previous = this._state;
    if (previous === next) return;
    this._state = next;
    if (error !== undefined) this._lastError = error;
    const change: TransportStateChange = {
      kind: this.kind,
      state: next,
      previousState: previous,
      timestamp: Date.now(),
      ...(error !== undefined ? { error } : {}),
    };
    for (const listener of [...this.stateListeners]) {
      try {
        listener(change);
      } catch {
        // Listener failures must not break transport state transitions.
      }
    }
  }

  private queueFrame(frame: TransportFrame): void {
    if (this._closing || this._state === "closed") return;
    this.outbound.push(frame);
    if (this.outboundScheduled) return;
    this.outboundScheduled = true;
    // Defer to a microtask so channel entries/waiters are registered before the
    // carrier can synchronously loop frames back (in-memory/test carriers).
    queueMicrotask(() => this.flushOutbound());
  }

  private flushOutbound(): void {
    this.outboundScheduled = false;
    if (this._closing || this._state === "closed") {
      this.outbound.length = 0;
      return;
    }
    while (this.outbound.length > 0) {
      const frame = this.outbound.shift();
      if (!frame) break;
      try {
        this.carrier.send(frame);
      } catch (error) {
        this.outbound.length = 0;
        const failure = this.normalizeError(
          error,
          this._state === "connecting" ? "connect-failed" : "closed",
          "Failed to send transport frame",
        );
        this.failConnection(failure);
        return;
      }
    }
  }

  private handleCarrierOpen(): void {
    if (this._closing || this._state === "connected" || this._state === "closed") return;
    this._lastError = null;
    this.setState("connected");
    this.startHeartbeat();
    this.settleConnectWaiters();
  }

  /**
   * 心跳：移动端 PWA 被系统挂起、Wi-Fi/蜂窝切换后底层 TCP 可能半开，
   * 浏览器不会主动报 close。这里按固定间隔发 mux PING，若一个周期内
   * 既没有 PONG 也没有任何入站帧就判定链路失效（failConnection → failed），
   * 交给上层自动重连。
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0) return;
    this.lastInboundAt = Date.now();
    this.heartbeatAwaitingPong = false;
    const timer = setInterval(() => this.heartbeatTick(), this.heartbeatIntervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatAwaitingPong = false;
  }

  private handlePong(): void {
    this.lastInboundAt = Date.now();
    this.heartbeatAwaitingPong = false;
  }

  private heartbeatTick(): void {
    if (this._closing || this._state !== "connected") return;
    const now = Date.now();
    if (this.heartbeatAwaitingPong) {
      if (now - this.heartbeatSentAt >= this.heartbeatTimeoutMs) {
        this.failConnection(
          this.makeError(
            `Transport heartbeat timed out after ${now - this.lastInboundAt}ms without reply`,
            "connect-timeout",
          ),
        );
        return;
      }
      // 仍在上一次 PING 的等待窗口内，不重复发送
      return;
    }
    this.heartbeatAwaitingPong = true;
    this.heartbeatSentAt = now;
    try {
      this.mux.sendPing();
    } catch (error) {
      this.failConnection(
        this.makeError("Transport heartbeat send failed", "connect-failed", error),
      );
    }
  }

  private handleCarrierError(error: Error): void {
    if (this._closing || this._state === "closed") return;
    const normalized =
      error instanceof TransportError && error.kind === this.kind
        ? error
        : this.makeError(error.message || "Transport carrier error", "unknown", error);
    this._lastError = normalized;
    if (this._state === "connecting" || this._state === "idle") {
      this.failConnection(this.makeError(normalized.message, "connect-failed", normalized));
    }
  }

  private handleCarrierClose(info: CarrierCloseInfo): void {
    if (this._closing || this._state === "closed") return;
    const wasConnecting = this._state === "connecting" || this._state === "idle";
    const code = info.code ?? 1006;
    const suffix = info.reason ? `: ${info.reason}` : "";
    const error = this.makeError(
      `Transport connection closed (${code}${suffix})`,
      wasConnecting ? "connect-failed" : "closed",
    );
    this._lastError = error;
    this._closing = true;
    this.outbound.length = 0;
    this.outboundScheduled = false;
    this.teardownEntries(error);
    this.settleConnectWaiters(error);
    this.cleanupSubscriptions();
    this._closing = false;
    if (wasConnecting || info.wasClean === false || code !== 1000) {
      this.setState("failed", error);
    } else {
      this.setState("closed");
    }
  }

  private failConnection(error: TransportError): void {
    if (this._closing || this._state === "closed" || this._state === "failed") return;
    this._closing = true;
    this._lastError = error;
    this.outbound.length = 0;
    this.outboundScheduled = false;
    this.teardownEntries(error);
    this.settleConnectWaiters(error);
    this.cleanupSubscriptions();
    try {
      this.carrier.close?.(1011, error.message);
    } catch {
      // ignore carrier close errors
    }
    this._closing = false;
    this.setState("failed", error);
  }

  private cleanupSubscriptions(): void {
    this.stopHeartbeat();
    for (const unsubscribe of this.subscriptions.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: connect/open waiters                                             */
  /* ------------------------------------------------------------------------ */

  private settleConnectWaiters(error?: Error): void {
    for (const waiter of [...this.connectWaiters]) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
    this.connectWaiters.clear();
  }

  private waitForOpen(id: number): Promise<void> {
    const channel = this.mux.getChannel(id);
    if (!channel) {
      return Promise.reject(this.makeError("Channel closed before opening", "closed"));
    }
    if (channel.state === "open") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.pendingOpens.set(id, { resolve, reject });
    });
  }

  private settleOpen(id: number): void {
    const waiter = this.pendingOpens.get(id);
    if (!waiter) return;
    this.pendingOpens.delete(id);
    waiter.resolve();
  }

  private rejectOpen(id: number, error: Error): void {
    const waiter = this.pendingOpens.get(id);
    if (!waiter) return;
    this.pendingOpens.delete(id);
    waiter.reject(error);
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: mux event handlers                                               */
  /* ------------------------------------------------------------------------ */

  private handleInboundFrame(frame: TransportFrame): void {
    this.lastInboundAt = Date.now();
    this.heartbeatAwaitingPong = false;
    if (frame.type === FrameType.ERROR) {
      this.handleErrorFrame(frame);
      return;
    }
    try {
      this.mux.handleFrame(frame);
    } catch (error) {
      const failure = this.normalizeError(error, "request-failed", "Transport protocol error");
      this._lastError = failure;
      const entry = this.channels.get(frame.channelId);
      if (entry) {
        this.failEntryWithReset(entry, failure, "protocol error");
      }
    }
  }

  private handleErrorFrame(frame: TransportFrame): void {
    const info = decodeErrorPayload(frame.payload);
    const message = info.message ?? `Transport error on channel ${frame.channelId}`;
    const error = this.makeError(message, "request-failed");
    this._lastError = error;
    const entry = this.channels.get(frame.channelId);
    if (!entry) return;
    const id = entry.id;
    this.finishEntry(entry, error);
    try {
      if (this.mux.getChannel(id)) this.mux.resetChannel(id, message);
    } catch {
      // Channel may already be gone.
    }
  }

  private handleOpenAck(channel: ChannelSnapshot): void {
    const entry = this.channels.get(channel.id);
    if (entry?.kind === "ws") this.beginWsOpen(entry);
    this.settleOpen(channel.id);
  }

  private handleData(channel: ChannelSnapshot, payload: Uint8Array): void {
    const entry = this.channels.get(channel.id);
    if (!entry || entry.done) return;

    let records: ChannelRecord[];
    try {
      records = entry.decoder.push(payload);
    } catch (error) {
      this.failEntryWithReset(
        entry,
        this.normalizeError(error, "request-failed", "Invalid channel record"),
        "protocol_error",
      );
      return;
    }
    for (const record of records) {
      if (entry.done) return;
      switch (entry.kind) {
        case "http":
          this.handleHttpRecord(entry, record);
          break;
        case "sse":
          this.handleSseRecord(entry, record);
          break;
        case "ws":
          this.handleWsRecord(entry, record);
          break;
        case "agent":
          this.handleAgentRecord(entry, record);
          break;
      }
    }
  }

  private handleMuxClose(channel: ChannelSnapshot): void {
    const entry = this.channels.get(channel.id);
    if (!entry) return;
    this.finishEntry(entry);
  }

  private handleMuxReset(channel: ChannelSnapshot, reason: string | undefined): void {
    const entry = this.channels.get(channel.id);
    if (!entry) return;
    const message = reason ? `Channel reset: ${reason}` : "Channel reset";
    this.finishEntry(entry, this.makeError(message, "request-failed"));
  }

  private handleMuxCancel(channel: ChannelSnapshot): void {
    const entry = this.channels.get(channel.id);
    if (!entry) return;
    this.finishEntry(entry, this.makeError("Channel canceled", "aborted"));
  }

  private handleMuxError(error: TransportMuxError): void {
    this._lastError = this.normalizeError(error, "request-failed", "Transport mux error");
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: record handlers                                                  */
  /* ------------------------------------------------------------------------ */

  private handleHttpRecord(entry: HttpChannelEntry, record: ChannelRecord): void {
    if (record.kind === CHANNEL_RECORD_KIND.Response) {
      if (entry.headReceived) {
        this.failEntryWithReset(
          entry,
          this.makeError("Duplicate HTTP response head", "request-failed"),
          "protocol_error",
        );
        return;
      }
      const decoded = decodeResponseRecord(record.payload);
      entry.headReceived = true;
      entry.responseSettled = true;
      entry.resolveResponse({
        status: decoded.status,
        headers: toHttpHeaders(decoded.headers),
        body: entry.body,
      });
      return;
    }
    if (record.kind === CHANNEL_RECORD_KIND.Binary) {
      if (!entry.headReceived) {
        this.failEntryWithReset(
          entry,
          this.makeError("HTTP body arrived before response head", "request-failed"),
          "protocol_error",
        );
        return;
      }
      if (record.payload.byteLength > 0) {
        try {
          entry.controller?.enqueue(record.payload);
        } catch {
          // Stream already canceled/closed.
        }
      }
      return;
    }
    this.failEntryWithReset(
      entry,
      this.makeError(`Unexpected HTTP record kind ${String(record.kind)}`, "request-failed"),
      "protocol_error",
    );
  }

  private handleSseRecord(entry: SseChannelEntry, record: ChannelRecord): void {
    if (record.kind === CHANNEL_RECORD_KIND.Response) {
      if (entry.headReceived) {
        this.failEntryWithReset(
          entry,
          this.makeError("Duplicate SSE response head", "request-failed"),
          "protocol_error",
        );
        return;
      }
      const decoded = decodeResponseRecord(record.payload);
      entry.headReceived = true;
      if (!entry.responseSettled) {
        entry.responseSettled = true;
        entry.resolveResponse(decoded);
      }
      return;
    }
    if (record.kind === CHANNEL_RECORD_KIND.Binary) {
      if (!entry.headReceived) {
        this.failEntryWithReset(
          entry,
          this.makeError("SSE body arrived before response head", "request-failed"),
          "protocol_error",
        );
        return;
      }
      if (record.payload.byteLength > 0) {
        try {
          entry.controller?.enqueue(record.payload);
        } catch {
          // Stream already canceled/closed.
        }
      }
      return;
    }
    this.failEntryWithReset(
      entry,
      this.makeError(`Unexpected SSE record kind ${String(record.kind)}`, "request-failed"),
      "protocol_error",
    );
  }

  private handleWsRecord(entry: WsChannelEntry, record: ChannelRecord): void {
    switch (record.kind) {
      case CHANNEL_RECORD_KIND.Text:
        this.emitWsMessage(entry, {
          type: "message",
          data: decoder.decode(record.payload),
        });
        return;
      case CHANNEL_RECORD_KIND.Binary:
        this.emitWsMessage(entry, {
          type: "message",
          data: toArrayBuffer(record.payload),
        });
        return;
      case CHANNEL_RECORD_KIND.Close: {
        const info = decodeCloseRecord(record.payload);
        this.finishWsFromRemoteClose(entry, info.code, info.reason);
        return;
      }
      case CHANNEL_RECORD_KIND.End:
        // No half-close semantics for WebSocket; the Host ignores END records too.
        return;
      default:
        this.failEntryWithReset(
          entry,
          this.makeError(`Unexpected WebSocket record kind ${String(record.kind)}`, "request-failed"),
          "protocol_error",
        );
        return;
    }
  }

  private handleAgentRecord(entry: AgentChannelEntry, record: ChannelRecord): void {
    if (record.kind === CHANNEL_RECORD_KIND.Text || record.kind === CHANNEL_RECORD_KIND.Binary) {
      for (const listener of [...entry.messageListeners]) {
        try {
          listener(record.payload);
        } catch {
          // ignore listener errors
        }
      }
      return;
    }
    if (record.kind === CHANNEL_RECORD_KIND.End || record.kind === CHANNEL_RECORD_KIND.Close) {
      this.closeAgentEntry(entry, "remote_end");
      return;
    }
    this.failEntryWithReset(
      entry,
      this.makeError(`Unexpected agent record kind ${String(record.kind)}`, "request-failed"),
      "protocol_error",
    );
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: entry lifecycle                                                  */
  /* ------------------------------------------------------------------------ */

  private finishEntry(entry: ChannelEntry, error?: TransportError): void {
    if (entry.done) return;
    entry.done = true;
    entry.decoder.reset();
    this.channels.delete(entry.id);
    entry.cleanup?.();
    entry.cleanup = undefined;
    this.rejectOpen(entry.id, error ?? this.makeError("Channel closed before opening", "closed"));

    switch (entry.kind) {
      case "http": {
        if (!entry.responseSettled) {
          entry.responseSettled = true;
          entry.rejectResponse(
            error ?? this.makeError("HTTP channel closed before response", "request-failed"),
          );
        }
        if (!entry.bodyClosed) {
          entry.bodyClosed = true;
          const controller = entry.controller;
          if (controller) {
            try {
              if (error) controller.error(error);
              else controller.close();
            } catch {
              // Stream already canceled/closed.
            }
          }
        }
        return;
      }
      case "sse": {
        if (!entry.responseSettled) {
          entry.responseSettled = true;
          entry.rejectResponse(
            error ?? this.makeError("SSE channel closed before response", "request-failed"),
          );
        }
        if (!entry.bodyClosed) {
          entry.bodyClosed = true;
          const controller = entry.controller;
          if (controller) {
            try {
              if (error) controller.error(error);
              else controller.close();
            } catch {
              // Stream already canceled/closed.
            }
          }
        }
        return;
      }
      case "ws": {
        if (entry.openTimer !== undefined) {
          clearTimeout(entry.openTimer);
          entry.openTimer = undefined;
        }
        entry.pendingMessages.length = 0;
        const socket = entry.socket;
        if (socket.readyState !== 3) {
          if (error) {
            const code = error.code === "aborted" ? 1000 : 1011;
            socket.emitError({ type: "error", message: error.message, error });
            socket.emitClose({
              type: "close",
              code,
              reason: error.message,
              wasClean: false,
            });
          } else {
            socket.emitClose({
              type: "close",
              code: entry.localCloseCode ?? 1000,
              reason: entry.localCloseReason ?? "",
              wasClean: true,
            });
          }
        }
        return;
      }
      case "agent": {
        for (const listener of [...entry.closeListeners]) {
          try {
            listener(error);
          } catch {
            // ignore listener errors
          }
        }
        entry.closeListeners.clear();
        entry.messageListeners.clear();
        return;
      }
    }
  }

  private abortEntry(entry: ChannelEntry, error: TransportError, reason: string): void {
    if (entry.done) return;
    const id = entry.id;
    this.finishEntry(entry, error);
    this.sendMuxCancel(id, reason);
  }

  private failEntryWithReset(entry: ChannelEntry, error: TransportError, reason: string): void {
    if (entry.done) return;
    const id = entry.id;
    this.finishEntry(entry, error);
    try {
      if (this.mux.getChannel(id)) this.mux.resetChannel(id, reason);
    } catch {
      // Channel may already be gone.
    }
  }

  private sendMuxCancel(id: number, reason: string): void {
    try {
      if (this.mux.getChannel(id)) this.mux.cancelChannel(id, reason);
    } catch {
      // Channel may already be gone.
    }
  }

  private teardownEntries(error: TransportError): void {
    for (const entry of [...this.channels.values()]) {
      this.finishEntry(entry, error);
    }
    this.channels.clear();
    for (const [id, waiter] of [...this.pendingOpens]) {
      this.pendingOpens.delete(id);
      waiter.reject(error);
    }
    this.defaultAgentEntry = undefined;
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: HTTP / SSE request body                                          */
  /* ------------------------------------------------------------------------ */

  private attachAbort(entry: ChannelEntry, signal: AbortSignal | undefined, label: string): void {
    if (!signal) return;
    const onAbort = (): void => {
      if (entry.done) return;
      this.abortEntry(entry, this.makeError(`${label} aborted`, "aborted", signal.reason), "aborted");
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    entry.cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
  }

  private async pumpRequestPayload(
    entry: ChannelEntry,
    body: HttpBody | undefined,
    signal: AbortSignal | undefined,
    label: string,
  ): Promise<void> {
    try {
      if (body !== undefined) {
        for await (const chunk of iterateHttpBody(body, signal)) {
          if (entry.done) return;
          if (chunk.byteLength === 0) continue;
          await this.sendBodyChunk(entry.id, chunk, signal);
        }
      }
      if (entry.done) return;
      await this.sendBodyEnd(entry.id, signal);
    } catch (error) {
      if (entry.done) return;
      const failure = signal?.aborted
        ? this.makeError(`${label} aborted`, "aborted", signal.reason)
        : this.normalizeError(error, "request-failed", `${label} body failed`);
      this.abortEntry(entry, failure, signal?.aborted ? "aborted" : "body error");
    }
  }

  private async sendBodyChunk(
    channelId: number,
    chunk: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const end = Math.min(offset + MAX_BODY_RECORD_PAYLOAD, chunk.byteLength);
      const record = encodeBinaryRecord(chunk.subarray(offset, end));
      await this.sendWithBackpressure(channelId, record, signal);
      offset = end;
    }
  }

  private async sendBodyEnd(channelId: number, signal?: AbortSignal): Promise<void> {
    await this.sendWithBackpressure(channelId, encodeEndRecord(), signal);
  }

  private async sendWithBackpressure(
    channelId: number,
    payload: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    for (;;) {
      if (signal?.aborted) {
        throw createAbortError("Request body aborted", signal.reason);
      }
      const channel = this.mux.getChannel(channelId);
      if (!channel) {
        throw this.makeError("Channel is closed", "closed");
      }
      try {
        this.mux.sendData(channelId, payload);
        return;
      } catch (error) {
        if (error instanceof TransportMuxError && error.code === "QUEUE_LIMIT_EXCEEDED") {
          await delay(4, signal);
          continue;
        }
        throw error;
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: WebSocket channel                                                */
  /* ------------------------------------------------------------------------ */

  private beginWsOpen(entry: WsChannelEntry): void {
    if (entry.openStarted || entry.done) return;
    entry.openStarted = true;
    entry.socket.markOpen();
    entry.openTimer = setTimeout(() => {
      entry.openTimer = undefined;
      if (entry.done) return;
      entry.socket.emitOpen();
      if (entry.done) return;
      // Deliver any early messages in a follow-up task so callers awaiting
      // openWs() can attach onmessage in the microtask after the open event.
      entry.openTimer = setTimeout(() => {
        entry.openTimer = undefined;
        if (entry.done) return;
        entry.openEventDispatched = true;
        const pending = entry.pendingMessages.splice(0);
        for (const event of pending) {
          if (entry.done) break;
          entry.socket.emitMessage(event);
        }
      }, 0);
    }, 0);
  }

  private emitWsMessage(entry: WsChannelEntry, event: WsMessageEventLike): void {
    if (entry.done) return;
    if (!entry.openEventDispatched) {
      entry.pendingMessages.push(event);
    } else {
      entry.socket.emitMessage(event);
    }
  }

  private finishWsFromRemoteClose(entry: WsChannelEntry, code: number, reason: string): void {
    if (entry.done) return;
    entry.localCloseCode = code;
    entry.localCloseReason = reason;
    const id = entry.id;
    this.finishEntry(entry);
    // Finish the mux channel if the peer has not already closed it.
    try {
      if (this.mux.getChannel(id)) this.mux.closeChannel(id, reason);
    } catch {
      // Channel may already be gone.
    }
  }

  private sendWsData(entry: WsChannelEntry, data: WsData): void {
    if (entry.done || this.channels.get(entry.id) !== entry) {
      throw this.makeError("WebSocket channel is closed", "closed");
    }
    let record: Uint8Array;
    if (typeof data === "string") {
      record = encodeTextRecord(data);
    } else if (data instanceof Uint8Array) {
      record = encodeBinaryRecord(data);
    } else if (data instanceof ArrayBuffer) {
      record = encodeBinaryRecord(new Uint8Array(data));
    } else {
      throw this.makeError("Unsupported WebSocket payload type", "unsupported");
    }
    try {
      this.mux.sendData(entry.id, record);
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "WebSocket send failed");
    }
  }

  private closeWsEntry(entry: WsChannelEntry, code?: number, reason?: string): void {
    if (entry.done) return;
    const closeCode = code ?? 1000;
    const closeReason = reason ?? "";
    entry.localCloseCode = closeCode;
    entry.localCloseReason = closeReason;
    try {
      if (this.mux.getChannel(entry.id)) {
        // Tell the Host which close code/reason to apply to the upstream WS,
        // then close the mux channel (ordered after the CLOSE record).
        this.mux.sendData(entry.id, encodeCloseRecord(closeCode, closeReason));
        if (this.mux.getChannel(entry.id)) {
          this.mux.closeChannel(entry.id, closeReason);
        } else {
          this.finishEntry(entry);
        }
      } else {
        this.finishEntry(entry);
      }
    } catch (error) {
      if (!entry.done) {
        this.finishEntry(entry, this.normalizeError(error, "request-failed", "WebSocket close failed"));
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal: agent channel                                                    */
  /* ------------------------------------------------------------------------ */

  private registerAgentEntry(id: number): AgentChannelEntry {
    const entry: AgentChannelEntry = {
      id,
      kind: "agent",
      done: false,
      decoder: new ChannelRecordDecoder(this.maxRecordBytes),
      messageListeners: new Set(),
      closeListeners: new Set(),
    };
    this.channels.set(id, entry);
    return entry;
  }

  private createAgentHandle(
    entry: AgentChannelEntry,
    metadata?: Record<string, unknown>,
  ): AgentChannelHandle {
    const handle: AgentChannelHandle = {
      channelId: entry.id,
      ...(metadata !== undefined ? { metadata } : {}),
      get closed() {
        return entry.done;
      },
      send: (payload) => {
        this.sendAgentOnEntry(entry, payload);
      },
      onMessage: (listener) => {
        if (entry.done) return () => {};
        entry.messageListeners.add(listener);
        return () => {
          entry.messageListeners.delete(listener);
        };
      },
      onClose: (listener) => {
        if (entry.done) {
          try {
            listener();
          } catch {
            // ignore listener errors
          }
          return () => {};
        }
        entry.closeListeners.add(listener);
        return () => {
          entry.closeListeners.delete(listener);
        };
      },
      close: (reason) => {
        this.closeAgentEntry(entry, reason);
      },
    };
    return handle;
  }

  private sendAgentOnEntry(
    entry: AgentChannelEntry,
    payload: Uint8Array | string | ArrayBuffer,
  ): void {
    if (entry.done || this.channels.get(entry.id) !== entry) {
      throw this.makeError("Agent channel is closed", "closed");
    }
    let record: Uint8Array;
    if (typeof payload === "string") record = encodeTextRecord(payload);
    else if (payload instanceof Uint8Array) record = encodeBinaryRecord(payload);
    else if (payload instanceof ArrayBuffer) record = encodeBinaryRecord(new Uint8Array(payload));
    else throw this.makeError("Unsupported agent payload type", "unsupported");
    try {
      this.mux.sendData(entry.id, record);
    } catch (error) {
      throw this.normalizeError(error, "request-failed", "Agent send failed");
    }
  }

  private closeAgentEntry(entry: AgentChannelEntry, reason?: string): void {
    if (entry.done) return;
    try {
      if (this.mux.getChannel(entry.id)) {
        this.mux.closeChannel(entry.id, reason ?? "");
      } else {
        this.finishEntry(entry);
      }
    } catch (error) {
      if (!entry.done) {
        this.finishEntry(entry, this.normalizeError(error, "request-failed", "Agent close failed"));
      }
    }
  }
}
