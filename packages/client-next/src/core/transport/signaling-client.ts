/**
 * Browser/PWA-safe HTTP signaling client for WebRTC P2P sessions.
 *
 * All endpoints live on the Gateway 2026 entry (same origin as the PWA), use
 * the user session cookie (`credentials: "include"`) and JSON bodies:
 *
 * - `GET  /api/transport/p2p/ice` (optional `?sessionId=`)
 * - `POST /api/transport/p2p/sessions`
 * - `POST /api/transport/p2p/sessions/:id/signal`
 * - `GET  /api/transport/p2p/sessions/:id/signal?after=<seq>`
 * - `DELETE /api/transport/p2p/sessions/:id` (optional; falls back to
 *   `POST /api/transport/p2p/sessions/:id/close` when unsupported)
 *
 * Wire format note: the Gateway signaling service (`signaling.ts`) uses
 * `{ from, type, payload, seq? }`, where the candidate signal type is
 * `"candidate"`. This client exposes the higher-level `{ kind, payload, seq? }`
 * API (`kind: "offer" | "answer" | "ice" | "bye" | "error"`) and translates
 * `"ice" <-> "candidate"` in both directions. Inbound `P2PSignalMessage.kind`
 * is normalized back to `"ice"`.
 *
 * The module has no Node imports and only relies on Web-standard `fetch`,
 * `AbortSignal`, `Response`, and `URL` APIs.
 */
import { TransportError } from "./types.ts";
import type { TransportErrorCode, TransportKind } from "./types.ts";

export type P2PFetchImpl = typeof fetch;

export type P2PParticipant = "client" | "host";
export type P2PSignalKind = "offer" | "answer" | "ice" | "bye" | "error";
export type P2PSignalWireType = "offer" | "answer" | "candidate" | "bye" | "error";

/** Subset of the Web `RTCIceServer` shape returned by the Gateway. */
export interface RTCIceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
  credentialType?: string;
}

export interface P2PIceConfig {
  iceServers: RTCIceServerLike[];
  iceTransportPolicy?: "all" | "relay";
  ttlSeconds?: number;
  /** Epoch milliseconds (normalized from ISO strings when needed). */
  expiresAt?: number;
}

export interface P2PSessionInfo {
  sessionId: string;
  ticket: string;
  /** Epoch milliseconds when available. */
  expiresAt?: number;
  ticketExpiresAt?: number;
  state?: string;
  iceServers?: RTCIceServerLike[];
  iceTransportPolicy?: "all" | "relay";
  connectTimeoutMs?: number;
  signalUrl?: string;
  iceUrl?: string;
  fallback?: Record<string, unknown>;
}

export interface CreateP2PSessionInput {
  hostId: string;
  deviceId?: string;
  scopes?: string[];
  preferredTransport?: string;
  client?: Record<string, unknown>;
  /** Convenience abort signal; `options.signal` takes precedence. */
  signal?: AbortSignal;
}

export interface P2PSignalMessage {
  seq?: number;
  kind: P2PSignalKind;
  payload: unknown;
  from?: P2PParticipant;
  to?: P2PParticipant;
  senderSeq?: number;
  createdAt?: number;
}

export interface ExchangeP2PSignalInput {
  /** `"candidate"` is accepted as an alias of `"ice"`. */
  kind: P2PSignalKind | "candidate";
  payload?: unknown;
  seq?: number;
  from?: P2PParticipant;
  /** Convenience abort signal; `options.signal` takes precedence. */
  signal?: AbortSignal;
}

export interface P2PRequestOptions {
  signal?: AbortSignal;
}

export interface P2PIceRequestOptions extends P2PRequestOptions {
  sessionId?: string;
}

export interface P2PPollOptions extends P2PRequestOptions {
  /** Optional long-poll wait hint (`wait=<ms>`); omitted by default. */
  waitMs?: number;
  participant?: P2PParticipant;
}

export interface P2PCloseSessionOptions extends P2PRequestOptions {
  reason?: string;
}

export interface P2PSignalingClientOptions {
  /** Fetch implementation override (tests / non-DOM runtimes). */
  fetchImpl?: P2PFetchImpl;
  /** Optional origin/base path prefix, e.g. `https://gateway.example:2026`. */
  baseUrl?: string;
  /** Defaults to `"include"` so same-origin cookies are always sent. */
  credentials?: RequestCredentials;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Transport kind attached to errors; defaults to `"p2p"`. */
  kind?: TransportKind;
}

