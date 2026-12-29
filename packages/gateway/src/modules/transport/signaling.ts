/**
 * In-memory P2P signaling session state machine.
 *
 * The service is transport-agnostic: HTTP routes, long-poll and the Host control
 * tunnel are wired by callers through method calls and the `onHostEvent` callback.
 * All time-dependent behavior is deterministic: callers pass `now` (epoch ms),
 * and `sweep(now)` performs expiry / idle-timeout cleanup without timers.
 *
 * States: created -> connecting -> connected | failed | fallback | closed
 */
import { randomUUID } from "node:crypto";
import { TICKET_ROLES } from "./tickets.ts";
import type { TicketRole, TransportTicketService } from "./tickets.ts";

export const DEFAULT_SESSION_TTL_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_ACTIVE_SESSIONS_PER_USER_HOST = 2;
export const DEFAULT_MAX_SIGNALS_PER_SESSION = 128;
export const DEFAULT_MAX_SIGNAL_BYTES_PER_SESSION = 256 * 1024;
export const DEFAULT_MAX_SDP_BYTES = 64 * 1024;
export const DEFAULT_MAX_CANDIDATE_BYTES = 8 * 1024;

export type P2PSessionState =
  | "created"
  | "connecting"
  | "connected"
  | "failed"
  | "fallback"
  | "closed";

export type P2PParticipant = "client" | "host";
export type P2PSignalType = "offer" | "answer" | "candidate" | "bye" | "error";

const SIGNAL_TYPES: readonly P2PSignalType[] = [
  "offer",
  "answer",
  "candidate",
  "bye",
  "error",
];

const TERMINAL_STATES: readonly P2PSessionState[] = ["failed", "fallback", "closed"];

export type P2PSignalingErrorCode =
  | "session_not_found"
  | "too_many_sessions"
  | "invalid_input"
  | "invalid_state"
  | "forbidden_participant"
  | "invalid_signal_type"
  | "invalid_payload"
  | "payload_too_large"
  | "signal_quota_exceeded"
  | "invalid_sequence";

export class P2PSignalingError extends Error {
  readonly code: P2PSignalingErrorCode;

  constructor(code: P2PSignalingErrorCode, message: string) {
    super(message);
    this.name = "P2PSignalingError";
    this.code = code;
  }
}

export interface CreateP2PSessionInput {
  userId: string;
  hostId: string;
  deviceId: string;
  role: string;
  desktopControl: boolean;
  globalAdmin?: boolean;
  scopes?: readonly string[];
  ttlMs?: number;
  ticketTtlSeconds?: number;
}

export interface CreateP2PSessionResult {
  sessionId: string;
  ticket: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  state: "created";
}

export interface P2PSessionView {
  sessionId: string;
  userId: string;
  hostId: string;
  deviceId: string;
  role: TicketRole;
  globalAdmin: boolean;
  desktopControl: boolean;
  scopes: string[];
  state: P2PSessionState;
  createdAt: number;
  expiresAt: number;
  lastSignalAt: number;
  connectedAt?: number;
  endedAt?: number;
  reason?: string;
  signalCount: number;
  signalBytes: number;
}

export interface P2PSignalInput {
  from: P2PParticipant;
  type: P2PSignalType;
  payload?: unknown;
  /** Optional sender-provided sequence; must strictly increase per sender. Duplicates are idempotent. */
  seq?: number;
}

export interface P2PSignalRecord {
  /** Server-assigned monotonically increasing sequence within the session. */
  seq: number;
  from: P2PParticipant;
  to: P2PParticipant;
  type: P2PSignalType;
  payload: unknown;
  /** Serialized payload size in UTF-8 bytes. */
  bytes: number;
  createdAt: number;
  senderSeq?: number;
}

export interface P2PSweepResult {
  /** Active sessions that expired and were failed + removed. */
  expiredSessionIds: string[];
  /** Connecting sessions that hit the signaling idle timeout and fell back. */
  idleFallbackSessionIds: string[];
  /** Terminal sessions that were removed after their TTL. */
  removedSessionIds: string[];
}

export interface P2PSignalingSnapshot {
  created: number;
  connected: number;
  failed: number;
  fallback: number;
  closed: number;
  revoked: number;
  expired: number;
  active: number;
  signalsAccepted: number;
  signalBytes: number;
}

