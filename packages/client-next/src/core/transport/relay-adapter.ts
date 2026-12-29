/**
 * Gateway Relay transport adapter: a browser/desktop-safe `Transport`
 * implementation backed by a single WebSocket to the Gateway entry
 * (`/api/transport/relay`) speaking the binary v2 multiplexed protocol.
 *
 * Protocol selection:
 * - The URL always carries `?transport=v2` (existing `transport=...` values are
 *   replaced) so the Gateway can select transport v2 without custom headers.
 * - Browser `WebSocket` cannot set custom request headers. `options.headers`
 *   is passed as the third constructor argument (`{ headers }`) for compatible
 *   non-browser implementations (e.g. `ws` in Electron main/Node); native
 *   browser sockets ignore it and rely on same-origin cookies.
 */
import { HostTransportSession } from "./host-session.ts";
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

export const DEFAULT_RELAY_CONNECT_TIMEOUT_MS = 10_000;
export const RELAY_TRANSPORT_V2_VALUE = "v2";

export interface RelayTransportOptions {
  /** Relay WebSocket URL, e.g. `/api/transport/relay` or `wss://host/api/transport/relay`. */
  url: string;
  /** WebSocket constructor override (tests, Electron/Node implementations). */
  WebSocketImpl?: typeof WebSocket;
  /**
   * Optional headers for WebSocket implementations that accept a third
   * `{ headers }` constructor argument. Native browser WebSockets cannot set
   * custom headers; use cookies there.
   */
  headers?: Record<string, string>;
  /** Optional WebSocket subprotocols forwarded to the constructor. */
  protocols?: string | string[];
  /** Connect timeout handed to `HostTransportSession` and used for the socket handshake. */
  connectTimeoutMs?: number;
}

/** Ensure a relay URL carries the `transport=v2` query parameter. */
export function withTransportV2(url: string): string {
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const pattern = /([?&])transport=[^&#]*/;
  if (pattern.test(base)) {
    return `${base.replace(pattern, "$1transport=v2")}${hash}`;
  }
  const separator =
    base.endsWith("?") || base.endsWith("&") ? "" : base.includes("?") ? "&" : "?";
  return `${base}${separator}transport=v2${hash}`;
}

type HeaderWebSocketCtor = new (
  url: string,
  protocols?: string | string[],
  options?: { headers?: Record<string, string> },
) => WebSocket;

function createRelaySocket(options: RelayTransportOptions, url: string): WebSocket {
  const Ctor = options.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!Ctor) {
    throw new TransportError(
      "WebSocket is not available in this environment",
      "unsupported",
      { kind: "relay" },
    );
  }
  const hasHeaders = options.headers !== undefined && Object.keys(options.headers).length > 0;
  if (hasHeaders) {
    try {
      const HeaderCtor = Ctor as unknown as HeaderWebSocketCtor;
      return options.protocols !== undefined
        ? new HeaderCtor(url, options.protocols, { headers: options.headers })
        : new HeaderCtor(url, undefined, { headers: options.headers });
    } catch {
      // Native browser WebSocket does not accept constructor options; fall through.
    }
  }
  try {
    return options.protocols !== undefined
      ? new Ctor(url, options.protocols)
      : new Ctor(url);
  } catch (error) {
    throw new TransportError(
      `Failed to create relay WebSocket: ${error instanceof Error ? error.message : String(error)}`,
      "connect-failed",
      { cause: error, kind: "relay" },
    );
  }
}

/**
 * `Transport` over a single Gateway Relay WebSocket using protocol v2.
 * Create one per connection attempt via `createRelayTransport()`.
 */
export class RelayTransport implements Transport {
  readonly kind: TransportKind = "relay";

  private readonly options: RelayTransportOptions;
  private readonly relayUrl: string;
  private readonly stateListeners = new Set<TransportStateListener>();

  private _state: TransportState = "idle";
  private _lastError: Error | null = null;
  private _session: HostTransportSession | null = null;
  private _sessionUnsubscribe: (() => void) | null = null;
  private _connectPromise: Promise<void> | null = null;
  private _generation = 0;

  constructor(options: RelayTransportOptions) {
    this.options = options;
    this.relayUrl = withTransportV2(options.url);
  }

  get state(): TransportState {
    return this._state;
  }

