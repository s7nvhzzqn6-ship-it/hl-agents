/** In-memory mock Transport for tests: no browser/network required. Configurable fail/delay and canned request/SSE/WS behavior. */
import { TransportError, createAbortError, toTransportError } from "./types.ts";
import type {
  HttpRequest,
  HttpResponse,
  SseEvent,
  SseRequest,
  SseStream,
  Transport,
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
import { readableToStream } from "./streams.ts";

function errorFrom(value: Error | string | null | undefined, fallback: string): Error | null {
  if (value == null) return null;
  if (value instanceof Error) return value;
  return new Error(value || fallback);
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError("Operation aborted", signal.reason));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    function cleanup(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    }
    function onAbort(): void {
      cleanup();
      reject(createAbortError("Operation aborted", signal?.reason));
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MemorySseStream implements SseStream {
  private readonly source: SseEvent[] | AsyncIterable<SseEvent>;
  private readonly events: SseEvent[] | null;
  private readonly signal: AbortSignal | undefined;
  private readonly onClose: (() => void) | undefined;
  private closed = false;
  private index = 0;
  private iterator: AsyncIterator<SseEvent> | null = null;

  constructor(
    source: SseEvent[] | AsyncIterable<SseEvent>,
    options: { signal?: AbortSignal; onClose?: () => void } = {},
  ) {
    this.source = source;
    this.events = Array.isArray(source) ? source.map((event) => ({ ...event })) : null;
    this.signal = options.signal;
    this.onClose = options.onClose;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const iterator = this.iterator;
    this.iterator = null;
    if (iterator && typeof iterator.return === "function") {
      try {
        void Promise.resolve(iterator.return()).catch(() => {});
      } catch {
        // ignore iterator close errors
      }
    }
    this.onClose?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SseEvent, void, void> {
    try {
      if (this.events) {
        while (!this.closed && this.index < this.events.length) {
          if (this.signal?.aborted) {
            throw createAbortError("SSE stream aborted", this.signal.reason);
          }
          const event = this.events[this.index++];
          if (event) yield { ...event };
        }
        return;
      }
      const iterable = this.source as AsyncIterable<SseEvent>;
      const iterator = iterable[Symbol.asyncIterator]();
      this.iterator = iterator;
      while (!this.closed) {
        if (this.signal?.aborted) {
          throw createAbortError("SSE stream aborted", this.signal.reason);
        }
        const result = await iterator.next();
        if (result.done) break;
        if (this.closed) break;
        yield { ...result.value };
      }
    } finally {
      this.close();
    }
  }
}

export class MemoryWebSocket implements WsLike {
  readonly url: string;
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: WsOpenEventLike) => void) | null = null;
  onmessage: ((event: WsMessageEventLike) => void) | null = null;
  onclose: ((event: WsCloseEventLike) => void) | null = null;
  onerror: ((event: WsErrorEventLike) => void) | null = null;
  readonly sent: WsData[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url = "memory://ws") {
    this.url = url;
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

  send(data: WsData): void {
    if (this.readyState === 2 || this.readyState === 3) {
      throw new Error("MemoryWebSocket is closing or closed");
    }
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 2;
    this.finishClose(code, reason, true);
  }

  simulateOpen(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    const event: WsOpenEventLike = { type: "open" };
    this.onopen?.(event);
    this.dispatchListeners("open", event);
  }

  simulateMessage(data: WsData): void {
    if (this.readyState !== 1) return;
    const event: WsMessageEventLike = { type: "message", data };
    this.onmessage?.(event);
    this.dispatchListeners("message", event);
  }

  simulateError(error?: unknown): void {
    const event: WsErrorEventLike = {
      type: "error",
      message:
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : "MemoryWebSocket error",
      error,
    };
    this.onerror?.(event);
    this.dispatchListeners("error", event);
  }

  simulateClose(code = 1000, reason = "", wasClean = true): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const event: WsCloseEventLike = { type: "close", code, reason, wasClean };
    this.onclose?.(event);
    this.dispatchListeners("close", event);
    this.listeners.clear();
  }

  private finishClose(code: number, reason: string, wasClean: boolean): void {
    this.readyState = 3;
    const event: WsCloseEventLike = { type: "close", code, reason, wasClean };
    this.onclose?.(event);
    this.dispatchListeners("close", event);
    this.listeners.clear();
  }

  private dispatchListeners(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // ignore listener errors in mock
      }
    }
  }
}

export type MemoryRequestHandler = (
  request: HttpRequest,
) => HttpResponse | Promise<HttpResponse>;

export type MemorySseResult = SseEvent[] | AsyncIterable<SseEvent> | SseStream;