export type HostP2PEvent =
  | {
      type: "p2p.session.created";
      sessionId: string;
      hostId: string;
      userId: string;
      deviceId: string;
      role: TicketRole;
      desktopControl: boolean;
      scopes: string[];
      expiresAt: number;
    }
  | {
      type: "p2p.signal";
      sessionId: string;
      hostId: string;
      userId: string;
      seq: number;
      from: P2PParticipant;
      to: P2PParticipant;
      signalType: P2PSignalType;
      payload: unknown;
      createdAt: number;
    }
  | {
      type: "p2p.session.state";
      sessionId: string;
      hostId: string;
      userId: string;
      previousState: P2PSessionState;
      state: P2PSessionState;
      reason?: string;
      at: number;
    };

export interface P2PSignalingOptions {
  tickets: TransportTicketService;
  onHostEvent?: (event: HostP2PEvent) => void;
  maxActiveSessionsPerUserHost?: number;
  sessionTtlMs?: number;
  ticketTtlSeconds?: number;
  idleTimeoutMs?: number;
  maxSignalsPerSession?: number;
  maxSignalBytesPerSession?: number;
  maxSdpBytes?: number;
  maxCandidateBytes?: number;
  clock?: () => number;
}

interface InternalSession {
  sessionId: string;
  userId: string;
  hostId: string;
  deviceId: string;
  role: TicketRole;
  globalAdmin: boolean;
  desktopControl: boolean;
  scopes: string[];
  state: P2PSessionState;
  createdAt: number;
  expiresAt: number;
  lastSignalAt: number;
  connectedAt?: number;
  endedAt?: number;
  reason?: string;
  signalCount: number;
  signalBytes: number;
  nextSeq: number;
  lastSenderSeq: Record<P2PParticipant, number>;
  signals: P2PSignalRecord[];
}

interface Totals {
  created: number;
  connected: number;
  failed: number;
  fallback: number;
  closed: number;
  revoked: number;
  expired: number;
  signalsAccepted: number;
  signalBytes: number;
}

function isTerminalState(state: P2PSessionState): boolean {
  return TERMINAL_STATES.includes(state);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveIntegerOption(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new P2PSignalingError("invalid_input", `${name} must be a positive integer`);
  }
  return value;
}

function requireNow(now: number): number {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
    throw new P2PSignalingError("invalid_input", "now must be a non-negative finite epoch ms value");
  }
  return now;
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function requireString(value: unknown, name: string, maxLength = 128): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    hasControlChar(value)
  ) {
    throw new P2PSignalingError(
      "invalid_input",
      `${name} must be a non-empty string of at most ${maxLength} chars`,
    );
  }
  return value;
}

function requireRole(value: unknown): TicketRole {
  if (typeof value !== "string" || !(TICKET_ROLES as readonly string[]).includes(value)) {
    throw new P2PSignalingError("invalid_input", `role must be one of ${TICKET_ROLES.join(", ")}`);
  }
  return value as TicketRole;
}

function requireScopes(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    !value.every((scope) => typeof scope === "string" && scope.length > 0 && scope.length <= 128)
  ) {
    throw new P2PSignalingError("invalid_input", "scopes must be an array of short non-empty strings");
  }
  return [...new Set(value as string[])];
}

function requireParticipant(value: unknown): P2PParticipant {
  if (value !== "client" && value !== "host") {
    throw new P2PSignalingError("forbidden_participant", "Participant must be 'client' or 'host'");
  }
  return value;
}

function jsonByteLength(value: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new P2PSignalingError("invalid_payload", "Signal payload must be JSON-serializable");
  }
  if (json === undefined) {
    throw new P2PSignalingError("invalid_payload", "Signal payload must be JSON-serializable");
  }
  return Buffer.byteLength(json, "utf8");
}