interface RawRequestResult {
  status: number;
  ok: boolean;
  data: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function asTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asParticipant(value: unknown): P2PParticipant | undefined {
  return value === "client" || value === "host" ? value : undefined;
}

export function normalizeP2PSignalKind(value: unknown): P2PSignalKind | null {
  if (value === "candidate" || value === "ice") return "ice";
  if (value === "offer") return "offer";
  if (value === "answer") return "answer";
  if (value === "bye") return "bye";
  if (value === "error") return "error";
  return null;
}

function toWireSignalType(kind: P2PSignalKind): P2PSignalWireType {
  return kind === "ice" ? "candidate" : kind;
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError" || record.code === "ABORT_ERR";
}

function normalizeServerErrorCode(rawCode: string | undefined, status: number): TransportErrorCode {
  if (rawCode) {
    const normalized = rawCode
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_");
    switch (normalized) {
      case "P2P_DISABLED":
        return "p2p-disabled";
      case "P2P_UNSUPPORTED":
        return "p2p-unsupported";
      case "P2P_TIMEOUT":
        return "p2p-timeout";
      case "P2P_FAILED":
      case "TOO_MANY_SESSIONS":
      case "SIGNAL_QUOTA_EXCEEDED":
        return "p2p-failed";
      case "SESSION_NOT_FOUND":
        return "p2p-session-not-found";
      case "UNAUTHORIZED":
      case "UNAUTHENTICATED":
      case "AUTH_REQUIRED":
      case "NEED_COMPUTER_LOGIN":
      case "SESSION_EXPIRED":
        return "unauthorized";
      case "FORBIDDEN":
      case "PERMISSION_DENIED":
        return "forbidden";
      case "HOST_OFFLINE":
        return "host-offline";
      default:
        break;
    }
  }
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "p2p-session-not-found";
  if (status === 503) return "p2p-disabled";
  return "request-failed";
}

function extractErrorInfo(data: unknown): { code?: string; message?: string } {
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (trimmed.length === 0) return {};
    if (trimmed.startsWith("{")) {
      try {
        return extractErrorInfo(JSON.parse(trimmed) as unknown);
      } catch {
        // Fall through to plain-text message.
      }
    }
    return { message: trimmed };
  }
  if (!isRecord(data)) return {};
  let code: string | undefined;
  let message: string | undefined;
  const errorField = data.error;
  if (typeof errorField === "string") {
    code = asString(errorField);
  } else if (isRecord(errorField)) {
    code = asString(errorField.code);
    message = asString(errorField.message) ?? asString(errorField.reason);
  }
  if (code === undefined) code = asString(data.code);
  if (message === undefined) message = asString(data.message) ?? asString(data.reason);
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function parseIceServers(raw: unknown): RTCIceServerLike[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const servers: RTCIceServerLike[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawUrls = entry.urls ?? entry.url;
    let urls: string | string[] | undefined;
    if (typeof rawUrls === "string" && rawUrls.length > 0) {
      urls = rawUrls;
    } else if (Array.isArray(rawUrls)) {
      const filtered = rawUrls.filter(
        (url): url is string => typeof url === "string" && url.length > 0,
      );
      if (filtered.length > 0) urls = filtered;
    }
    if (urls === undefined) continue;
    const server: RTCIceServerLike = { urls };
    const username = asString(entry.username);
    const credential = asString(entry.credential);
    const credentialType = asString(entry.credentialType);
    if (username !== undefined) server.username = username;
    if (credential !== undefined) server.credential = credential;
    if (credentialType !== undefined) server.credentialType = credentialType;
    servers.push(server);
  }
  return servers;
}

function parseIceConfig(data: unknown): P2PIceConfig {
  const root = isRecord(data) ? data : {};
  const nested = isRecord(root.ice) ? root.ice : root;
  const iceServers = parseIceServers(nested.iceServers ?? nested.ice_servers) ?? [];
  const policyRaw = nested.iceTransportPolicy ?? nested.ice_transport_policy;
  const config: P2PIceConfig = { iceServers };
  if (policyRaw === "relay" || policyRaw === "all") config.iceTransportPolicy = policyRaw;
  const ttlSeconds = asFiniteNumber(nested.ttlSeconds ?? nested.ttl_seconds);
  if (ttlSeconds !== undefined) config.ttlSeconds = ttlSeconds;
  const expiresAt = asTimestamp(nested.expiresAt ?? nested.expires_at);
  if (expiresAt !== undefined) config.expiresAt = expiresAt;
  return config;
}

function parseSignalRecord(raw: unknown): P2PSignalMessage | null {
  let record = raw;
  if (isRecord(record)) {
    if (isRecord(record.signal)) record = record.signal;
    else if (isRecord(record.event)) record = record.event;
  }
  if (!isRecord(record)) return null;
  const kind = normalizeP2PSignalKind(record.kind ?? record.signalType ?? record.type);
  if (!kind) return null;
  const message: P2PSignalMessage = {
    kind,
    payload: record.payload !== undefined ? record.payload : record.data,
  };
  const seq = asFiniteNumber(record.seq ?? record.serverSeq);
  if (seq !== undefined) message.seq = seq;
  const senderSeq = asFiniteNumber(record.senderSeq ?? record.sender_seq);
  if (senderSeq !== undefined) message.senderSeq = senderSeq;
  const createdAt = asFiniteNumber(record.createdAt ?? record.created_at);
  if (createdAt !== undefined) message.createdAt = createdAt;
  const from = asParticipant(record.from);
  if (from !== undefined) message.from = from;
  const to = asParticipant(record.to);
  if (to !== undefined) message.to = to;
  return message;
}

function parseSessionInfo(data: unknown): P2PSessionInfo {
  if (!isRecord(data)) {
    throw new TransportError("P2P session response was not a JSON object", "p2p-failed", {
      kind: "p2p",
    });
  }
  const sessionRoot = isRecord(data.session) ? data.session : data;
  const sessionId = asString(sessionRoot.id ?? sessionRoot.sessionId ?? data.sessionId ?? data.id);
  const ticket = asString(data.ticket ?? sessionRoot.ticket);
  if (!sessionId) {
    throw new TransportError("P2P session response is missing session id", "p2p-failed", {
      kind: "p2p",
    });
  }
  if (!ticket) {
    throw new TransportError("P2P session response is missing ticket", "p2p-failed", {
      kind: "p2p",
    });
  }
  const info: P2PSessionInfo = { sessionId, ticket };
  const expiresAt = asTimestamp(data.expiresAt ?? sessionRoot.expiresAt ?? data.expires_at);
  if (expiresAt !== undefined) info.expiresAt = expiresAt;
  const ticketExpiresAt = asTimestamp(data.ticketExpiresAt ?? sessionRoot.ticketExpiresAt);
  if (ticketExpiresAt !== undefined) info.ticketExpiresAt = ticketExpiresAt;
  const state = asString(sessionRoot.state ?? data.state);
  if (state !== undefined) info.state = state;
  const iceServers =
    parseIceServers(data.iceServers ?? sessionRoot.iceServers ?? data.ice_servers) ?? undefined;
  if (iceServers !== undefined) info.iceServers = iceServers;
  const policyRaw = data.iceTransportPolicy ?? sessionRoot.iceTransportPolicy;
  if (policyRaw === "all" || policyRaw === "relay") info.iceTransportPolicy = policyRaw;
  const connectTimeoutMs = asFiniteNumber(data.connectTimeoutMs ?? sessionRoot.connectTimeoutMs);
  if (connectTimeoutMs !== undefined) info.connectTimeoutMs = connectTimeoutMs;
  const signalUrl = asString(sessionRoot.signalUrl ?? data.signalUrl);
  if (signalUrl !== undefined) info.signalUrl = signalUrl;
  const iceUrl = asString(sessionRoot.iceUrl ?? data.iceUrl);
  if (iceUrl !== undefined) info.iceUrl = iceUrl;
  if (isRecord(data.fallback)) info.fallback = { ...data.fallback };
  return info;
}

/**
 * HTTP signaling client for a single browser/PWA client.
 *
 * ```ts
 * const signaling = new P2PSignalingClient();
 * const session = await signaling.createSession({ hostId: "alice-pc" });
 * const ice = await signaling.getIceServers({ sessionId: session.sessionId });
 * ```
 */
export class P2PSignalingClient {
  private readonly options: P2PSignalingClientOptions;
  private readonly kind: TransportKind;