export type MemorySseHandler = (
  request: SseRequest,
) => MemorySseResult | Promise<MemorySseResult>;

export type MemoryWsHandler = (request: WsRequest) => WsLike | Promise<WsLike>;

export interface MemoryTransportOptions {
  kind?: TransportKind;
  connectDelayMs?: number;
  /** When true, every connect fails. */
  failConnect?: boolean;
  /** Number of connect calls that fail before succeeding. */
  connectFailures?: number;
  connectError?: Error | string;
  requestDelayMs?: number;
  requestError?: Error | string | null;
  requestHandler?: MemoryRequestHandler;
  defaultResponseBody?: string;
  sseError?: Error | string | null;
  sseHandler?: MemorySseHandler;
  sseEvents?: SseEvent[];
  wsError?: Error | string | null;
  wsHandler?: MemoryWsHandler;
  autoOpenSockets?: boolean;
}

function isSseStream(value: unknown): value is SseStream {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SseStream).close === "function" &&
    Symbol.asyncIterator in value
  );
}

export class MemoryTransport implements Transport {
  readonly kind: TransportKind;

  connectDelayMs: number;
  failConnect: boolean;
  connectFailuresLeft: number;
  connectError: Error;
  requestDelayMs: number;
  requestError: Error | null;
  requestHandler: MemoryRequestHandler | null;
  defaultResponseBody: string;
  sseError: Error | null;
  sseHandler: MemorySseHandler | null;
  sseEvents: SseEvent[];
  wsError: Error | null;
  wsHandler: MemoryWsHandler | null;
  autoOpenSockets: boolean;

  connectCalls = 0;
  closeCalls = 0;
  requestCalls = 0;
  sseCalls = 0;
  wsCalls = 0;

  private _state: TransportState = "idle";
  private readonly _listeners = new Set<TransportStateListener>();
  private _connectToken = 0;
  private _connectAbort: AbortController | null = null;
  private readonly _streams = new Set<SseStream>();
  private readonly _sockets = new Set<MemoryWebSocket>();

  constructor(options: MemoryTransportOptions = {}) {
    this.kind = options.kind ?? "lan";
    this.connectDelayMs = options.connectDelayMs ?? 0;
    this.failConnect = options.failConnect ?? false;
    this.connectFailuresLeft = options.connectFailures ?? 0;
    this.connectError =
      errorFrom(options.connectError, `Memory ${this.kind} transport failed to connect`) ??
      new Error(`Memory ${this.kind} transport failed to connect`);
    this.requestDelayMs = options.requestDelayMs ?? 0;
    this.requestError = errorFrom(options.requestError, "Memory request failed");
    this.requestHandler = options.requestHandler ?? null;
    this.defaultResponseBody = options.defaultResponseBody ?? "ok";
    this.sseError = errorFrom(options.sseError, "Memory SSE open failed");
    this.sseHandler = options.sseHandler ?? null;
    this.sseEvents = (options.sseEvents ?? []).map((event) => ({ ...event }));
    this.wsError = errorFrom(options.wsError, "Memory WebSocket open failed");
    this.wsHandler = options.wsHandler ?? null;
    this.autoOpenSockets = options.autoOpenSockets ?? true;
  }

  get state(): TransportState {
    return this._state;
  }

  onStateChange(listener: TransportStateListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      const error = createAbortError("Connect aborted", signal.reason);
      this.setState("failed", error);
      return Promise.reject(error);
    }
    if (this._state === "connected") return Promise.resolve();