export class P2PSignalingService {
  private readonly tickets: TransportTicketService;
  private readonly onHostEvent?: (event: HostP2PEvent) => void;
  private readonly maxActiveSessionsPerUserHost: number;
  private readonly sessionTtlMs: number;
  private readonly ticketTtlSeconds: number;
  private readonly idleTimeoutMs: number;
  private readonly maxSignalsPerSession: number;
  private readonly maxSignalBytesPerSession: number;
  private readonly maxSdpBytes: number;
  private readonly maxCandidateBytes: number;
  private readonly clock: () => number;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly totals: Totals = {
    created: 0,
    connected: 0,
    failed: 0,
    fallback: 0,
    closed: 0,
    revoked: 0,
    expired: 0,
    signalsAccepted: 0,
    signalBytes: 0,
  };

  constructor(options: P2PSignalingOptions) {
    if (!options || !options.tickets) {
      throw new P2PSignalingError("invalid_input", "tickets service is required");
    }
    this.tickets = options.tickets;
    this.onHostEvent = options.onHostEvent;
    this.maxActiveSessionsPerUserHost = positiveIntegerOption(
      options.maxActiveSessionsPerUserHost,
      DEFAULT_MAX_ACTIVE_SESSIONS_PER_USER_HOST,
      "maxActiveSessionsPerUserHost",
    );
    this.sessionTtlMs = positiveIntegerOption(
      options.sessionTtlMs,
      DEFAULT_SESSION_TTL_MS,
      "sessionTtlMs",
    );
    this.ticketTtlSeconds = positiveIntegerOption(
      options.ticketTtlSeconds,
      600,
      "ticketTtlSeconds",
    );
    const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (idle !== Number.POSITIVE_INFINITY && (!Number.isInteger(idle) || idle <= 0)) {
      throw new P2PSignalingError(
        "invalid_input",
        "idleTimeoutMs must be a positive integer or Infinity",
      );
    }
    this.idleTimeoutMs = idle;
    this.maxSignalsPerSession = positiveIntegerOption(
      options.maxSignalsPerSession,
      DEFAULT_MAX_SIGNALS_PER_SESSION,
      "maxSignalsPerSession",
    );
    this.maxSignalBytesPerSession = positiveIntegerOption(
      options.maxSignalBytesPerSession,
      DEFAULT_MAX_SIGNAL_BYTES_PER_SESSION,
      "maxSignalBytesPerSession",
    );
    this.maxSdpBytes = positiveIntegerOption(options.maxSdpBytes, DEFAULT_MAX_SDP_BYTES, "maxSdpBytes");
    this.maxCandidateBytes = positiveIntegerOption(
      options.maxCandidateBytes,
      DEFAULT_MAX_CANDIDATE_BYTES,
      "maxCandidateBytes",
    );
    const clock = options.clock ?? Date.now;
    if (typeof clock !== "function") {
      throw new P2PSignalingError("invalid_input", "clock must be a function");
    }
    this.clock = clock;
  }

  createSession(input: CreateP2PSessionInput, now: number = this.clock()): CreateP2PSessionResult {
    requireNow(now);
    const userId = requireString(input.userId, "userId");
    const hostId = requireString(input.hostId, "hostId");
    const deviceId = requireString(input.deviceId, "deviceId", 64);
    const role = requireRole(input.role);
    if (typeof input.desktopControl !== "boolean") {
      throw new P2PSignalingError("invalid_input", "desktopControl must be a boolean");
    }
    if (input.globalAdmin !== undefined && typeof input.globalAdmin !== "boolean") {
      throw new P2PSignalingError("invalid_input", "globalAdmin must be a boolean");
    }
    const scopes = requireScopes(input.scopes);
    const ttlMs = positiveIntegerOption(input.ttlMs, this.sessionTtlMs, "ttlMs");
    const ticketTtlSeconds = positiveIntegerOption(
      input.ticketTtlSeconds,
      this.ticketTtlSeconds,
      "ticketTtlSeconds",
    );

    // Reclaim expired sessions before enforcing the active-session cap.
    this.sweep(now);

    let activeForPair = 0;
    for (const session of this.sessions.values()) {
      if (
        session.userId === userId &&
        session.hostId === hostId &&
        !isTerminalState(session.state)
      ) {
        activeForPair += 1;
      }
    }
    if (activeForPair >= this.maxActiveSessionsPerUserHost) {
      throw new P2PSignalingError(
        "too_many_sessions",
        `At most ${this.maxActiveSessionsPerUserHost} active P2P sessions per user/host`,
      );
    }

    let sessionId = `p2p_${randomUUID().replaceAll("-", "")}`;
    while (this.sessions.has(sessionId)) {
      sessionId = `p2p_${randomUUID().replaceAll("-", "")}`;
    }
    const expiresAt = now + ttlMs;
    const globalAdmin = input.globalAdmin ?? false;
    const ticket = this.tickets.sign({
      userId,
      hostId,
      sessionId,
      deviceId,
      role,
      globalAdmin,
      desktopControl: input.desktopControl,
      scopes,
      ttlSeconds: ticketTtlSeconds,
      now,
    });

    const session: InternalSession = {
      sessionId,
      userId,
      hostId,
      deviceId,
      role,
      globalAdmin,
      desktopControl: input.desktopControl,
      scopes,
      state: "created",
      createdAt: now,
      expiresAt,
      lastSignalAt: now,
      signalCount: 0,
      signalBytes: 0,
      nextSeq: 1,
      lastSenderSeq: { client: 0, host: 0 },
      signals: [],
    };
    this.sessions.set(sessionId, session);
    this.totals.created += 1;
    this.emit({
      type: "p2p.session.created",
      sessionId,
      hostId,
      userId,
      deviceId,
      role,
      desktopControl: session.desktopControl,
      scopes: [...scopes],
      expiresAt,
    });
    return { sessionId, ticket, expiresAt, state: "created" };
  }

