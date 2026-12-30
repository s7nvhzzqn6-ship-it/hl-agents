/**
 * Browser/PWA WebRTC P2P transport adapter.
 *
 * Orchestrates Gateway HTTP signaling (`P2PSignalingClient`) and a standard
 * browser `RTCPeerConnection` to establish a single ordered, reliable
 * `RTCDataChannel` labeled `hl-transport`. Once the DataChannel is open it is
 * wrapped in `createRtcDataChannelCarrier()` and `HostTransportSession` with
 * `{ kind: "p2p" }`, so `request()` / `openSse()` / `openWs()` use the exact
 * same binary v2 multiplexed protocol as the Relay adapter.
 *
 * Signaling wire alignment (see `packages/gateway/src/modules/transport/signaling.ts`):
 * - Client offer/ICE signals are POSTed as `{ from: "client", type, payload, seq }`
 *   where `type` is `"offer" | "answer" | "candidate" | "bye" | "error"`.
 * - The adapter high-level kind `"ice"` maps to wire type `"candidate"` and
 *   inbound wire `"candidate"` maps back to `"ice"`.
 * - Offer/answer payload is `{ type, sdp }` (the service accepts `{ sdp }` or a
 *   raw SDP string). Candidate payload is `candidate.toJSON()` (the service
 *   accepts `{ candidate, sdpMid, sdpMLineIndex, usernameFragment }` or a string).
 * - `seq` is a strictly increasing client sender sequence (offer = 1, each ICE
 *   candidate = next); inbound signals are deduplicated and cursor-tracked by
 *   the server-assigned `seq` passed as `?after=<seq>`.
 *
 * Connect flow:
 *   createSession -> getIceServers -> new RTCPeerConnection -> create DataChannel
 *   -> createOffer/setLocalDescription -> POST offer -> poll signals (250 ms
 *   base with exponential backoff) -> setRemoteDescription(answer) -> trickle
 *   remote/local ICE candidates -> wait for DataChannel open with timeout ->
 *   wrap in HostTransportSession -> connected.
 *
 * Only a single DataChannel is created (`hl-transport`): the shared
 * `TransportMux` already multiplexes all channel classes (control/agent/http/
 * sse/ws/bulk) over one reliable ordered stream. This is sufficient for the
 * adapter and leaves multi-DataChannel prioritization as a future optimization.
 *
 * Browser-safe: no Node imports; WebRTC constructors are injectable for tests
 * (`RTCPeerConnectionImpl`, `RTCSessionDescriptionImpl`, `RTCIceCandidateImpl`)
 * and all peer/channel listeners accept EventTarget-style or `on*` shims.
 */
import { HostTransportSession } from "./host-session.ts";
import { createRtcDataChannelCarrier } from "./p2p-carrier.ts";
import type { RtcDataChannelCarrier } from "./p2p-carrier.ts";
import { P2PSignalingClient } from "./signaling-client.ts";
import type {
  P2PFetchImpl,
  P2PIceConfig,
  P2PSignalMessage,
  RTCIceServerLike,
} from "./signaling-client.ts";
import { TransportError, toTransportError } from "./types.ts";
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

export const DEFAULT_P2P_CONNECT_TIMEOUT_MS = 4_000;
export const DEFAULT_P2P_POLL_INTERVAL_MS = 250;
export const DEFAULT_P2P_MAX_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_P2P_POLL_BACKOFF_FACTOR = 1.5;
export const DEFAULT_P2P_DATA_CHANNEL_LABEL = "hl-transport";

export interface P2PTransportOptions {
  /** Target Host id used when creating the P2P signaling session. */
  hostId: string;
  /** Client-generated device id (<= 64 chars) bound into the ticket. */
  deviceId?: string;
  /** Requested channel scopes (Gateway intersects with user permissions). */
  scopes?: string[];
  /** Fetch implementation override (tests). Defaults to global `fetch`. */
  fetchImpl?: P2PFetchImpl;
  /** Optional Gateway origin/base URL prefix for signaling requests. */
  baseUrl?: string;
  /** Credentials mode for signaling fetches. Defaults to `"include"` (cookies). */
  credentials?: RequestCredentials;
  /** Extra headers for signaling requests. */
  headers?: Record<string, string>;
  /** WebRTC constructor overrides (fake/mock implementations in tests). */
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  RTCSessionDescriptionImpl?: typeof RTCSessionDescription;
  RTCIceCandidateImpl?: typeof RTCIceCandidate;
  /** Total connect timeout from session creation to DataChannel open. Default 4s. */
  connectTimeoutMs?: number;
  /** Base signal poll interval. Default 250 ms. */
  pollIntervalMs?: number;
  /** Maximum backoff poll interval. Default 2000 ms. */
  maxPollIntervalMs?: number;
  /** Poll backoff multiplier when no signals arrive. Default 1.5. */
  pollBackoffFactor?: number;
  /** Ordered reliable DataChannel label. Default `"hl-transport"`. */
  dataChannelLabel?: string;
  /** ICE transport policy override (e.g. `"relay"` for TURN-only deployments). */
  iceTransportPolicy?: RTCIceTransportPolicy;
  /** Optional state-change callback (in addition to `onStateChange()`). */
  onStateChange?: (change: TransportStateChange) => void;
  /** Transport kind reported in state changes/errors. Defaults to `"p2p"`. */
  kind?: TransportKind;
}