  constructor(options: P2PSignalingClientOptions = {}) {
    this.options = options;
    this.kind = options.kind ?? "p2p";
  }

  async getIceServers(options: P2PIceRequestOptions = {}): Promise<P2PIceConfig> {
    const query =
      options.sessionId !== undefined && options.sessionId.length > 0
        ? `?sessionId=${encodeURIComponent(options.sessionId)}`
        : "";
    const result = await this.send("GET", `/api/transport/p2p/ice${query}`, undefined, options.signal);
    return parseIceConfig(result.data);
  }

  async createSession(
    input: CreateP2PSessionInput,
    options: P2PRequestOptions = {},
  ): Promise<P2PSessionInfo> {
    const body: Record<string, unknown> = { hostId: input.hostId };
    if (input.deviceId !== undefined) body.deviceId = input.deviceId;
    if (input.scopes !== undefined) body.scopes = input.scopes;
    if (input.preferredTransport !== undefined) body.preferredTransport = input.preferredTransport;
    if (input.client !== undefined) body.client = input.client;
    const signal = options.signal ?? input.signal;
    const result = await this.send("POST", "/api/transport/p2p/sessions", body, signal);
    try {
      return parseSessionInfo(result.data);
    } catch (error) {
      if (error instanceof TransportError) {
        throw new TransportError(error.message, error.code, { cause: error, kind: this.kind });
      }
      throw error;
    }
  }