    this.connectCalls++;
    const token = ++this._connectToken;
    const controller = new AbortController();
    this._connectAbort = controller;
    let externalHandler: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        externalHandler = () => {
          if (!controller.signal.aborted) controller.abort(signal.reason);
        };
        signal.addEventListener("abort", externalHandler, { once: true });
      }
    }
    this.setState("connecting");
    return this.performConnect(token, controller.signal).finally(() => {
      if (externalHandler && signal) signal.removeEventListener("abort", externalHandler);
      if (this._connectAbort === controller) this._connectAbort = null;
    });
  }

  close(): void {
    this.closeCalls++;
    this._connectToken++;
    const controller = this._connectAbort;
    this._connectAbort = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(new TransportError("Memory transport closed", "closed", { kind: this.kind }));
    }
    for (const stream of [...this._streams]) {
      try {
        stream.close();
      } catch {
        // ignore
      }
    }
    this._streams.clear();
    for (const socket of [...this._sockets]) {
      try {
        if (socket.readyState !== 3) socket.close(1000, "transport closed");
      } catch {
        // ignore
      }
    }
    this._sockets.clear();
    this.setState("closed");
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    this.requestCalls++;
    if (this._state !== "connected") {
      throw new TransportError(
        `Memory ${this.kind} transport is not connected`,
        "not-connected",
        { kind: this.kind },
      );
    }
    try {
      if (this.requestDelayMs > 0) {
        await waitDelay(this.requestDelayMs, request.signal);
      }
      if (request.signal?.aborted) {
        throw createAbortError("Request aborted", request.signal.reason);
      }
      if (this._state !== "connected") {
        throw new TransportError("Memory transport closed", "closed", { kind: this.kind });
      }
      if (this.requestError) throw this.requestError;
      if (this.requestHandler) return await this.requestHandler(request);
      return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: readableToStream(this.defaultResponseBody),
      };
    } catch (error) {
      throw toTransportError(error, "request-failed", `Memory ${this.kind} request failed`);
    }
  }

  async openSse(request: SseRequest): Promise<SseStream> {
    this.sseCalls++;
    if (this._state !== "connected") {
      throw new TransportError(
        `Memory ${this.kind} transport is not connected`,
        "not-connected",
        { kind: this.kind },
      );
    }
    try {
      if (request.signal?.aborted) {
        throw createAbortError("SSE open aborted", request.signal.reason);
      }
      if (this.sseError) throw this.sseError;

      if (this.sseHandler) {
        const result = await this.sseHandler(request);
        if (isSseStream(result)) {
          this._streams.add(result);
          return result;
        }
        let stream: MemorySseStream | null = null;
        stream = new MemorySseStream(result, {
          ...(request.signal ? { signal: request.signal } : {}),
          onClose: () => {
            if (stream) this._streams.delete(stream);
          },
        });
        this._streams.add(stream);
        return stream;
      }

      let stream: MemorySseStream | null = null;
      stream = new MemorySseStream(this.sseEvents, {
        ...(request.signal ? { signal: request.signal } : {}),
        onClose: () => {
          if (stream) this._streams.delete(stream);
        },
      });
      this._streams.add(stream);
      return stream;
    } catch (error) {
      throw toTransportError(error, "request-failed", `Memory ${this.kind} SSE open failed`);
    }
  }

  async openWs(request: WsRequest): Promise<WsLike> {
    this.wsCalls++;
    if (this._state !== "connected") {
      throw new TransportError(
        `Memory ${this.kind} transport is not connected`,
        "not-connected",
        { kind: this.kind },
      );
    }
    try {
      if (request.signal?.aborted) {
        throw createAbortError("WebSocket open aborted", request.signal.reason);
      }
      if (this.wsError) throw this.wsError;
      if (this.wsHandler) {
        const socket = await this.wsHandler(request);
        if (socket instanceof MemoryWebSocket) this._sockets.add(socket);
        return socket;
      }
      const socket = new MemoryWebSocket(request.path ?? request.url ?? `memory://${this.kind}/ws`);
      this._sockets.add(socket);
      if (this.autoOpenSockets) {
        setTimeout(() => {
          if (this._sockets.has(socket)) socket.simulateOpen();
        }, 0);
      }
      return socket;
    } catch (error) {
      throw toTransportError(error, "request-failed", `Memory ${this.kind} WS open failed`);
    }
  }

  private async performConnect(token: number, signal: AbortSignal): Promise<void> {
    try {
      if (this.connectDelayMs > 0) {
        await waitDelay(this.connectDelayMs, signal);
      }
      if (token !== this._connectToken) {
        throw new TransportError("Connect attempt superseded", "superseded", { kind: this.kind });
      }
      if (signal.aborted) {
        throw createAbortError("Connect aborted", signal.reason);
      }
      if (this.failConnect) throw this.connectError;
      if (this.connectFailuresLeft > 0) {
        this.connectFailuresLeft--;
        throw this.connectError;
      }
      this.setState("connected");
    } catch (error) {
      const failure = toTransportError(
        error,
        "connect-failed",
        `Memory ${this.kind} transport failed to connect`,
      );
      if (token === this._connectToken && this._state !== "closed") {
        this.setState("failed", failure);
      }
      throw failure;
    }
  }

  private setState(next: TransportState, error?: Error): void {
    const previous = this._state;
    if (previous === next) return;
    this._state = next;
    const change: TransportStateChange = {
      kind: this.kind,
      state: next,
      previousState: previous,
      timestamp: Date.now(),
      ...(error ? { error } : {}),
    };
    for (const listener of [...this._listeners]) {
      try {
        listener(change);
      } catch {
        // listener errors must not break mock state transitions
      }
    }
  }
}
