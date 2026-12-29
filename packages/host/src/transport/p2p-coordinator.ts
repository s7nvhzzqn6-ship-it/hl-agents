/**
 * Host-side P2P coordinator.
 *
 * Bridges Gateway P2P signaling events (`p2p.session`, `p2p.signal`,
 * `p2p.session.state`) arriving on the Host event stream to a pluggable
 * WebRTC peer factory ({@link HostPeerFactory}), and attaches the opened
 * DataChannel carrier to a {@link HostTransportSession} pointing at the local
 * Host HTTP port (exactly like the Relay v2 tunnel does with its WebSocket).
 *
 * Wire alignment (see `packages/gateway/src/server.ts` and
 * `packages/gateway/src/modules/transport/signaling.ts`):
 * - Host → Gateway signal: `POST /api/host/p2p/sessions/:id/signal`
 *   headers `x-host-id` / `x-host-secret`, body
 *   `{ from: "host", type: "answer" | "candidate", payload, seq }`.
 * - Host → Gateway report: `POST /api/host/p2p/report` body
 *   `{ sessionId, result, reason?, bytesIn?, bytesOut? }` where `result` is
 *   `connected | failed | fallback | closed`.
 *
 * Any factory failure (missing factory, createPeer throws, invalid offer...)
 * reports `fallback` so the client falls back to Relay; coordinator failures
 * are logged and never crash the Host.
 */
import type { GatewayHostEvent } from "@hl/contracts";
import type { TransportCarrier } from "./carrier.ts";
import { HostTransportSession } from "./host-transport.ts";
import type { HostTransportAllowlistInput, HostTransportMetrics } from "./host-transport.ts";
import type {
  HostPeerCreateOptions,
  HostPeerFactory,
  HostPeerHandle,
  HostPeerIceServer,
  HostPeerLogger,
} from "./p2p-peer.ts";

export type HostP2PSessionState =
  | "creating"
  | "connecting"
  | "connected"
  | "fallback"
  | "failed"
  | "closed";

export type HostP2PReportResult = "connected" | "failed" | "fallback" | "closed";

export type HostP2POutgoingSignalType = "answer" | "candidate" | "bye" | "error";

export interface HostP2PCoordinatorStateEvent {
  sessionId: string;
  state: HostP2PSessionState;
  reason?: string;
}

export interface HostP2PCoordinatorOptions {
  gatewayUrl: string;
  hostId: string;
  hostSecret: string;
  localPort: number;
  peerFactory?: HostPeerFactory;
  fetchImpl?: typeof fetch;
  logger?: HostPeerLogger;
  allowlists?: HostTransportAllowlistInput;
  onState?: (event: HostP2PCoordinatorStateEvent) => void;
  /** Default ICE servers passed to the peer factory when event lacks them. */
  iceServers?: readonly HostPeerIceServer[];
  requestTimeoutMs?: number;
}

interface CoordinatorSession {
  sessionId: string;
  state: HostP2PSessionState;
  peer: HostPeerHandle | null;
  ready: Promise<void>;
  closed: boolean;
  failing: boolean;
  transport: HostTransportSession | null;
  carrier: TransportCarrier | null;
  unsubscribers: Array<() => void>;
  offCarrierClose: (() => void) | null;
  /** Serializes inbound signal processing (offer before its candidates). */
  chain: Promise<void>;
  /** Serializes outbound signals (answer before candidates, monotonic seq). */
  signalChain: Promise<void>;
  outgoingSeq: number;
  answerQueued: boolean;
  answerSignal: Promise<void> | null;
  remoteDescriptionSet: boolean;
  pendingCandidates: unknown[];
  pendingLocalCandidates: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractSdp(payload: unknown): string | undefined {
  if (typeof payload === "string") {
    return payload.trim().length > 0 ? payload : undefined;
  }
  if (!isRecord(payload)) return undefined;
  if (typeof payload.sdp === "string" && payload.sdp.length > 0) return payload.sdp;
  const nested = payload.description ?? payload.sessionDescription;
  if (nested !== undefined && nested !== payload) return extractSdp(nested);
  return undefined;
}

function extractCandidatePayload(payload: unknown): unknown | undefined {
  if (typeof payload === "string") return payload.length > 0 ? payload : undefined;
  if (!isRecord(payload)) return undefined;
  if (typeof payload.candidate === "string") return payload;
  if (isRecord(payload.candidate) && typeof payload.candidate.candidate === "string") {
    return payload.candidate;
  }
  return undefined;
}

function serializeCandidate(candidate: unknown): unknown | undefined {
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
  if (typeof record.candidate !== "string" || record.candidate.length === 0) return undefined;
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

function normalizeIceServers(raw: unknown): HostPeerIceServer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const servers: HostPeerIceServer[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    let urls: string | string[] | undefined;
    if (typeof entry.urls === "string" && entry.urls.length > 0) {
      urls = entry.urls;
    } else if (Array.isArray(entry.urls)) {
      const filtered = entry.urls.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      if (filtered.length > 0) urls = filtered;
    }
    if (urls === undefined) continue;
    const server: HostPeerIceServer = { urls };
    if (typeof entry.username === "string") server.username = entry.username;
    if (typeof entry.credential === "string") server.credential = entry.credential;
    if (typeof entry.credentialType === "string") server.credentialType = entry.credentialType;
    servers.push(server);
  }
  return servers;
}

const TERMINAL_STATES = new Set(["failed", "fallback", "closed"]);

export class HostP2PCoordinator {
  private readonly gatewayUrl: string;
  private readonly hostId: string;
  private readonly hostSecret: string;
  private readonly localPort: number;
  private readonly peerFactory?: HostPeerFactory;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: HostPeerLogger;
  private readonly allowlists?: HostTransportAllowlistInput;
  private readonly onState?: (event: HostP2PCoordinatorStateEvent) => void;
  private readonly iceServers: readonly HostPeerIceServer[];
  private readonly requestTimeoutMs: number;