  async exchangeSignal(
    sessionId: string,
    input: ExchangeP2PSignalInput,
    options: P2PRequestOptions = {},
  ): Promise<P2PSignalMessage | null> {
    const kind = normalizeP2PSignalKind(input.kind);
    if (!kind) {
      throw new TransportError(
        `Unsupported P2P signal kind: ${String(input.kind)}`,
        "request-failed",
        { kind: this.kind },
      );
    }
    const body: Record<string, unknown> = {
      from: input.from ?? "client",
      type: toWireSignalType(kind),
    };
    if (input.payload !== undefined) body.payload = input.payload;
    if (input.seq !== undefined) body.seq = input.seq;
    const signal = options.signal ?? input.signal;
    const result = await this.send(
      "POST",
      `/api/transport/p2p/sessions/${encodeURIComponent(sessionId)}/signal`,
      body,
      signal,
    );
    if (result.data === undefined || result.data === null) return null;
    return parseSignalRecord(result.data);
  }

  async pollSignals(
    sessionId: string,
    afterSeq = 0,
    options: P2PPollOptions = {},
  ): Promise<P2PSignalMessage[]> {
    const params = [`after=${encodeURIComponent(String(afterSeq))}`];
    if (options.waitMs !== undefined) params.push(`wait=${encodeURIComponent(String(options.waitMs))}`);
    if (options.participant !== undefined) {
      params.push(`participant=${encodeURIComponent(options.participant)}`);
    }
    const result = await this.send(
      "GET",
      `/api/transport/p2p/sessions/${encodeURIComponent(sessionId)}/signal?${params.join("&")}`,
      undefined,
      options.signal,
    );
    const data = result.data;
    if (data === undefined || data === null) return [];
    let rawList: unknown[];
    if (Array.isArray(data)) {
      rawList = data;
    } else if (isRecord(data)) {
      const collection = data.events ?? data.signals ?? data.messages ?? data.queue;
      if (Array.isArray(collection)) rawList = collection;
      else if (isRecord(data.event)) rawList = [data.event];
      else if (isRecord(data.signal)) rawList = [data.signal];
      else if (data.seq !== undefined || data.type !== undefined || data.kind !== undefined) {
        rawList = [data];
      } else rawList = [];
    } else {
      rawList = [];
    }
    const messages: P2PSignalMessage[] = [];
    for (const raw of rawList) {
      const message = parseSignalRecord(raw);
      if (message) messages.push(message);
    }
    return messages;
  }