interface ConnectAttempt {
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly peer: RTCPeerConnection;
  readonly dataChannel: RTCDataChannel;
  readonly resolveAnswer: () => void;
  lastInboundSeq: number;
  remoteDescriptionSet: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  stopped: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
      // Fall through to manual serialization.
    }
  }
  if (typeof record.candidate !== "string") return undefined;
  const payload: Record<string, unknown> = { candidate: record.candidate };
  if (typeof record.sdpMid === "string" || record.sdpMid === null) {
    payload.sdpMid = record.sdpMid;
  }
  if (typeof record.sdpMLineIndex === "number" || record.sdpMLineIndex === null) {
    payload.sdpMLineIndex = record.sdpMLineIndex;
  }
  if (typeof record.usernameFragment === "string" || record.usernameFragment === null) {
    payload.usernameFragment = record.usernameFragment;
  }
  return payload;
}

function extractRemoteDescription(
  payload: unknown,
  fallbackType: RTCSdpType,
): RTCSessionDescriptionInit | null {
  if (typeof payload === "string") {
    return payload.length > 0 ? { type: fallbackType, sdp: payload } : null;
  }
  if (!isRecord(payload)) return null;
  const nested = payload.description ?? payload.sessionDescription;
  if (nested !== undefined && nested !== payload) {
    const parsed = extractRemoteDescription(nested, fallbackType);
    if (parsed) {
      if (payload.type === "offer" || payload.type === "answer") {
        return { ...parsed, type: payload.type };
      }
      return parsed;
    }
  }
  if (typeof payload.sdp !== "string" || payload.sdp.length === 0) return null;
  const type: RTCSdpType =
    payload.type === "answer" || payload.type === "offer" || payload.type === "pranswer"
      ? payload.type
      : fallbackType;
  return { type, sdp: payload.sdp };
}

function extractCandidateInit(payload: unknown): RTCIceCandidateInit | null {
  if (typeof payload === "string") {
    return payload.length > 0 ? { candidate: payload } : null;
  }
  if (!isRecord(payload)) return null;
  const source = isRecord(payload.candidate) ? payload.candidate : payload;
  const rawCandidate = source.candidate;
  if (typeof rawCandidate !== "string" || rawCandidate.length === 0) return null;
  const init: RTCIceCandidateInit = { candidate: rawCandidate };
  if (typeof source.sdpMid === "string" || source.sdpMid === null) {
    init.sdpMid = source.sdpMid;
  }
  if (typeof source.sdpMLineIndex === "number" || source.sdpMLineIndex === null) {
    init.sdpMLineIndex = source.sdpMLineIndex;
  }
  if (typeof source.usernameFragment === "string" || source.usernameFragment === null) {
    init.usernameFragment = source.usernameFragment;
  }
  return init;
}