  private readonly sessions = new Map<string, CoordinatorSession>();
  private closed = false;

  constructor(options: HostP2PCoordinatorOptions) {
    this.gatewayUrl = options.gatewayUrl.trim().replace(/\/+$/, "");
    this.hostId = options.hostId;
    this.hostSecret = options.hostSecret;
    this.localPort = options.localPort;
    this.peerFactory = options.peerFactory;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
    this.allowlists = options.allowlists;
    this.onState = options.onState;
    this.iceServers = options.iceServers ? [...options.iceServers] : [];
    const timeout = options.requestTimeoutMs ?? 5000;
    this.requestTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : 5000;
  }

  /** Active (not yet closed) session ids, for diagnostics/tests. */
  activeSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  hasActiveSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Feed a Gateway Host event; non-P2P events are ignored. */
  async handleHostEvent(event: GatewayHostEvent | Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    if (!isRecord(event)) return;
    const record = event as Record<string, unknown>;
    const type = stringField(record, "type");
    if (type !== "p2p.session" && type !== "p2p.signal" && type !== "p2p.session.state") {
      return;
    }
    const eventHostId = stringField(record, "hostId");
    if (eventHostId !== undefined && eventHostId !== this.hostId) return;
    try {
      if (type === "p2p.session") {
        await this.handleSessionCreated(record);
        return;
      }
      if (type === "p2p.signal") {
        await this.handleSignalEvent(record);
        return;
      }
      this.handleSessionStateEvent(record);
    } catch (error) {
      this.logger?.({
        event: "host.p2p.event.error",
        type,
        sessionId: stringField(record, "sessionId") ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Close every active peer/transport session. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.cleanupSession(sessionId, "coordinator_closed", "closed");
    }
    this.sessions.clear();
  }

  /** Alias for {@link close}. */
  stop(): void {
    this.close();
  }

  // ---- inbound event handlers -------------------------------------------

  private async handleSessionCreated(record: Record<string, unknown>): Promise<void> {
    const sessionId = stringField(record, "sessionId");
    if (!sessionId) return;
    if (this.sessions.has(sessionId)) return;
    const session: CoordinatorSession = {
      sessionId,
      state: "creating",
      peer: null,
      ready: Promise.resolve(),
      closed: false,
      failing: false,
      transport: null,
      carrier: null,
      unsubscribers: [],
      offCarrierClose: null,
      chain: Promise.resolve(),
      signalChain: Promise.resolve(),
      outgoingSeq: 0,
      answerQueued: false,
      answerSignal: null,
      remoteDescriptionSet: false,
      pendingCandidates: [],
      pendingLocalCandidates: [],
    };
    this.sessions.set(sessionId, session);
    this.emitState(session, "creating");
    const eventIceServers = normalizeIceServers(record.iceServers);
    const resolvedIceServers =
      eventIceServers && eventIceServers.length > 0 ? eventIceServers : this.iceServers;
    const ready = this.initializeSession(session, resolvedIceServers);
    session.ready = ready;
    await ready;
  }

  private async initializeSession(
    session: CoordinatorSession,
    iceServers: readonly HostPeerIceServer[],
  ): Promise<void> {
    const factory = this.peerFactory;
    if (!factory) {
      this.logger?.({
        event: "host.p2p.fallback",
        sessionId: session.sessionId,
        reason: "peer_factory_unavailable",
      });
      await this.postReport(session.sessionId, "fallback", "peer_factory_unavailable");
      this.cleanupSession(session.sessionId, "peer_factory_unavailable", "fallback");
      return;
    }
    let peer: HostPeerHandle;
    try {
      const createOptions: HostPeerCreateOptions = {
        sessionId: session.sessionId,
        hostId: this.hostId,
        iceServers: [...iceServers],
        ...(this.logger ? { logger: this.logger } : {}),
      };
      peer = await factory.createPeer(createOptions);
    } catch (error) {
      const reason = "peer_factory_failed";
      this.logger?.({
        event: "host.p2p.fallback",
        sessionId: session.sessionId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.postReport(session.sessionId, "fallback", reason);
      this.cleanupSession(session.sessionId, reason, "fallback");
      return;
    }
    if (this.closed || session.closed) {
      try {
        peer.close();
      } catch {
        // ignore
      }
      return;
    }
    session.peer = peer;
    this.bindPeer(session, peer);
    this.emitState(session, "connecting");
  }

  private bindPeer(session: CoordinatorSession, peer: HostPeerHandle): void {
    session.unsubscribers.push(
      peer.onIceCandidate((candidate) => {
        if (this.closed || session.closed) return;
        const payload = serializeCandidate(candidate);
        if (payload === undefined) return;
        if (!session.answerQueued) {
          session.pendingLocalCandidates.push(payload);
          return;
        }
        void this.enqueueOutgoingSignal(session, "candidate", payload, false);
      }),
    );
    session.unsubscribers.push(
      peer.onDataChannel((carrier) => {
        if (this.closed || session.closed) {
          try {
            carrier.close(1000, "session closed");
          } catch {
            // ignore
          }
          return;
        }
        void this.attachDataChannel(session, carrier);
      }),
    );
    session.unsubscribers.push(
      peer.onStateChange((state) => {
        if (this.closed || session.closed) return;
        if (state === "failed" || state === "closed") {
          void this.failSession(session, "failed", state === "closed" ? "peer_closed" : "peer_failed");
        }
      }),
    );
  }

  private async handleSignalEvent(record: Record<string, unknown>): Promise<void> {
    const sessionId = stringField(record, "sessionId");
    if (!sessionId) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const from = record.from;
    if (typeof from === "string" && from !== "client") return;
    const to = record.to;
    if (typeof to === "string" && to !== "host") return;
    const signalType =
      stringField(record, "signalType") ??
      stringField(record, "kind") ??
      stringField(record, "signalKind") ??
      "";
    const payload = record.payload;
    const run = this.enqueueSessionTask(session, async () => {
      await session.ready;
      if (this.closed || session.closed) return;
      await this.processSignal(session, signalType, payload);
    });
    await run;
  }

  private enqueueSessionTask(session: CoordinatorSession, task: () => Promise<void>): Promise<void> {
    const run = session.chain.then(task, task);
    session.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((error: unknown) => {
      this.logger?.({
        event: "host.p2p.signal.error",
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async processSignal(
    session: CoordinatorSession,
    signalType: string,
    payload: unknown,
  ): Promise<void> {
    if (!session.peer || session.closed) return;
    if (signalType === "offer") {
      await this.processOffer(session, payload);
      return;
    }
    if (signalType === "candidate" || signalType === "ice") {
      await this.processCandidate(session, payload);
      return;
    }
    if (signalType === "bye" || signalType === "error") {
      this.cleanupSession(session.sessionId, signalType, "closed");
    }
    // Host does not consume answers/other signal types from the client.
  }

  private async processOffer(session: CoordinatorSession, payload: unknown): Promise<void> {
    const peer = session.peer;
    if (!peer) return;
    const sdp = extractSdp(payload);
    if (!sdp) {
      await this.failSession(session, "failed", "invalid_offer");
      return;
    }
    try {
      await peer.setRemoteDescription("offer", sdp);
      if (this.closed || session.closed) return;
      session.remoteDescriptionSet = true;
      const pending = session.pendingCandidates.splice(0);
      for (const candidate of pending) {
        if (this.closed || session.closed) return;
        try {
          await peer.addIceCandidate(candidate);
        } catch (error) {
          this.logger?.({
            event: "host.p2p.candidate.error",
            sessionId: session.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const answerSdp = await peer.createAnswer();
      if (this.closed || session.closed) return;
      if (typeof answerSdp !== "string" || answerSdp.length === 0) {
        await this.failSession(session, "failed", "empty_answer");
        return;
      }
      const answerPromise = this.enqueueOutgoingSignal(
        session,
        "answer",
        { type: "answer", sdp: answerSdp },
        true,
      );
      session.answerSignal = answerPromise;
      session.answerQueued = true;
      const bufferedCandidates = session.pendingLocalCandidates.splice(0);
      for (const candidate of bufferedCandidates) {
        void this.enqueueOutgoingSignal(session, "candidate", candidate, false);
      }
      await answerPromise;
    } catch (error) {
      if (this.closed || session.closed) return;
      this.logger?.({
        event: "host.p2p.offer.error",
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.failSession(session, "failed", "offer_failed");
    }
  }

  private async processCandidate(session: CoordinatorSession, payload: unknown): Promise<void> {
    const peer = session.peer;
    if (!peer) return;
    const candidate = extractCandidatePayload(payload);
    if (candidate === undefined) return;
    if (!session.remoteDescriptionSet) {
      session.pendingCandidates.push(candidate);
      return;
    }
    try {
      await peer.addIceCandidate(candidate);
    } catch (error) {
      this.logger?.({
        event: "host.p2p.candidate.error",
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private validateSignalForSession(
    sessionId: string,
    record: Record<string, unknown>,
  ): CoordinatorSession | undefined {
    const eventHostId = stringField(record, "hostId");
    if (eventHostId !== undefined && eventHostId !== this.hostId) return undefined;
    return this.sessions.get(sessionId);
  }

  private handleSessionStateEvent(record: Record<string, unknown>): void {
    const sessionId = stringField(record, "sessionId");
    if (!sessionId) return;
    const session = this.validateSignalForSession(sessionId, record);
    if (!session) return;
    const state = stringField(record, "state");
    if (!state || !TERMINAL_STATES.has(state)) return;
    const reason = stringField(record, "reason");
    const finalState: HostP2PSessionState =
      state === "failed" || state === "fallback" || state === "closed" ? state : "closed";
    this.cleanupSession(sessionId, reason ?? state, finalState);
  }

  // ---- outbound signaling / DataChannel attach ---------------------------

  private enqueueOutgoingSignal(
    session: CoordinatorSession,
    type: HostP2POutgoingSignalType,
    payload: unknown,
    fatal: boolean,
  ): Promise<void> {
    const seq = ++session.outgoingSeq;
    const run = session.signalChain.then(async () => {
      if (this.closed || session.closed) return;
      const ok = await this.postSignal(session.sessionId, { type, payload, seq });
      if (!ok && fatal && !this.closed && !session.closed) {
        await this.failSession(session, "failed", `${type}_signal_failed`);
      }
    });
    session.signalChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async attachDataChannel(session: CoordinatorSession, carrier: TransportCarrier): Promise<void> {
    if (this.closed || session.closed) {
      try {
        carrier.close(1000, "session closed");
      } catch {
        // ignore
      }
      return;
    }
    if (session.transport) {
      try {
        carrier.close(1000, "duplicate data channel");
      } catch {
        // ignore
      }
      return;
    }
    if (session.answerSignal) {
      try {
        await session.answerSignal;
      } catch {
        // ignore
      }
    }
    if (this.closed || session.closed) {
      try {
        carrier.close(1000, "session closed");
      } catch {
        // ignore
      }
      return;
    }
    if (session.transport) {
      try {
        carrier.close(1000, "duplicate data channel");
      } catch {
        // ignore
      }
      return;
    }
    if (carrier.closed) {
      await this.failSession(session, "failed", "carrier_closed");
      return;
    }
    let transport: HostTransportSession;
    try {
      transport = new HostTransportSession({
        localPort: this.localPort,
        hostId: this.hostId,
        ...(this.logger ? { logger: this.logger } : {}),
        ...(this.allowlists !== undefined ? { channelAllowlist: this.allowlists } : {}),
        onEvent: (event) => {
          this.logger?.({
            event: "host.p2p.transport.event",
            sessionId: session.sessionId,
            type: event.type,
            ...(event.channelId !== undefined ? { channelId: event.channelId } : {}),
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
          });
        },
      });
    } catch (error) {
      this.logger?.({
        event: "host.p2p.transport.init_failed",
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        carrier.close(1000, "transport init failed");
      } catch {
        // ignore
      }
      await this.failSession(session, "failed", "transport_init_failed");
      return;
    }
    session.transport = transport;
    session.carrier = carrier;
    try {
      transport.attachCarrier(carrier);
    } catch (error) {
      this.logger?.({
        event: "host.p2p.transport.attach_failed",
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.failSession(session, "failed", "carrier_attach_failed");
      return;
    }
    session.offCarrierClose = carrier.onClose((info) => {
      if (this.closed || session.closed || session.transport !== transport) return;
      const reason = info.reason || "carrier_closed";
      const metrics = transport.metricsSnapshot();
      this.cleanupSession(session.sessionId, reason, "closed");
      void this.postReport(session.sessionId, "closed", reason, metrics);
    });
    this.emitState(session, "connected");
    void this.postReport(session.sessionId, "connected", undefined, transport.metricsSnapshot());
  }

  private async failSession(
    session: CoordinatorSession,
    result: HostP2PReportResult,
    reason: string,
  ): Promise<void> {
    if (session.closed || session.failing || this.closed) return;
    session.failing = true;
    const metrics = session.transport?.metricsSnapshot();
    const finalState: HostP2PSessionState = result === "fallback" ? "fallback" : "failed";
    this.cleanupSession(session.sessionId, reason, finalState);
    await this.postReport(session.sessionId, result, reason, metrics);
  }

  private cleanupSession(
    sessionId: string,
    reason?: string,
    finalState: HostP2PSessionState = "closed",
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (session.closed) return;
    session.closed = true;
    session.pendingCandidates = [];
    session.pendingLocalCandidates = [];
    for (const off of session.unsubscribers.splice(0)) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    const offCarrierClose = session.offCarrierClose;
    session.offCarrierClose = null;
    if (offCarrierClose) {
      try {
        offCarrierClose();
      } catch {
        // ignore
      }
    }
    const transport = session.transport;
    session.transport = null;
    const carrier = session.carrier;
    session.carrier = null;
    if (transport) {
      try {
        transport.close();
      } catch {
        // ignore
      }
    }
    if (carrier && !transport) {
      try {
        carrier.close(1000, reason ?? "closed");
      } catch {
        // ignore
      }
    }
    const peer = session.peer;
    session.peer = null;
    if (peer) {
      try {
        peer.close();
      } catch {
        // ignore
      }
    }
    this.emitState(session, finalState, reason);
  }

  // ---- HTTP to Gateway ---------------------------------------------------

  private async postSignal(
    sessionId: string,
    input: { type: HostP2POutgoingSignalType; payload: unknown; seq: number },
  ): Promise<boolean> {
    const url =
      `${this.gatewayUrl}/api/host/p2p/sessions/${encodeURIComponent(sessionId)}/signal`;
    const body = JSON.stringify({
      from: "host",
      type: input.type,
      payload: input.payload,
      seq: input.seq,
    });
    return this.postJson(url, body, {
      kind: "signal",
      sessionId,
      signalType: input.type,
      seq: input.seq,
    });
  }

  private async postReport(
    sessionId: string,
    result: HostP2PReportResult,
    reason?: string,
    metrics?: HostTransportMetrics,
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { sessionId, result };
    if (reason) payload.reason = reason.slice(0, 128);
    if (metrics) {
      payload.bytesIn = metrics.bytesIn;
      payload.bytesOut = metrics.bytesOut;
    }
    return this.postJson(
      `${this.gatewayUrl}/api/host/p2p/report`,
      JSON.stringify(payload),
      { kind: "report", sessionId, result },
    );
  }

  private async postJson(
    url: string,
    body: string,
    meta: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-host-id": this.hostId,
          "x-host-secret": this.hostSecret,
        },
        body,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        this.logger?.({
          event: "host.p2p.http.error",
          ...meta,
          status: response.status,
          body: text.slice(0, 200),
        });
        return false;
      }
      return true;
    } catch (error) {
      this.logger?.({
        event: "host.p2p.http.failed",
        ...meta,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private emitState(
    session: CoordinatorSession,
    state: HostP2PSessionState,
    reason?: string,
  ): void {
    session.state = state;
    this.logger?.({
      event: "host.p2p.session.state",
      sessionId: session.sessionId,
      state,
      ...(reason ? { reason } : {}),
    });
    try {
      this.onState?.({
        sessionId: session.sessionId,
        state,
        ...(reason ? { reason } : {}),
      });
    } catch {
      // callback errors must not break coordination
    }
  }
}