  /**
   * Best-effort session teardown. Sends `DELETE /sessions/:id`; if the Gateway
   * does not implement DELETE (404/405/501), tries `POST /sessions/:id/close`.
   * Unsupported routes are ignored instead of failing teardown.
   */
  async closeSession(
    sessionId: string,
    options: P2PCloseSessionOptions = {},
  ): Promise<void> {
    const path = `/api/transport/p2p/sessions/${encodeURIComponent(sessionId)}`;
    const result = await this.send("DELETE", path, undefined, options.signal, false);
    if (result.ok) return;
    if (result.status !== 404 && result.status !== 405 && result.status !== 501) {
      throw this.errorFromResponse(result.status, result.data);
    }
    const body = options.reason !== undefined ? { reason: options.reason } : {};
    const fallback = await this.send("POST", `${path}/close`, body, options.signal, false);
    if (fallback.ok) return;
    if (fallback.status !== 404 && fallback.status !== 405 && fallback.status !== 501) {
      throw this.errorFromResponse(fallback.status, fallback.data);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Internal                                                                   */
  /* ------------------------------------------------------------------------ */

  private buildUrl(path: string): string {
    const rawBase = this.options.baseUrl ?? "";
    if (rawBase.length === 0) return path;
    const base = rawBase.replace(/\/+$/, "");
    return `${base}${path.startsWith("/") ? path : `/${path}`}`;
  }

  private abortError(cause?: unknown): TransportError {
    return new TransportError("P2P signaling request aborted", "aborted", {
      ...(cause !== undefined ? { cause } : {}),
      kind: this.kind,
    });
  }

  private errorFromResponse(status: number, data: unknown): TransportError {
    const info = extractErrorInfo(data);
    const code = normalizeServerErrorCode(info.code, status);
    const message =
      info.message ??
      (typeof data === "string" && data.trim().length > 0
        ? data.trim()
        : `P2P signaling request failed with status ${status}`);
    return new TransportError(message, code, { kind: this.kind });
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    throwOnError = true,
  ): Promise<RawRequestResult> {
    if (signal?.aborted) throw this.abortError(signal.reason);
    const fetchImpl =
      this.options.fetchImpl ?? (globalThis as { fetch?: P2PFetchImpl }).fetch;
    if (typeof fetchImpl !== "function") {
      throw new TransportError("fetch is not available in this environment", "unsupported", {
        kind: this.kind,
      });
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(this.options.headers ?? {}),
    };
    const init: RequestInit = {
      method,
      headers,
      credentials: this.options.credentials ?? "include",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (signal !== undefined) init.signal = signal;

    let response: Response;
    try {
      response = await fetchImpl(this.buildUrl(path), init);
    } catch (error) {
      if (isAbortLike(error, signal)) throw this.abortError(signal?.reason ?? error);
      const message = error instanceof Error ? error.message : String(error);
      throw new TransportError(`P2P signaling request failed: ${message}`, "request-failed", {
        cause: error,
        kind: this.kind,
      });
    }

    const status = typeof response.status === "number" ? response.status : 0;
    const ok =
      typeof response.ok === "boolean" ? response.ok : status >= 200 && status < 300;
    let data: unknown;
    let parseError: unknown;
    let rawText: string | undefined;

    if (status !== 204 && status !== 205) {
      if (typeof response.text === "function") {
        try {
          rawText = await response.text();
        } catch (error) {
          if (isAbortLike(error, signal)) throw this.abortError(signal?.reason ?? error);
          if (ok) {
            throw new TransportError("Failed to read P2P signaling response", "request-failed", {
              cause: error,
              kind: this.kind,
            });
          }
        }
        if (rawText !== undefined && rawText.trim().length > 0) {
          try {
            data = JSON.parse(rawText) as unknown;
          } catch (error) {
            parseError = error;
            data = rawText;
          }
        }
      } else if (typeof response.json === "function") {
        try {
          data = await response.json();
        } catch (error) {
          if (isAbortLike(error, signal)) throw this.abortError(signal?.reason ?? error);
          parseError = error;
        }
      }
    }

    if (ok) {
      if (parseError !== undefined && rawText !== undefined && rawText.trim().length > 0) {
        throw new TransportError("Invalid JSON response from P2P signaling", "request-failed", {
          cause: parseError,
          kind: this.kind,
        });
      }
      return { status, ok: true, data };
    }

    const failure = this.errorFromResponse(status, data);
    if (throwOnError) throw failure;
    return { status, ok: false, data };
  }
}