  /** The effective relay URL, including the `transport=v2` parameter. */
  get url(): string {
    return this.relayUrl;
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
      const error = createAbortError("Relay connect aborted", signal.reason);
      return Promise.reject(error);
    }
    if (this._state === "connected" && this._session) return Promise.resolve();
    if (this._connectPromise) return this._connectPromise;
    const promise = this.runConnect(signal);
    this._connectPromise = promise;
    const clear = (): void => {
      if (this._connectPromise === promise) this._connectPromise = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  close(): void {
    this._generation++;
    this._connectPromise = null;
    this.disposeSession();
    this.setState("closed");
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    const session = this.requireSession();
    try {
      return await session.request(request);
    } catch (error) {
      throw this.wrapError(error, "request-failed", "Relay request failed");
    }
  }

  async openSse(request: SseRequest): Promise<SseStream> {
    const session = this.requireSession();
    try {
      return await session.openSse(request);
    } catch (error) {
      throw this.wrapError(error, "request-failed", "Relay SSE open failed");
    }
  }

  async openWs(request: WsRequest): Promise<WsLike> {
    const session = this.requireSession();
    try {
      return await session.openWs(request);
    } catch (error) {
      throw this.wrapError(error, "request-failed", "Relay WebSocket open failed");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal                                                                   */
  /* ------------------------------------------------------------------------ */

  private async runConnect(signal?: AbortSignal): Promise<void> {
    const generation = ++this._generation;
    this._lastError = null;
    this.disposeSession();
    this.setState("connecting");

    let session: HostTransportSession | null = null;
    try {
      const socket = createRelaySocket(this.options, this.relayUrl);
      session = new HostTransportSession(socket, {
        kind: "relay",
        connectTimeoutMs: this.options.connectTimeoutMs ?? DEFAULT_RELAY_CONNECT_TIMEOUT_MS,
      });
      this._session = session;
      const unsubscribe = session.onStateChange((change) => {
        if (this._session !== session || generation !== this._generation) return;
        this.handleSessionState(change);
      });
      this._sessionUnsubscribe = unsubscribe;

      await session.connect(signal);

      if (generation !== this._generation) {
        session.close();
        throw new TransportError("Relay connect attempt superseded", "superseded", {
          kind: "relay",
        });
      }
      if (this._state !== "connected") this.setState("connected");
    } catch (error) {
      const failure =
        error instanceof TransportError
          ? error
          : toTransportError(error, "connect-failed", "Relay transport failed to connect");
      if (session) {
        if (this._session === session) this.disposeSession();
        else session.close();
      }
      if (generation === this._generation) {
        this._lastError = failure;
        if (this._state !== "closed" && this._state !== "failed") {
          this.setState("failed", failure);
        }
      }
      throw failure;
    }
  }

  private handleSessionState(change: TransportStateChange): void {
    switch (change.state) {
      case "connected":
        if (this._state !== "connected") this.setState("connected");
        return;
      case "failed":
        if (change.error) this._lastError = change.error;
        if (this._state !== "closed") this.setState("failed", change.error);
        return;
      case "closed":
        this._lastError = change.error ?? this._lastError;
        if (this._state !== "closed") this.setState("closed", change.error);
        return;
      case "connecting":
        if (this._state === "idle") this.setState("connecting");
        return;
      default:
        return;
    }
  }

  private disposeSession(): void {
    const unsubscribe = this._sessionUnsubscribe;
    this._sessionUnsubscribe = null;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
    const session = this._session;
    this._session = null;
    if (session) {
      try {
        session.close();
      } catch {
        // ignore close errors during cleanup
      }
    }
  }

  private requireSession(): HostTransportSession {
    if (!this._session || this._state !== "connected") {
      throw new TransportError("Relay transport is not connected", "not-connected", {
        kind: "relay",
      });
    }
    return this._session;
  }

  private wrapError(error: unknown, code: "request-failed", message: string): TransportError {
    if (error instanceof TransportError) return error;
    const converted = toTransportError(error, code, message);
    return new TransportError(converted.message, converted.code, {
      cause: converted,
      kind: "relay",
    });
  }

  private setState(next: TransportState, error?: Error): void {
    const previous = this._state;
    if (previous === next && error === undefined) return;
    this._state = next;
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
        // Listener failures must not break state transitions.
      }
    }
  }
}

/** Factory used by `TransportManager` factories for the `relay` kind. */
export function createRelayTransport(options: RelayTransportOptions): Transport {
  return new RelayTransport(options);
}
