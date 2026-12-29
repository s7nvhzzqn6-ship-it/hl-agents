/** Transport manager: selects a transport adapter by priority with timeout/fallback and exposes a unified API. */
import { TransportError, createAbortError, toTransportError } from "./types.ts";
import type {
  HttpRequest,
  HttpResponse,
  SseRequest,
  SseStream,
  Transport,
  TransportKind,
  TransportState,
  TransportStateChange,
  TransportStateListener,
  WsLike,
  WsRequest,
} from "./types.ts";

export const DEFAULT_TRANSPORT_PRIORITY: readonly TransportKind[] = ["lan", "p2p", "relay"];
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPT_HISTORY = 100;

export interface TransportFactoryContext {
  readonly kind: TransportKind;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export type TransportAdapterFactory = (
  context: TransportFactoryContext,
) => Transport | Promise<Transport>;

export type TransportAdapterFactories = Partial<Record<TransportKind, TransportAdapterFactory>>;

export type TransportAttemptOutcome =
  | "pending"
  | "connected"
  | "failed"
  | "timeout"
  | "aborted"
  | "superseded";

export interface TransportAttemptRecord {
  kind: TransportKind;
  attempt: number;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  outcome: TransportAttemptOutcome;
  error?: string;
}

export interface TransportCounts {
  connectAttempts: number;
  connectSuccesses: number;
  connectFailures: number;
  fallbacks: number;
  reconnects: number;
  closes: number;
  requests: number;
  requestFailures: number;
  sseOpens: number;
  sseFailures: number;
  wsOpens: number;
  wsFailures: number;
  stateChanges: number;
}

export interface TransportManagerSnapshot {
  state: TransportState;
  activeKind: TransportKind | null;
  priority: TransportKind[];
  attempts: TransportAttemptRecord[];
  lastError: Error | null;
  counts: TransportCounts;
  connectedAt: number | null;
  updatedAt: number;
}

export interface TransportManagerStateChange {
  readonly state: TransportState;
  readonly previousState: TransportState;
  readonly activeKind: TransportKind | null;
  readonly error?: Error;
  readonly snapshot: TransportManagerSnapshot;
  readonly timestamp: number;
}

export interface TransportManagerOptions {
  priority?: TransportKind[];
  connectTimeoutMs?: number;
  onStateChange?: (change: TransportManagerStateChange) => void;
  maxAttemptHistory?: number;
}

function emptyCounts(): TransportCounts {
  return {
    connectAttempts: 0,
    connectSuccesses: 0,
    connectFailures: 0,
    fallbacks: 0,
    reconnects: 0,
    closes: 0,
    requests: 0,
    requestFailures: 0,
    sseOpens: 0,
    sseFailures: 0,
    wsOpens: 0,
    wsFailures: 0,
    stateChanges: 0,
  };
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      reject(onAbort());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

function withCallerAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError("Transport connect aborted", signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError("Transport connect aborted", signal.reason));
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

export class TransportManager {
  private readonly _factories: TransportAdapterFactories;
  private readonly _priority: TransportKind[];
  private readonly _connectTimeoutMs: number;
  private readonly _maxAttemptHistory: number;
  private readonly _listeners = new Set<(change: TransportManagerStateChange) => void>();

  private _state: TransportState = "idle";
  private _active: Transport | null = null;
  private _activeKind: TransportKind | null = null;
  private _activeListener: (() => void) | null = null;
  private _lastError: Error | null = null;
  private readonly _attempts: TransportAttemptRecord[] = [];
  private readonly _counts: TransportCounts = emptyCounts();
  private _connectedAt: number | null = null;
  private _updatedAt: number = Date.now();
  private _generation = 0;
  private _attemptSeq = 0;
  private _pending: Promise<void> | null = null;
  private _reconnectPromise: Promise<void> | null = null;
  private _connectController: AbortController | null = null;
  private _cycling = false;

  constructor(factories: TransportAdapterFactories, options: TransportManagerOptions = {}) {
    this._factories = { ...factories };
    const requestedPriority = options.priority ?? [...DEFAULT_TRANSPORT_PRIORITY];
    this._priority = Array.from(new Set(requestedPriority));
    this._connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this._maxAttemptHistory = Math.max(1, options.maxAttemptHistory ?? DEFAULT_MAX_ATTEMPT_HISTORY);
    if (options.onStateChange) this._listeners.add(options.onStateChange);
  }

  get state(): TransportState {
    return this._state;
  }

  get activeKind(): TransportKind | null {
    return this._activeKind;
  }

  get activeTransport(): Transport | null {
    return this._active;
  }

  get priority(): TransportKind[] {
    return [...this._priority];
  }

  get lastError(): Error | null {
    return this._lastError;
  }

  get attempts(): TransportAttemptRecord[] {
    return this._attempts.map((record) => ({ ...record }));
  }

  get counts(): TransportCounts {
    return { ...this._counts };
  }

  get connectedAt(): number | null {
    return this._connectedAt;
  }

  onStateChange(listener: TransportStateListener | ((change: TransportManagerStateChange) => void)): () => void {
    this._listeners.add(listener as (change: TransportManagerStateChange) => void);
    return () => {
      this._listeners.delete(listener as (change: TransportManagerStateChange) => void);
    };
  }

  snapshot(): TransportManagerSnapshot {
    return {
      state: this._state,
      activeKind: this._activeKind,
      priority: [...this._priority],
      attempts: this.attempts,
      lastError: this._lastError,
      counts: this.counts,
      connectedAt: this._connectedAt,
      updatedAt: this._updatedAt,
    };
  }

  connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError("Transport connect aborted", signal.reason));
    }
    if (this._state === "connected" && this._active) {
      return Promise.resolve();
    }
    if (this._pending) {
      return withCallerAbort(this._pending, signal);
    }
    return this.startPending(false, signal);
  }

  reconnect(): Promise<void> {
    if (this._reconnectPromise) return this._reconnectPromise;
    const promise = this.runReconnect();
    this._reconnectPromise = promise;
    this._pending = promise;
    const clear = () => {
      if (this._reconnectPromise === promise) this._reconnectPromise = null;
      if (this._pending === promise) this._pending = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  async close(): Promise<void> {
    this._generation++;
    const controller = this._connectController;
    this._connectController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(new TransportError("Transport manager closed", "closed"));
    }
    this._pending = null;
    this._reconnectPromise = null;
    const active = this.detachActive();
    this._counts.closes++;
    this.setState("closed");
    if (active) {
      try {
        await active.close();
      } catch {
        // ignore close errors during shutdown
      }
    }
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    const transport = this.requireActive();
    this._counts.requests++;
    try {
      return await transport.request(request);
    } catch (error) {
      this._counts.requestFailures++;
      throw toTransportError(error, "request-failed", "Transport request failed");
    }
  }

  async openSse(request: SseRequest): Promise<SseStream> {
    const transport = this.requireActive();
    this._counts.sseOpens++;
    try {
      return await transport.openSse(request);
    } catch (error) {
      this._counts.sseFailures++;
      throw toTransportError(error, "request-failed", "Transport SSE open failed");
    }
  }

  async openWs(request: WsRequest): Promise<WsLike> {
    const transport = this.requireActive();
    this._counts.wsOpens++;
    try {
      return await transport.openWs(request);
    } catch (error) {
      this._counts.wsFailures++;
      throw toTransportError(error, "request-failed", "Transport WebSocket open failed");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal                                                                 */
  /* ------------------------------------------------------------------------ */

  private startPending(isReconnect: boolean, signal?: AbortSignal): Promise<void> {
    const promise = this.runConnectCycle(isReconnect, signal);
    this._pending = promise;
    const clear = () => {
      if (this._pending === promise) this._pending = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  private async runReconnect(): Promise<void> {
    this._counts.reconnects++;
    const token = ++this._generation;
    const controller = this._connectController;
    this._connectController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(new TransportError("Reconnect requested", "superseded"));
    }
    const active = this.detachActive();
    if (this._state !== "reconnecting") this.setState("reconnecting");
    if (active) {
      try {
        await active.close();
      } catch {
        // ignore close errors before reconnect
      }
    }
    if (token !== this._generation) {
      throw new TransportError("Reconnect superseded", "superseded");
    }
    return this.runConnectCycle(true);
  }

  private async runConnectCycle(isReconnect: boolean, externalSignal?: AbortSignal): Promise<void> {
    const token = ++this._generation;
    const controller = new AbortController();
    this._connectController = controller;
    let externalAbortHandler: (() => void) | undefined;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalAbortHandler = () => {
          if (!controller.signal.aborted) controller.abort(externalSignal.reason);
        };
        externalSignal.addEventListener("abort", externalAbortHandler, { once: true });
      }
    }

    const staleActive = this.detachActive();
    this._cycling = true;
    if (this._state !== (isReconnect ? "reconnecting" : "connecting")) {
      this.setState(isReconnect ? "reconnecting" : "connecting");
    }

    try {
      if (staleActive) {
        try {
          await staleActive.close();
        } catch {
          // ignore stale transport close errors
        }
      }
      if (token !== this._generation) {
        throw new TransportError("Connect attempt superseded", "superseded");
      }
      if (controller.signal.aborted) {
        throw createAbortError("Transport connect aborted", controller.signal.reason);
      }

      const kinds = this._priority.filter(
        (kind) => typeof this._factories[kind] === "function",
      );
      if (kinds.length === 0) {
        throw new TransportError("No transport adapters configured", "no-adapter");
      }

      const timeoutMs = this._connectTimeoutMs;
      let cycleFailures = 0;

      for (const kind of kinds) {
        if (token !== this._generation) {
          throw new TransportError("Connect attempt superseded", "superseded");
        }
        if (controller.signal.aborted) {
          throw createAbortError("Transport connect aborted", controller.signal.reason);
        }

        const factory = this._factories[kind];
        if (!factory) continue;

        const attemptNumber = ++this._attemptSeq;
        const startedAt = Date.now();
        this._counts.connectAttempts++;
        const record: TransportAttemptRecord = {
          kind,
          attempt: attemptNumber,
          startedAt,
          outcome: "pending",
        };
        this._attempts.push(record);
        if (this._attempts.length > this._maxAttemptHistory) {
          this._attempts.splice(0, this._attempts.length - this._maxAttemptHistory);
        }

        const attemptController = new AbortController();
        const onManagerAbort = () => {
          if (!attemptController.signal.aborted) {
            attemptController.abort(controller.signal.reason);
          }
        };
        if (controller.signal.aborted) onManagerAbort();
        else controller.signal.addEventListener("abort", onManagerAbort, { once: true });

        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs > 0 && !attemptController.signal.aborted) {
          timer = setTimeout(() => {
            timedOut = true;
            if (!attemptController.signal.aborted) {
              attemptController.abort(
                new TransportError(
                  `Connect to ${kind} timed out after ${timeoutMs}ms`,
                  "connect-timeout",
                  { kind },
                ),
              );
            }
          }, timeoutMs);
        }

        const attemptAbortError = (): TransportError => {
          if (timedOut) {
            return new TransportError(
              `Connect to ${kind} timed out after ${timeoutMs}ms`,
              "connect-timeout",
              { kind },
            );
          }
          if (token !== this._generation) {
            return new TransportError("Connect attempt superseded", "superseded", { kind });
          }
          if (controller.signal.aborted) {
            return createAbortError("Transport connect aborted", controller.signal.reason);
          }
          return new TransportError(`Connect to ${kind} aborted`, "aborted", { kind });
        };

        let transport: Transport | null = null;
        let committed = false;

        try {
          const context: TransportFactoryContext = {
            kind,
            attempt: attemptNumber,
            signal: attemptController.signal,
          };
          const connectingTransport = await raceWithAbort(
            Promise.resolve().then(() => factory(context)),
            attemptController.signal,
            attemptAbortError,
          );
          transport = connectingTransport;
          if (token !== this._generation) {
            throw new TransportError("Connect attempt superseded", "superseded", { kind });
          }
          if (controller.signal.aborted) {
            throw createAbortError("Transport connect aborted", controller.signal.reason);
          }

          await raceWithAbort(
            Promise.resolve().then(() => connectingTransport.connect(attemptController.signal)),
            attemptController.signal,
            attemptAbortError,
          );
          if (token !== this._generation) {
            throw new TransportError("Connect attempt superseded", "superseded", { kind });
          }
          if (controller.signal.aborted) {
            throw createAbortError("Transport connect aborted", controller.signal.reason);
          }

          record.outcome = "connected";
          record.error = undefined;
          this._counts.connectSuccesses++;
          if (cycleFailures > 0) this._counts.fallbacks++;
          this.attachActive(connectingTransport, kind, token);
          this._connectedAt = Date.now();
          this.setState("connected");
          committed = true;
          return;
        } catch (error) {
          if (timedOut) {
            const timeoutError = new TransportError(
              `Connect to ${kind} timed out after ${timeoutMs}ms`,
              "connect-timeout",
              { cause: error, kind },
            );
            record.outcome = "timeout";
            record.error = timeoutError.message;
            this._lastError = timeoutError;
            this._counts.connectFailures++;
            cycleFailures++;
            continue;
          }
          if (token !== this._generation) {
            record.outcome = "superseded";
            record.error = "Connect attempt superseded";
            throw new TransportError("Connect attempt superseded", "superseded", {
              cause: error,
              kind,
            });
          }
          if (controller.signal.aborted) {
            const abortError = createAbortError(
              "Transport connect aborted",
              controller.signal.reason,
            );
            record.outcome = "aborted";
            record.error = abortError.message;
            this._counts.connectFailures++;
            throw abortError;
          }
          const failure = toTransportError(
            error,
            "connect-failed",
            `${kind} transport failed to connect`,
          );
          record.outcome = "failed";
          record.error = failure.message;
          this._lastError = failure;
          this._counts.connectFailures++;
          cycleFailures++;
          continue;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          controller.signal.removeEventListener("abort", onManagerAbort);
          record.endedAt = Date.now();
          record.durationMs = record.endedAt - startedAt;
          if (transport && !committed) {
            try {
              void Promise.resolve(transport.close()).catch(() => {});
            } catch {
              // ignore close errors from failed adapters
            }
          }
        }
      }

      throw new TransportError(
        this._lastError?.message ?? "All transport adapters failed",
        "connect-failed",
        this._lastError ? { cause: this._lastError } : {},
      );
    } catch (error) {
      const failure =
        error instanceof TransportError
          ? error
          : toTransportError(error, "connect-failed", "Transport connect failed");
      if (token === this._generation && failure.code !== "superseded") {
        this._lastError = failure;
        this.setState("failed", failure);
      }
      throw failure;
    } finally {
      if (externalAbortHandler && externalSignal) {
        externalSignal.removeEventListener("abort", externalAbortHandler);
      }
      if (this._connectController === controller) this._connectController = null;
      this._cycling = false;
    }
  }

  private attachActive(transport: Transport, kind: TransportKind, token: number): void {
    if (this._activeListener) {
      this._activeListener();
      this._activeListener = null;
    }
    this._active = transport;
    this._activeKind = kind;
    this._activeListener = transport.onStateChange((change: TransportStateChange) => {
      if (token !== this._generation) return;
      if (this._active !== transport) return;
      if (this._cycling) return;
      this.handleActiveStateChange(change);
    });
  }

  private handleActiveStateChange(change: TransportStateChange): void {
    if (change.error) this._lastError = change.error;
    if (change.state === this._state) return;
    if (
      change.state === "reconnecting" ||
      change.state === "failed" ||
      change.state === "closed"
    ) {
      this.setState(change.state, change.error);
    } else if (change.state === "connected") {
      this.setState("connected");
    }
  }

  private detachActive(): Transport | null {
    const listener = this._activeListener;
    this._activeListener = null;
    if (listener) listener();
    const active = this._active;
    this._active = null;
    this._activeKind = null;
    this._connectedAt = null;
    return active;
  }

  private requireActive(): Transport {
    if (!this._active || this._state !== "connected") {
      throw new TransportError("No active transport connection", "not-connected");
    }
    return this._active;
  }

  private setState(next: TransportState, error?: Error): void {
    const previous = this._state;
    if (previous === next && !error) return;
    this._state = next;
    const now = Date.now();
    this._updatedAt = now;
    if (previous !== next) this._counts.stateChanges++;
    const change: TransportManagerStateChange = {
      state: next,
      previousState: previous,
      activeKind: this._activeKind,
      snapshot: this.snapshot(),
      timestamp: now,
      ...(error ? { error } : {}),
    };
    for (const listener of [...this._listeners]) {
      try {
        listener(change);
      } catch {
        // listener errors must not break transport state transitions
      }
    }
  }
}