function extractReason(payload: unknown, fallback: string): string {
  if (typeof payload === "string" && payload.trim().length > 0) return payload.trim();
  if (isRecord(payload)) {
    for (const key of ["reason", "message", "error"]) {
      const value = payload[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  return fallback;
}

function toRtcIceServers(servers: readonly RTCIceServerLike[]): RTCIceServer[] {
  const out: RTCIceServer[] = [];
  for (const server of servers) {
    const entry: RTCIceServer = { urls: server.urls };
    if (server.username !== undefined) entry.username = server.username;
    if (server.credential !== undefined) entry.credential = server.credential;
    if (server.credentialType === "password" || server.credentialType === "oauth") {
      (entry as RTCIceServer & { credentialType?: string }).credentialType =
        server.credentialType;
    }
    out.push(entry);
  }
  return out;
}

/**
 * Attach a listener to an EventTarget-like object, falling back to the `on*`
 * event handler property for minimal fakes. Returns an idempotent unsubscribe.
 */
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

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  makeAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function withCallerAbort(
  promise: Promise<void>,
  signal: AbortSignal,
  makeError: () => Error,
): Promise<void> {
  if (signal.aborted) {
    // The underlying attempt may still be shared with other callers; mark its
    // eventual rejection as handled for this caller.
    promise.catch(() => {});
    return Promise.reject(makeError());
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      promise.catch(() => {});
      reject(makeError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      new TransportError("P2P signal poll aborted", "aborted", { cause: signal.reason }),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new TransportError("P2P signal poll aborted", "aborted", { cause: signal.reason }));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForDataChannelOpen(
  channel: RTCDataChannel,
  signal: AbortSignal,
  kind: TransportKind,
): Promise<void> {
  const state = (channel as { readyState?: string }).readyState;
  if (state === "open") return Promise.resolve();
  if (state === "closing" || state === "closed") {
    return Promise.reject(
      new TransportError("P2P DataChannel closed before opening", "p2p-failed", { kind }),
    );
  }
  if (signal.aborted) {
    return Promise.reject(
      new TransportError("P2P DataChannel open aborted", "aborted", {
        cause: signal.reason,
        kind,
      }),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let offOpen: () => void = () => {};
    let offClose: () => void = () => {};
    let offError: () => void = () => {};
    const cleanup = (): void => {
      offOpen();
      offClose();
      offError();
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = (): void => {
      finish(
        new TransportError("P2P DataChannel open aborted", "aborted", {
          cause: signal.reason,
          kind,
        }),
      );
    };
    offOpen = addTargetListener(channel, "open", () => finish());
    offClose = addTargetListener(channel, "close", () =>
      finish(new TransportError("P2P DataChannel closed before opening", "p2p-failed", { kind })),
    );
    offError = addTargetListener(channel, "error", () =>
      finish(new TransportError("P2P DataChannel error before opening", "p2p-failed", { kind })),
    );
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if ((channel as { readyState?: string }).readyState === "open") finish();
  });
}

/**
 * `Transport` implementation over a browser WebRTC PeerConnection + single
 * binary DataChannel, signaled through the Gateway HTTP P2P API.
 */
export class P2PTransport implements Transport {
  readonly kind: TransportKind;

  private readonly options: P2PTransportOptions;
  private readonly signaling: P2PSignalingClient;
  private readonly stateListeners = new Set<TransportStateListener>();

  private _state: TransportState = "idle";
  private _lastError: Error | null = null;
  private _session: HostTransportSession | null = null;
  private _sessionUnsubscribe: (() => void) | null = null;
  private _carrier: RtcDataChannelCarrier | null = null;
  private _peer: RTCPeerConnection | null = null;
  private _dataChannel: RTCDataChannel | null = null;
  private _peerCleanup: (() => void) | null = null;
  private _sessionId: string | null = null;
  private _generation = 0;
  private _connectPromise: Promise<void> | null = null;
  private _attemptAbort: AbortController | null = null;
  private _pollAbort: AbortController | null = null;
  private _pollGeneration: number | null = null;
  private _outgoingSeq = 0;
  private _signalQueue: Promise<void> = Promise.resolve();

  constructor(options: P2PTransportOptions) {
    this.options = options;
    this.kind = options.kind ?? "p2p";
    this.signaling = new P2PSignalingClient({
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
      kind: this.kind,
    });
    if (options.onStateChange) this.stateListeners.add(options.onStateChange);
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
      return Promise.reject(
        new TransportError("P2P connect aborted", "aborted", {
          cause: signal.reason,
          kind: this.kind,
        }),
      );
    }
    if (this._state === "connected" && this._session) return Promise.resolve();
    if (this._connectPromise) {
      if (!signal) return this._connectPromise;
      return withCallerAbort(
        this._connectPromise,
        signal,
        () =>
          new TransportError("P2P connect aborted", "aborted", {
            cause: signal.reason,
            kind: this.kind,
          }),
      );
    }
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
    const controller = this._attemptAbort;
    this._attemptAbort = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(new TransportError("P2P transport closed", "closed", { kind: this.kind }));
    }
    this._connectPromise = null;
    this.stopPolling();
    const sessionId = this.disposeActiveConnection();
    if (sessionId) this.notifySessionClosed(sessionId, "closed");
    if (this._state !== "closed") this.setState("closed");
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    const session = this.requireSession();
    try {
      return await session.request(request);
    } catch (error) {
      throw this.wrapSessionError(error, "P2P request failed");
    }
  }

  async openSse(request: SseRequest): Promise<SseStream> {
    const session = this.requireSession();
    try {
      return await session.openSse(request);
    } catch (error) {
      throw this.wrapSessionError(error, "P2P SSE open failed");
    }
  }

  async openWs(request: WsRequest): Promise<WsLike> {
    const session = this.requireSession();
    try {
      return await session.openWs(request);
    } catch (error) {
      throw this.wrapSessionError(error, "P2P WebSocket open failed");
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Connect flow                                                               */
  /* ------------------------------------------------------------------------ */

  private async runConnect(callerSignal?: AbortSignal): Promise<void> {
    const generation = ++this._generation;
    this._lastError = null;
    this._outgoingSeq = 0;
    this._signalQueue = Promise.resolve();
    this.disposeActiveConnection();
    this.setState("connecting");

    const controller = new AbortController();
    this._attemptAbort = controller;
    const attemptSignal = controller.signal;
    const timeoutMs = this.options.connectTimeoutMs ?? DEFAULT_P2P_CONNECT_TIMEOUT_MS;
    const timeoutMessage = `P2P connection timed out after ${timeoutMs}ms`;
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (attemptSignal.aborted) return;
        timedOut = true;
        controller.abort(new TransportError(timeoutMessage, "p2p-timeout", { kind: this.kind }));
      }, timeoutMs);
    }
    const onCallerAbort = (): void => {
      if (!attemptSignal.aborted) controller.abort(callerSignal?.reason);
    };
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let peer: RTCPeerConnection | null = null;
    let dataChannel: RTCDataChannel | null = null;
    let peerCleanup: (() => void) | null = null;
    let carrier: RtcDataChannelCarrier | null = null;
    let session: HostTransportSession | null = null;
    let sessionUnsubscribe: (() => void) | null = null;
    let sessionId: string | null = null;

    try {
      if (attemptSignal.aborted) {
        throw this.abortErrorFromSignal(attemptSignal, "P2P connect aborted");
      }

      const createInput: {
        hostId: string;
        deviceId?: string;
        scopes?: string[];
      } = { hostId: this.options.hostId };
      if (this.options.deviceId !== undefined) createInput.deviceId = this.options.deviceId;
      if (this.options.scopes !== undefined) createInput.scopes = this.options.scopes;
      const created = await this.raceAttempt(
        this.signaling.createSession(createInput, { signal: attemptSignal }),
        attemptSignal,
        "P2P session creation aborted",
      );
      sessionId = created.sessionId;
      if (this._generation === generation) this._sessionId = sessionId;
      this.ensureAttemptActive(generation);

      let iceConfig: P2PIceConfig;
      try {
        iceConfig = await this.raceAttempt(
          this.signaling.getIceServers({ sessionId, signal: attemptSignal }),
          attemptSignal,
          "P2P ICE config request aborted",
        );
      } catch (error) {
        if (attemptSignal.aborted) throw error;
        const canFallback =
          error instanceof TransportError
            ? error.code === "request-failed" ||
              error.code === "p2p-session-not-found" ||
              error.code === "unknown"
            : true;
        if (
          canFallback &&
          created.iceServers !== undefined &&
          created.iceServers.length > 0
        ) {
          iceConfig = {
            iceServers: created.iceServers,
            ...(created.iceTransportPolicy !== undefined
              ? { iceTransportPolicy: created.iceTransportPolicy }
              : {}),
          };
        } else {
          throw error;
        }
      }
      this.ensureAttemptActive(generation);

      const iceServers = toRtcIceServers(
        iceConfig.iceServers.length > 0 ? iceConfig.iceServers : (created.iceServers ?? []),
      );
      const policy =
        this.options.iceTransportPolicy ?? iceConfig.iceTransportPolicy ?? created.iceTransportPolicy;
      const PeerCtor = this.resolvePeerConnectionCtor();
      const configuration: RTCConfiguration = { iceServers };
      if (policy !== undefined) configuration.iceTransportPolicy = policy;

      try {
        peer = new PeerCtor(configuration);
      } catch (error) {
        throw new TransportError("Failed to create RTCPeerConnection", "p2p-failed", {
          cause: error,
          kind: this.kind,
        });
      }
      if (this._generation === generation) this._peer = peer;

      try {
        dataChannel = peer.createDataChannel(
          this.options.dataChannelLabel ?? DEFAULT_P2P_DATA_CHANNEL_LABEL,
          { ordered: true },
        );
      } catch (error) {
        throw new TransportError("Failed to create P2P DataChannel", "p2p-failed", {
          cause: error,
          kind: this.kind,
        });
      }
      if (this._generation === generation) this._dataChannel = dataChannel;

      let resolveAnswer: () => void = () => {};
      const answerPromise = new Promise<void>((resolve) => {
        resolveAnswer = resolve;
      });
      const attempt: ConnectAttempt = {
        generation,
        signal: attemptSignal,
        peer,
        dataChannel,
        resolveAnswer: () => resolveAnswer(),
        lastInboundSeq: 0,
        remoteDescriptionSet: false,
        pendingCandidates: [],
        stopped: false,
      };

      const pendingChannel = dataChannel;
      const dcOpenPromise = waitForDataChannelOpen(pendingChannel, attemptSignal, this.kind);
      // Avoid unhandled rejection while offers are being negotiated; the
      // promise is awaited later and still rejects with the same error.
      dcOpenPromise.catch(() => {});

      // Trickled local candidates emitted during setLocalDescription() are
      // buffered until the offer signal has been POSTed (so the offer always
      // occupies client seq 1 and reaches the Host first).
      let localSignalsReady = false;
      const pendingLocalCandidates: unknown[] = [];
      const sendLocalCandidate = (payload: unknown): void => {
        void this.queueSignal(
          sessionId as string,
          { kind: "ice", payload },
          attemptSignal,
          attempt.generation,
        ).catch((error: unknown) => {
          if (!attempt.stopped) this.failAttempt(attempt, error);
        });
      };
      const iceCandidateHandler = (event: unknown): void => {
        if (attempt.generation !== this._generation || attemptSignal.aborted) return;
        const candidate = (event as { candidate?: unknown } | null)?.candidate;
        if (candidate === null || candidate === undefined) return;
        const payload = candidateToPayload(candidate);
        if (payload === undefined) return;
        if (!localSignalsReady) {
          pendingLocalCandidates.push(payload);
          return;
        }
        sendLocalCandidate(payload);
      };
      const peerStateHandler = (): void => {
        if (attempt.generation !== this._generation) return;
        const stateView = peer as unknown as {
          connectionState?: string;
          iceConnectionState?: string;
        };
        const connectionState = stateView.connectionState;
        const iceState = stateView.iceConnectionState;
        const failed =
          connectionState === "failed" ||
          connectionState === "closed" ||
          iceState === "failed";
        if (!failed) return;
        const description =
          connectionState === "failed" || connectionState === "closed"
            ? `connection ${connectionState}`
            : `ICE ${String(iceState)}`;
        const error = new TransportError(`P2P peer ${description}`, "p2p-failed", {
          kind: this.kind,
        });
        if (this._state === "connected") {
          this.failActive(error);
        } else if (!attemptSignal.aborted) {
          controller.abort(error);
        }
      };
      const peerBindings: Array<() => void> = [
        addTargetListener(peer, "icecandidate", iceCandidateHandler),
        addTargetListener(peer, "connectionstatechange", peerStateHandler),
        addTargetListener(peer, "iceconnectionstatechange", peerStateHandler),
      ];
      let cleaned = false;
      peerCleanup = () => {
        if (cleaned) return;
        cleaned = true;
        for (const off of peerBindings.splice(0)) {
          try {
            off();
          } catch {
            // ignore
          }
        }
      };
      if (this._generation === generation) this._peerCleanup = peerCleanup;

      const producedOffer = await this.raceAttempt(
        Promise.resolve().then(() => peer!.createOffer()),
        attemptSignal,
        "P2P createOffer aborted",
      );
      let offerInit: RTCSessionDescriptionInit;
      if (typeof producedOffer === "string") {
        offerInit = { type: "offer", sdp: producedOffer };
      } else if (
        isRecord(producedOffer) &&
        typeof producedOffer.sdp === "string" &&
        producedOffer.sdp.length > 0
      ) {
        offerInit = { type: "offer", sdp: producedOffer.sdp };
      } else {
        throw new TransportError("P2P createOffer returned no SDP", "p2p-failed", {
          kind: this.kind,
        });
      }
      await this.raceAttempt(
        Promise.resolve().then(() => peer!.setLocalDescription(offerInit)),
        attemptSignal,
        "P2P setLocalDescription aborted",
      );
      const localDescription = peer.localDescription;
      const localSdp =
        localDescription && typeof localDescription.sdp === "string" && localDescription.sdp.length > 0
          ? localDescription.sdp
          : offerInit.sdp;
      if (!localSdp) {
        throw new TransportError("P2P local description has no SDP", "p2p-failed", {
          kind: this.kind,
        });
      }

      await this.queueSignal(
        sessionId,
        { kind: "offer", payload: { type: "offer", sdp: localSdp } },
        attemptSignal,
        generation,
      );
      this.ensureAttemptActive(generation);
      localSignalsReady = true;
      for (const payload of pendingLocalCandidates.splice(0)) {
        sendLocalCandidate(payload);
      }

      this.startPolling(sessionId, attempt);

      await this.raceAttempt(
        Promise.all([answerPromise, dcOpenPromise]).then(() => undefined),
        attemptSignal,
        "P2P DataChannel open aborted",
      );
      this.ensureAttemptActive(generation);

      this.stopPolling(generation);
      attempt.stopped = true;

      carrier = createRtcDataChannelCarrier(pendingChannel);
      const transportSession = new HostTransportSession(carrier, {
        kind: this.kind,
        connectTimeoutMs: timeoutMs > 0 ? timeoutMs : DEFAULT_P2P_CONNECT_TIMEOUT_MS,
      });
      session = transportSession;
      if (this._generation === generation) {
        this._carrier = carrier;
        this._session = transportSession;
      }
      const unsubscribe = transportSession.onStateChange((change) => {
        if (this._generation !== generation || this._session !== transportSession) return;
        this.handleSessionState(change, transportSession);
      });
      sessionUnsubscribe = unsubscribe;

      await this.raceAttempt(
        transportSession.connect(attemptSignal),
        attemptSignal,
        "P2P transport session connect aborted",
      );
      this.ensureAttemptActive(generation);
      if (this._state === "failed") {
        throw this._lastError ?? new TransportError("P2P session failed", "p2p-failed", { kind: this.kind });
      }
      if (this._generation === generation) {
        this._sessionUnsubscribe = sessionUnsubscribe;
        sessionUnsubscribe = null;
        if (this._state !== "connected") this.setState("connected");
      }
    } catch (error) {
      this.stopPolling(generation);
      if (peerCleanup) {
        try {
          peerCleanup();
        } catch {
          // ignore
        }
        if (this._peerCleanup === peerCleanup) this._peerCleanup = null;
      }
      const localSessionUnsubscribe = sessionUnsubscribe;
      if (localSessionUnsubscribe) {
        try {
          localSessionUnsubscribe();
        } catch {
          // ignore
        }
      }
      if (session) {
        try {
          session.close();
        } catch {
          // ignore
        }
      }
      if (carrier) {
        try {
          carrier.dispose();
        } catch {
          // ignore
        }
      }
      if (dataChannel) {
        try {
          const state = (dataChannel as { readyState?: string }).readyState;
          if (state === "open" || state === "connecting" || state === undefined) {
            dataChannel.close();
          }
        } catch {
          // ignore
        }
      }
      if (peer) {
        try {
          peer.close();
        } catch {
          // ignore
        }
      }
      if (this._peer === peer) this._peer = null;
      if (this._dataChannel === dataChannel) this._dataChannel = null;
      if (this._session === session) this._session = null;
      if (this._carrier === carrier) this._carrier = null;
      if (this._sessionId === sessionId) this._sessionId = null;

      const failure = this.normalizeConnectError(error, attemptSignal, generation, timedOut, timeoutMessage);
      if (generation === this._generation) {
        this._lastError = failure;
        if (this._state !== "closed" && this._state !== "failed") {
          this.setState("failed", failure);
        }
        if (sessionId) {
          this.notifySessionClosed(
            sessionId,
            failure.code === "p2p-timeout" ? "timeout" : "failed",
          );
        }
      }
      throw failure;
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
      if (this._attemptAbort === controller) this._attemptAbort = null;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Signaling / polling                                                        */
  /* ------------------------------------------------------------------------ */

  private resolvePeerConnectionCtor(): typeof RTCPeerConnection {
    const Ctor =
      this.options.RTCPeerConnectionImpl ??
      (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    if (typeof Ctor !== "function") {
      throw new TransportError(
        "WebRTC RTCPeerConnection is not available in this environment",
        "unsupported",
        { kind: this.kind },
      );
    }
    return Ctor;
  }

  private makeSessionDescription(init: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
    const Impl =
      this.options.RTCSessionDescriptionImpl ??
      (globalThis as { RTCSessionDescription?: typeof RTCSessionDescription }).RTCSessionDescription;
    if (typeof Impl === "function") {
      try {
        return new Impl(init);
      } catch {
        return init;
      }
    }
    return init;
  }

  private makeIceCandidate(init: RTCIceCandidateInit): RTCIceCandidateInit {
    const Impl =
      this.options.RTCIceCandidateImpl ??
      (globalThis as { RTCIceCandidate?: typeof RTCIceCandidate }).RTCIceCandidate;
    if (typeof Impl === "function") {
      try {
        return new Impl(init);
      } catch {
        return init;
      }
    }
    return init;
  }

  /**
   * Serialize outgoing signals in call order and assign a strictly increasing
   * client sender `seq` (required by the Gateway signaling service).
   */
  private queueSignal(
    sessionId: string,
    input: { kind: "offer" | "answer" | "ice" | "bye" | "error"; payload?: unknown },
    signal?: AbortSignal,
    generation?: number,
  ): Promise<P2PSignalMessage | null> {
    const seq = ++this._outgoingSeq;
    const requestInput = { ...input, seq };
    const run = this._signalQueue.then(() => {
      if (generation !== undefined && generation !== this._generation) {
        throw new TransportError("P2P connect attempt superseded", "superseded", {
          kind: this.kind,
        });
      }
      return this.signaling.exchangeSignal(sessionId, requestInput, signal ? { signal } : {});
    });
    this._signalQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private startPolling(sessionId: string, attempt: ConnectAttempt): void {
    this.stopPolling();
    const pollAbort = new AbortController();
    this._pollAbort = pollAbort;
    this._pollGeneration = attempt.generation;
    const onAttemptAbort = (): void => {
      if (!pollAbort.signal.aborted) pollAbort.abort(attempt.signal.reason);
    };
    if (attempt.signal.aborted) pollAbort.abort(attempt.signal.reason);
    else attempt.signal.addEventListener("abort", onAttemptAbort, { once: true });

    const baseInterval = Math.max(1, this.options.pollIntervalMs ?? DEFAULT_P2P_POLL_INTERVAL_MS);
    const maxInterval = Math.max(
      baseInterval,
      this.options.maxPollIntervalMs ?? DEFAULT_P2P_MAX_POLL_INTERVAL_MS,
    );
    const factor =
      this.options.pollBackoffFactor !== undefined && this.options.pollBackoffFactor > 1
        ? this.options.pollBackoffFactor
        : DEFAULT_P2P_POLL_BACKOFF_FACTOR;

    const loop = async (): Promise<void> => {
      let interval = baseInterval;
      try {
        while (
          !pollAbort.signal.aborted &&
          !attempt.stopped &&
          attempt.generation === this._generation
        ) {
          let messages: P2PSignalMessage[];
          try {
            messages = await raceWithSignal(
              this.signaling.pollSignals(sessionId, attempt.lastInboundSeq, {
                signal: pollAbort.signal,
              }),
              pollAbort.signal,
              () => this.abortErrorFromSignal(pollAbort.signal, "P2P signal poll aborted"),
            );
          } catch (error) {
            if (pollAbort.signal.aborted) return;
            this.failAttempt(attempt, error);
            return;
          }
          if (messages.length > 0) {
            interval = baseInterval;
            for (const message of messages) {
              if (pollAbort.signal.aborted || attempt.stopped) return;
              const seq = message.seq;
              if (seq !== undefined) {
                if (seq <= attempt.lastInboundSeq) continue;
                attempt.lastInboundSeq = seq;
              }
              if (message.from === "client") continue;
              try {
                await this.handleInboundSignal(message, attempt, pollAbort.signal);
              } catch (error) {
                if (pollAbort.signal.aborted) return;
                this.failAttempt(attempt, error);
                return;
              }
            }
            continue;
          }
          try {
            await delay(interval, pollAbort.signal);
          } catch {
            return;
          }
          interval = Math.min(maxInterval, Math.max(interval + 1, Math.round(interval * factor)));
        }
      } finally {
        attempt.signal.removeEventListener("abort", onAttemptAbort);
        if (this._pollAbort === pollAbort) {
          this._pollAbort = null;
          this._pollGeneration = null;
        }
      }
    };
    void loop().catch(() => {});
  }

  private stopPolling(generation?: number): void {
    if (generation !== undefined && this._pollGeneration !== generation) return;
    const controller = this._pollAbort;
    this._pollAbort = null;
    this._pollGeneration = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
  }

  private failAttempt(attempt: ConnectAttempt, error: unknown): void {
    if (attempt.stopped || attempt.generation !== this._generation) return;
    if (attempt.signal.aborted) return;
    const failure =
      error instanceof TransportError
        ? error
        : new TransportError(
            error instanceof Error ? error.message : String(error),
            "p2p-failed",
            { cause: error, kind: this.kind },
          );
    const controller = this._attemptAbort;
    if (controller && !controller.signal.aborted) controller.abort(failure);
  }

  private async handleInboundSignal(
    message: P2PSignalMessage,
    attempt: ConnectAttempt,
    signal: AbortSignal,
  ): Promise<void> {
    if (message.kind === "answer") {
      if (attempt.remoteDescriptionSet) return;
      const descriptionInit = extractRemoteDescription(message.payload, "answer");
      if (!descriptionInit) {
        throw new TransportError("P2P answer signal is missing SDP", "p2p-failed", {
          kind: this.kind,
        });
      }
      const description = this.makeSessionDescription({ ...descriptionInit, type: "answer" });
      await raceWithSignal(
        Promise.resolve().then(() => attempt.peer.setRemoteDescription(description)),
        signal,
        () => this.abortErrorFromSignal(signal, "P2P setRemoteDescription aborted"),
      );
      attempt.remoteDescriptionSet = true;
      const pending = attempt.pendingCandidates.splice(0);
      for (const candidateInit of pending) {
        await this.addRemoteCandidate(attempt, candidateInit, signal);
      }
      attempt.resolveAnswer();
      return;
    }
    if (message.kind === "ice") {
      const candidateInit = extractCandidateInit(message.payload);
      if (!candidateInit) return;
      if (!attempt.remoteDescriptionSet) {
        attempt.pendingCandidates.push(candidateInit);
        return;
      }
      await this.addRemoteCandidate(attempt, candidateInit, signal);
      return;
    }
    if (message.kind === "bye") {
      const reason = extractReason(message.payload, "bye");
      throw new TransportError(`P2P session closed by host: ${reason}`, "p2p-failed", {
        kind: this.kind,
      });
    }
    if (message.kind === "error") {
      const reason = extractReason(message.payload, "error");
      throw new TransportError(`P2P session failed on host: ${reason}`, "p2p-failed", {
        kind: this.kind,
      });
    }
    if (message.kind === "offer") {
      throw new TransportError("Unexpected P2P offer from host", "p2p-failed", {
        kind: this.kind,
      });
    }
  }

  private async addRemoteCandidate(
    attempt: ConnectAttempt,
    candidateInit: RTCIceCandidateInit,
    signal: AbortSignal,
  ): Promise<void> {
    const candidate = this.makeIceCandidate(candidateInit);
    await raceWithSignal(
      Promise.resolve().then(() => attempt.peer.addIceCandidate(candidate)),
      signal,
      () => this.abortErrorFromSignal(signal, "P2P addIceCandidate aborted"),
    );
  }

  /* ------------------------------------------------------------------------ */
  /* Established connection lifecycle                                           */
  /* ------------------------------------------------------------------------ */

  private handleSessionState(
    change: TransportStateChange,
    session: HostTransportSession,
  ): void {
    if (this._session !== session) return;
    switch (change.state) {
      case "connected":
        if (this._state !== "connected") this.setState("connected");
        return;
      case "failed": {
        const error =
          change.error instanceof TransportError
            ? this.classifyTransportError(change.error)
            : new TransportError(change.error?.message ?? "P2P session failed", "p2p-failed", {
                ...(change.error ? { cause: change.error } : {}),
                kind: this.kind,
              });
        this.failActive(error);
        return;
      }
      case "closed": {
        if (this._state === "closed") return;
        this.stopPolling();
        const sessionId = this.disposeActiveConnection();
        this._lastError = change.error ?? this._lastError;
        if (sessionId) this.notifySessionClosed(sessionId, "closed");
        this.setState("closed", change.error);
        return;
      }
      case "connecting":
        if (this._state === "idle") this.setState("connecting");
        return;
      default:
        return;
    }
  }

  private failActive(error: TransportError): void {
    if (this._state === "closed" || this._state === "failed") {
      this._lastError = error;
      return;
    }
    this._lastError = error;
    this.stopPolling();
    const sessionId = this.disposeActiveConnection();
    if (sessionId) this.notifySessionClosed(sessionId, "failed");
    this.setState("failed", error);
  }

  private disposeActiveConnection(): string | null {
    const sessionId = this._sessionId;
    this._sessionId = null;
    const unsubscribe = this._sessionUnsubscribe;
    this._sessionUnsubscribe = null;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
    const cleanup = this._peerCleanup;
    this._peerCleanup = null;
    if (cleanup) {
      try {
        cleanup();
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
        // ignore
      }
    }
    const carrier = this._carrier;
    this._carrier = null;
    if (carrier) {
      try {
        carrier.dispose();
      } catch {
        // ignore
      }
    }
    const channel = this._dataChannel;
    this._dataChannel = null;
    if (channel) {
      try {
        const state = (channel as { readyState?: string }).readyState;
        if (state === "open" || state === "connecting" || state === undefined) {
          channel.close();
        }
      } catch {
        // ignore
      }
    }
    const peer = this._peer;
    this._peer = null;
    if (peer) {
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    return sessionId;
  }

  /** Best-effort signaling teardown; never throws and never blocks callers. */
  private notifySessionClosed(sessionId: string, reason: string): void {
    try {
      const bye = this.signaling.exchangeSignal(sessionId, {
        kind: "bye",
        payload: { reason },
      });
      bye.catch(() => {});
    } catch {
      // ignore signaling errors during teardown
    }
    try {
      const closed = this.signaling.closeSession(sessionId, { reason });
      closed.catch(() => {});
    } catch {
      // ignore signaling errors during teardown
    }
  }

  private requireSession(): HostTransportSession {
    if (!this._session || this._state !== "connected") {
      throw new TransportError("P2P transport is not connected", "not-connected", {
        kind: this.kind,
      });
    }
    return this._session;
  }

  private wrapSessionError(error: unknown, message: string): TransportError {
    if (error instanceof TransportError) {
      if (error.kind === this.kind) return error;
      return new TransportError(error.message, error.code, { cause: error, kind: this.kind });
    }
    const converted = toTransportError(error, "request-failed", message);
    return new TransportError(converted.message, converted.code, {
      cause: converted,
      kind: this.kind,
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Abort / error normalization                                                */
  /* ------------------------------------------------------------------------ */

  private raceAttempt<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    message: string,
  ): Promise<T> {
    return raceWithSignal(promise, signal, () => this.abortErrorFromSignal(signal, message));
  }

  private ensureAttemptActive(generation: number): void {
    if (generation !== this._generation) {
      throw new TransportError("P2P connect attempt superseded", "superseded", {
        kind: this.kind,
      });
    }
  }

  private abortErrorFromSignal(signal: AbortSignal, message: string): TransportError {
    const reason = signal.reason;
    if (reason instanceof TransportError) return this.classifyTransportError(reason);
    if (reason !== undefined) {
      return new TransportError(message, "aborted", { cause: reason, kind: this.kind });
    }
    return new TransportError(message, "aborted", { kind: this.kind });
  }

  private classifyTransportError(error: TransportError): TransportError {
    const mappedCode =
      error.code === "connect-timeout" || error.code === "p2p-timeout"
        ? "p2p-timeout"
        : error.code;
    const preserve =
      mappedCode === "aborted" ||
      mappedCode === "closed" ||
      mappedCode === "superseded" ||
      mappedCode === "p2p-disabled" ||
      mappedCode === "p2p-unsupported" ||
      mappedCode === "p2p-timeout" ||
      mappedCode === "p2p-failed" ||
      mappedCode === "p2p-session-not-found" ||
      mappedCode === "unauthorized" ||
      mappedCode === "forbidden" ||
      mappedCode === "host-offline" ||
      mappedCode === "unsupported";
    if (!preserve) {
      return new TransportError(error.message, "p2p-failed", {
        cause: error,
        kind: this.kind,
      });
    }
    if (error.kind === this.kind && mappedCode === error.code) return error;
    return new TransportError(error.message, mappedCode, { cause: error, kind: this.kind });
  }

  private normalizeConnectError(
    error: unknown,
    signal: AbortSignal,
    generation: number,
    timedOut: boolean,
    timeoutMessage: string,
  ): TransportError {
    if (generation !== this._generation) {
      if (this._state === "closed") {
        return new TransportError("P2P transport closed", "closed", {
          ...(error !== undefined ? { cause: error } : {}),
          kind: this.kind,
        });
      }
      return new TransportError("P2P connect attempt superseded", "superseded", {
        ...(error !== undefined ? { cause: error } : {}),
        kind: this.kind,
      });
    }
    if (timedOut) {
      if (error instanceof TransportError && error.code === "p2p-timeout") {
        return this.classifyTransportError(error);
      }
      return new TransportError(timeoutMessage, "p2p-timeout", {
        ...(error !== undefined ? { cause: error } : {}),
        kind: this.kind,
      });
    }
    if (error instanceof TransportError) return this.classifyTransportError(error);
    if (signal.aborted) {
      const abortError = this.abortErrorFromSignal(signal, "P2P connect aborted");
      if (abortError.code !== "aborted" || signal.reason === undefined) return abortError;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new TransportError(message || "P2P connection failed", "p2p-failed", {
      cause: error,
      kind: this.kind,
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

/** Factory used by `TransportManager` factories for the `p2p` kind. */
export function createP2PTransport(options: P2PTransportOptions): P2PTransport {
  return new P2PTransport(options);
}