  getSession(sessionId: string): P2PSessionView | null {
    const session = this.sessions.get(sessionId);
    return session ? this.view(session) : null;
  }

  listSessions(options: { userId?: string; hostId?: string; activeOnly?: boolean } = {}): P2PSessionView[] {
    const out: P2PSessionView[] = [];
    for (const session of this.sessions.values()) {
      if (options.userId !== undefined && session.userId !== options.userId) continue;
      if (options.hostId !== undefined && session.hostId !== options.hostId) continue;
      if (options.activeOnly && isTerminalState(session.state)) continue;
      out.push(this.view(session));
    }
    return out;
  }

  /**
   * Generic signal ingress: validates participant/type/state/size/sequence, enqueues
   * the signal for the opposite participant, and applies state transitions.
   */
  accept(sessionId: string, input: P2PSignalInput, now: number = this.clock()): P2PSignalRecord {
    requireNow(now);
    const session = this.requireSession(sessionId);
    const from = requireParticipant(input.from);
    const type = input.type;
    if (typeof type !== "string" || !SIGNAL_TYPES.includes(type)) {
      throw new P2PSignalingError("invalid_signal_type", `Unsupported signal type: ${String(type)}`);
    }
    if (isTerminalState(session.state)) {
      throw new P2PSignalingError(
        "invalid_state",
        `Session is ${session.state} and no longer accepts signals`,
      );
    }

    // Validate sender/state rules before touching payload/quota.
    if (type === "offer") {
      if (from !== "client") {
        throw new P2PSignalingError("forbidden_participant", "Only the client may send an offer");
      }
      if (session.state !== "created" && session.state !== "connecting") {
        throw new P2PSignalingError("invalid_state", `Cannot send offer in state ${session.state}`);
      }
    } else if (type === "answer") {
      if (from !== "host") {
        throw new P2PSignalingError("forbidden_participant", "Only the host may send an answer");
      }
      if (session.state !== "connecting") {
        throw new P2PSignalingError("invalid_state", `Cannot send answer in state ${session.state}`);
      }
    } else if (type === "candidate") {
      if (session.state === "connected") {
        // Trickle candidates may still arrive after the peer connection reports connected.
      }
    }

    // Optional sender sequence validation (idempotent duplicate handling).
    let senderSeq: number | undefined;
    if (input.seq !== undefined) {
      if (!Number.isInteger(input.seq) || input.seq <= 0) {
        throw new P2PSignalingError("invalid_sequence", "seq must be a positive integer");
      }
      senderSeq = input.seq;
      const last = session.lastSenderSeq[from];
      if (senderSeq <= last) {
        const existing = session.signals.find(
          (signal) => signal.from === from && signal.senderSeq === senderSeq,
        );
        if (existing) return existing;
        throw new P2PSignalingError(
          "invalid_sequence",
          `seq ${senderSeq} is not greater than last seq ${last} for ${from}`,
        );
      }
    }

    const { payload, bytes } = this.validatePayload(type, input.payload);

    const exceedsCount = session.signalCount + 1 > this.maxSignalsPerSession;
    const exceedsBytes = session.signalBytes + bytes > this.maxSignalBytesPerSession;
    if (exceedsCount || exceedsBytes) {
      this.transitionState(session, "failed", "signal_quota_exceeded", now);
      throw new P2PSignalingError(
        "signal_quota_exceeded",
        exceedsCount
          ? `Session signal count exceeds ${this.maxSignalsPerSession}`
          : `Session signal bytes exceed ${this.maxSignalBytesPerSession}`,
      );
    }

    const to: P2PParticipant = from === "client" ? "host" : "client";
    const record: P2PSignalRecord = {
      seq: session.nextSeq,
      from,
      to,
      type,
      payload,
      bytes,
      createdAt: now,
      ...(senderSeq !== undefined ? { senderSeq } : {}),
    };
    session.nextSeq += 1;
    if (senderSeq !== undefined) session.lastSenderSeq[from] = senderSeq;
    session.signals.push(record);
    session.signalCount += 1;
    session.signalBytes += bytes;
    session.lastSignalAt = now;
    this.totals.signalsAccepted += 1;
    this.totals.signalBytes += bytes;

    this.emit({
      type: "p2p.signal",
      sessionId: session.sessionId,
      hostId: session.hostId,
      userId: session.userId,
      seq: record.seq,
      from,
      to,
      signalType: type,
      payload,
      createdAt: now,
    });

    if (type === "offer" && session.state === "created") {
      this.transitionState(session, "connecting", undefined, now);
    } else if (type === "bye") {
      this.transitionState(session, "fallback", this.reasonFromPayload(payload, "bye"), now);
    } else if (type === "error") {
      this.transitionState(session, "failed", this.reasonFromPayload(payload, "error"), now);
    }

    return record;
  }

  offer(
    sessionId: string,
    from: P2PParticipant,
    payload: unknown,
    now: number = this.clock(),
  ): P2PSignalRecord {
    return this.accept(sessionId, { from, type: "offer", payload }, now);
  }

  answer(
    sessionId: string,
    from: P2PParticipant,
    payload: unknown,
    now: number = this.clock(),
  ): P2PSignalRecord {
    return this.accept(sessionId, { from, type: "answer", payload }, now);
  }

  ice(
    sessionId: string,
    from: P2PParticipant,
    payload: unknown,
    now: number = this.clock(),
  ): P2PSignalRecord {
    return this.accept(sessionId, { from, type: "candidate", payload }, now);
  }

  /**
   * Return queued signals addressed to `participant` with seq > afterSeq.
   * Each participant can only read its own inbound queue.
   */
  poll(
    sessionId: string,
    participant: P2PParticipant,
    afterSeq = 0,
    _now: number = this.clock(),
  ): P2PSignalRecord[] {
    const reader = requireParticipant(participant);
    const session = this.requireSession(sessionId);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new P2PSignalingError("invalid_input", "afterSeq must be a non-negative integer");
    }
    return session.signals
      .filter((signal) => signal.to === reader && signal.seq > afterSeq)
      .map((signal) => ({ ...signal }));
  }

  markConnected(sessionId: string, now: number = this.clock()): P2PSessionView {
    requireNow(now);
    const session = this.requireSession(sessionId);
    if (session.state !== "connecting") {
      throw new P2PSignalingError(
        "invalid_state",
        `Cannot mark connected from state ${session.state}`,
      );
    }
    this.transitionState(session, "connected", undefined, now);
    return this.view(session);
  }

  markFailed(sessionId: string, reason = "failed", now: number = this.clock()): P2PSessionView {
    requireNow(now);
    const session = this.requireSession(sessionId);
    if (isTerminalState(session.state)) {
      throw new P2PSignalingError("invalid_state", `Session is already ${session.state}`);
    }
    this.transitionState(session, "failed", reason || "failed", now);
    return this.view(session);
  }

  reportFallback(sessionId: string, reason = "fallback", now: number = this.clock()): P2PSessionView {
    requireNow(now);
    const session = this.requireSession(sessionId);
    if (isTerminalState(session.state)) {
      throw new P2PSignalingError("invalid_state", `Session is already ${session.state}`);
    }
    this.transitionState(session, "fallback", reason || "fallback", now);
    return this.view(session);
  }

  close(sessionId: string, reason = "closed", now: number = this.clock()): P2PSessionView {
    requireNow(now);
    const session = this.requireSession(sessionId);
    if (isTerminalState(session.state)) {
      throw new P2PSignalingError("invalid_state", `Session is already ${session.state}`);
    }
    this.transitionState(session, "closed", reason || "closed", now);
    return this.view(session);
  }

  revokeUser(userId: string, now: number = this.clock()): string[] {
    requireNow(now);
    if (typeof userId !== "string" || !userId) {
      throw new P2PSignalingError("invalid_input", "userId is required");
    }
    const revoked: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.userId !== userId || isTerminalState(session.state)) continue;
      this.transitionState(session, "closed", "revoked:user", now);
      this.totals.revoked += 1;
      revoked.push(session.sessionId);
    }
    return revoked;
  }

  revokeHost(hostId: string, now: number = this.clock()): string[] {
    requireNow(now);
    if (typeof hostId !== "string" || !hostId) {
      throw new P2PSignalingError("invalid_input", "hostId is required");
    }
    const revoked: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.hostId !== hostId || isTerminalState(session.state)) continue;
      this.transitionState(session, "closed", "revoked:host", now);
      this.totals.revoked += 1;
      revoked.push(session.sessionId);
    }
    return revoked;
  }

  /** Deterministic cleanup: expire active sessions past TTL, idle-timeout connecting sessions, drop expired terminal records. */
  sweep(now: number = this.clock()): P2PSweepResult {
    requireNow(now);
    const result: P2PSweepResult = {
      expiredSessionIds: [],
      idleFallbackSessionIds: [],
      removedSessionIds: [],
    };
    for (const session of this.sessions.values()) {
      if (!isTerminalState(session.state)) {
        if (now >= session.expiresAt) {
          this.transitionState(session, "failed", "timeout", now);
          this.totals.expired += 1;
          this.sessions.delete(session.sessionId);
          result.expiredSessionIds.push(session.sessionId);
          result.removedSessionIds.push(session.sessionId);
          continue;
        }
        if (
          session.state === "connecting" &&
          Number.isFinite(this.idleTimeoutMs) &&
          now - session.lastSignalAt >= this.idleTimeoutMs
        ) {
          this.transitionState(session, "fallback", "timeout", now);
          result.idleFallbackSessionIds.push(session.sessionId);
          continue;
        }
      }
      if (now >= session.expiresAt) {
        this.sessions.delete(session.sessionId);
        result.removedSessionIds.push(session.sessionId);
      }
    }
    return result;
  }

  snapshot(): P2PSignalingSnapshot {
    let active = 0;
    for (const session of this.sessions.values()) {
      if (!isTerminalState(session.state)) active += 1;
    }
    return {
      created: this.totals.created,
      connected: this.totals.connected,
      failed: this.totals.failed,
      fallback: this.totals.fallback,
      closed: this.totals.closed,
      revoked: this.totals.revoked,
      expired: this.totals.expired,
      active,
      signalsAccepted: this.totals.signalsAccepted,
      signalBytes: this.totals.signalBytes,
    };
  }

  private requireSession(sessionId: string): InternalSession {
    if (typeof sessionId !== "string" || !sessionId) {
      throw new P2PSignalingError("invalid_input", "sessionId is required");
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new P2PSignalingError("session_not_found", `Unknown P2P session: ${sessionId}`);
    }
    return session;
  }

  private validatePayload(type: P2PSignalType, raw: unknown): { payload: unknown; bytes: number } {
    if (type === "offer" || type === "answer") {
      let payload: Record<string, unknown>;
      if (typeof raw === "string") {
        if (raw.length === 0) {
          throw new P2PSignalingError("invalid_payload", "SDP payload must not be empty");
        }
        payload = { sdp: raw };
      } else if (isRecord(raw) && typeof raw.sdp === "string" && raw.sdp.length > 0) {
        payload = { ...raw };
      } else {
        throw new P2PSignalingError(
          "invalid_payload",
          "offer/answer payload must be an SDP string or { sdp: string }",
        );
      }
      const sdp = payload.sdp as string;
      const sdpBytes = Buffer.byteLength(sdp, "utf8");
      const serializedBytes = jsonByteLength(payload);
      if (
        sdpBytes > this.maxSdpBytes ||
        serializedBytes > this.maxSdpBytes + 4096
      ) {
        throw new P2PSignalingError(
          "payload_too_large",
          `SDP payload exceeds ${this.maxSdpBytes} bytes`,
        );
      }
      return { payload, bytes: serializedBytes };
    }

    if (type === "candidate") {
      let payload: unknown;
      if (typeof raw === "string") {
        if (raw.length === 0) {
          throw new P2PSignalingError("invalid_payload", "Candidate payload must not be empty");
        }
        payload = raw;
      } else if (
        isRecord(raw) &&
        (typeof raw.candidate === "string" || raw.candidate === null)
      ) {
        payload = { ...raw };
      } else {
        throw new P2PSignalingError(
          "invalid_payload",
          "candidate payload must be a candidate string or { candidate: string | null }",
        );
      }
      const bytes = jsonByteLength(payload);
      if (bytes > this.maxCandidateBytes) {
        throw new P2PSignalingError(
          "payload_too_large",
          `Candidate payload exceeds ${this.maxCandidateBytes} bytes`,
        );
      }
      return { payload, bytes };
    }

    // bye / error: small opaque reason payload.
    let payload: unknown;
    if (raw === undefined || raw === null) {
      payload = {};
    } else if (typeof raw === "string") {
      payload = { reason: raw };
    } else if (isRecord(raw)) {
      payload = { ...raw };
    } else {
      throw new P2PSignalingError("invalid_payload", `${type} payload must be an object or string`);
    }
    const bytes = jsonByteLength(payload);
    if (bytes > this.maxCandidateBytes) {
      throw new P2PSignalingError(
        "payload_too_large",
        `${type} payload exceeds ${this.maxCandidateBytes} bytes`,
      );
    }
    return { payload, bytes };
  }

  private reasonFromPayload(payload: unknown, fallback: string): string {
    if (isRecord(payload) && typeof payload.reason === "string" && payload.reason.length > 0) {
      return payload.reason.slice(0, 128);
    }
    return fallback;
  }

  private transitionState(
    session: InternalSession,
    next: P2PSessionState,
    reason: string | undefined,
    now: number,
  ): void {
    const previousState = session.state;
    if (previousState === next) {
      if (reason !== undefined) session.reason = reason;
      return;
    }
    if (isTerminalState(previousState)) {
      throw new P2PSignalingError("invalid_state", `Session is already ${previousState}`);
    }
    session.state = next;
    if (reason !== undefined) session.reason = reason;
    const terminal = isTerminalState(next);
    if (terminal) session.endedAt = now;
    if (next === "connected") session.connectedAt = now;
    if (next === "connected") this.totals.connected += 1;
    else if (next === "failed") this.totals.failed += 1;
    else if (next === "fallback") this.totals.fallback += 1;
    else if (next === "closed") this.totals.closed += 1;
    this.emit({
      type: "p2p.session.state",
      sessionId: session.sessionId,
      hostId: session.hostId,
      userId: session.userId,
      previousState,
      state: next,
      ...(reason !== undefined ? { reason } : {}),
      at: now,
    });
  }

  private view(session: InternalSession): P2PSessionView {
    return {
      sessionId: session.sessionId,
      userId: session.userId,
      hostId: session.hostId,
      deviceId: session.deviceId,
      role: session.role,
      globalAdmin: session.globalAdmin,
      desktopControl: session.desktopControl,
      scopes: [...session.scopes],
      state: session.state,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastSignalAt: session.lastSignalAt,
      ...(session.connectedAt !== undefined ? { connectedAt: session.connectedAt } : {}),
      ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
      ...(session.reason !== undefined ? { reason: session.reason } : {}),
      signalCount: session.signalCount,
      signalBytes: session.signalBytes,
    };
  }

  private emit(event: HostP2PEvent): void {
    const callback = this.onHostEvent;
    if (!callback) return;
    try {
      callback(event);
    } catch {
      // A faulty host notification must not break signaling state transitions.
    }
  }
}
