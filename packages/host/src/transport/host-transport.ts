/**
 * Host-side transport v2 session.
 *
 * Bridges multiplexed transport channels opened by a Gateway/Client peer to
 * the local Host HTTP server on 127.0.0.1:<localPort>:
 *
 *   - `http`  : request/response streaming (method/path/headers from OPEN metadata)
 *   - `sse`   : same as HTTP but optimized for incremental server-sent events
 *   - `ws`    : bidirectional WebSocket bridge (text/binary/close)
 *   - `agent` : framework channel for Host capabilities / heartbeat / events
 *
 * Channel payload protocol (application records carried inside mux DATA bytes):
 * every DATA stream is a sequence of records with a 5-byte header:
 *
 *   [kind: u8][payloadLength: u32 BE][payload bytes]
 *
 * Kinds:
 *   1 TEXT     UTF-8 text message (ws text / agent JSON)
 *   2 BINARY   opaque bytes (http/sse body chunks, ws binary, agent binary)
 *   3 END      half-close request body (http/sse)
 *   4 CLOSE    JSON `{ code, reason }` close notification (ws)
 *   5 RESPONSE JSON `{ status, headers }` HTTP/SSE response head
 *
 * The host never proxies to arbitrary hosts/ports: requests always go to
 * loopback `localPort` and paths are normalized and checked against an
 * allowlist (default `/api/` and `/gateway-api/`).
 */
import http from "node:http";
import WebSocket from "ws";
import type { HostCapabilities } from "@hl/contracts";
import {
  ChannelType,
  FRAME_HEADER_SIZE,
  FrameType,
  MAX_FRAME_PAYLOAD_BYTES,
  TRANSPORT_MAX_QUEUE_BYTES,
  TransportFrameError,
  TransportMux,
  TransportMuxError,
} from "@hl/transport";
import type { ChannelMetadata, ChannelSnapshot, TransportFrame } from "@hl/transport";
import { createWebSocketCarrier } from "./carrier.ts";
import type { TransportCarrier, TransportCarrierCloseInfo, WebSocketCarrierOptions } from "./carrier.ts";

// ---------------------------------------------------------------------------
// Channel record framing (application layer inside mux DATA)
// ---------------------------------------------------------------------------

export const CHANNEL_RECORD_KIND = {
  Text: 1,
  Binary: 2,
  End: 3,
  Close: 4,
  Response: 5,
} as const;

export type ChannelRecordKind = (typeof CHANNEL_RECORD_KIND)[keyof typeof CHANNEL_RECORD_KIND];

export const CHANNEL_RECORD_HEADER_BYTES = 5;
export const DEFAULT_MAX_RECORD_BYTES = 16 * 1024 * 1024;

export interface ChannelRecord {
  kind: ChannelRecordKind;
  payload: Uint8Array;
}

export class ChannelRecordError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ChannelRecordError";
    this.code = code;
  }
}

function isChannelRecordKind(value: number): value is ChannelRecordKind {
  return value >= 1 && value <= 5;
}

export function encodeChannelRecord(
  kind: ChannelRecordKind,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (!isChannelRecordKind(kind)) {
    throw new ChannelRecordError("INVALID_RECORD", `unknown channel record kind ${String(kind)}`);
  }
  if (!(payload instanceof Uint8Array)) {
    throw new ChannelRecordError("INVALID_RECORD", "record payload must be a Uint8Array");
  }
  const out = new Uint8Array(CHANNEL_RECORD_HEADER_BYTES + payload.byteLength);
  out[0] = kind;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(
    1,
    payload.byteLength,
    false,
  );
  if (payload.byteLength > 0) out.set(payload, CHANNEL_RECORD_HEADER_BYTES);
  return out;
}

export function encodeTextRecord(text: string): Uint8Array {
  return encodeChannelRecord(CHANNEL_RECORD_KIND.Text, Buffer.from(text, "utf8"));
}

export function encodeBinaryRecord(bytes: Uint8Array): Uint8Array {
  return encodeChannelRecord(CHANNEL_RECORD_KIND.Binary, bytes);
}

export function encodeEndRecord(): Uint8Array {
  return encodeChannelRecord(CHANNEL_RECORD_KIND.End);
}

export interface ChannelCloseRecord {
  code: number;
  reason: string;
}

export function encodeCloseRecord(code = 1000, reason = ""): Uint8Array {
  return encodeChannelRecord(
    CHANNEL_RECORD_KIND.Close,
    Buffer.from(JSON.stringify({ code, reason } satisfies ChannelCloseRecord), "utf8"),
  );
}

export function encodeResponseRecord(
  status: number,
  headers: Record<string, string | string[]>,
): Uint8Array {
  return encodeChannelRecord(
    CHANNEL_RECORD_KIND.Response,
    Buffer.from(JSON.stringify({ status, headers }), "utf8"),
  );
}

export function decodeCloseRecord(payload: Uint8Array): ChannelCloseRecord {
  try {
    const parsed = JSON.parse(Buffer.from(payload).toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const code =
        typeof record.code === "number" &&
        Number.isInteger(record.code) &&
        record.code >= 1000 &&
        record.code <= 4999
          ? record.code
          : 1000;
      const reason = typeof record.reason === "string" ? record.reason.slice(0, 123) : "";
      return { code, reason };
    }
  } catch {
    // fall through to defaults
  }
  return { code: 1000, reason: "" };
}

export function decodeResponseRecord(payload: Uint8Array): {
  status: number;
  headers: Record<string, string | string[]>;
} {
  try {
    const parsed = JSON.parse(Buffer.from(payload).toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const status =
        typeof record.status === "number" && Number.isInteger(record.status)
          ? record.status
          : 502;
      const headers: Record<string, string | string[]> = {};
      if (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)) {
        for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
          if (typeof value === "string") headers[key] = value;
          else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
            headers[key] = value as string[];
          }
        }
      }
      return { status, headers };
    }
  } catch {
    // fall through to defaults
  }
  return { status: 502, headers: {} };
}

/** Incremental decoder for channel records carried across mux DATA frames. */
export class ChannelRecordDecoder {
  private readonly chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly maxRecordBytes: number;

  constructor(maxRecordBytes: number = DEFAULT_MAX_RECORD_BYTES) {
    this.maxRecordBytes = maxRecordBytes;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  reset(): void {
    this.chunks.length = 0;
    this.bufferedBytes = 0;
  }

  push(chunk: Uint8Array): ChannelRecord[] {
    if (chunk.byteLength > 0) {
      this.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.bufferedBytes += chunk.byteLength;
    }
    const records: ChannelRecord[] = [];
    while (this.bufferedBytes >= CHANNEL_RECORD_HEADER_BYTES) {
      const header = this.peek(CHANNEL_RECORD_HEADER_BYTES);
      const kindByte = header[0];
      if (!isChannelRecordKind(kindByte)) {
        throw new ChannelRecordError(
          "UNKNOWN_RECORD_KIND",
          `unknown channel record kind ${String(kindByte)}`,
        );
      }
      const length = header.readUInt32BE(1);
      if (length > this.maxRecordBytes) {
        throw new ChannelRecordError(
          "RECORD_TOO_LARGE",
          `channel record of ${length} bytes exceeds limit of ${this.maxRecordBytes} bytes`,
        );
      }
      if (this.bufferedBytes < CHANNEL_RECORD_HEADER_BYTES + length) break;
      this.consume(CHANNEL_RECORD_HEADER_BYTES);
      const payload = this.consume(length);
      records.push({ kind: kindByte, payload: new Uint8Array(payload) });
    }
    return records;
  }

  private peek(n: number): Buffer {
    const first = this.chunks[0];
    if (first && first.byteLength >= n) return first.subarray(0, n);
    const output = Buffer.allocUnsafe(n);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.byteLength, n - offset);
      chunk.copy(output, offset, 0, take);
      offset += take;
      if (offset >= n) break;
    }
    return output;
  }

  private consume(n: number): Buffer {
    if (n <= 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (!first) return Buffer.alloc(0);
    if (first.byteLength === n) {
      this.chunks.shift();
      this.bufferedBytes -= n;
      return first;
    }
    if (first.byteLength > n) {
      const out = first.subarray(0, n);
      this.chunks[0] = first.subarray(n);
      this.bufferedBytes -= n;
      return out;
    }
    const parts: Buffer[] = [];
    let remaining = n;
    while (remaining > 0) {
      const chunk = this.chunks[0];
      if (!chunk) break;
      if (chunk.byteLength <= remaining) {
        this.chunks.shift();
        parts.push(chunk);
        remaining -= chunk.byteLength;
      } else {
        parts.push(chunk.subarray(0, remaining));
        this.chunks[0] = chunk.subarray(remaining);
        remaining = 0;
      }
    }
    this.bufferedBytes -= n;
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type HostTransportLogger = (event: Record<string, unknown>) => void;

export interface HostTransportAllowlist {
  http?: readonly string[];
  sse?: readonly string[];
  ws?: readonly string[];
}

export type HostTransportAllowlistInput = HostTransportAllowlist | readonly string[];

export interface HostTransportEvent {
  type: string;
  channelId?: number;
  channelType?: ChannelType;
  reason?: string;
  message?: string;
  code?: string;
  metadata?: ChannelMetadata;
  data?: unknown;
}

export interface AgentMessageContext {
  channelId: number;
  hostId: string;
  reply: (message: unknown) => void;
  close: (reason?: string) => void;
}

export type AgentMessageHandler = (
  message: unknown,
  context: AgentMessageContext,
) => unknown | Promise<unknown>;

export interface HostTransportMetrics {
  channelsOpen: number;
  channelsTotal: number;
  bytesIn: number;
  bytesOut: number;
  errors: number;
  framesIn: number;
  framesOut: number;
  httpRequests: number;
  sseStreams: number;
  wsConnections: number;
  agentMessages: number;
}

export interface HostTransportOptions {
  /** Existing Host HTTP port on 127.0.0.1. */
  localPort: number;
  hostId: string;
  logger?: HostTransportLogger;
  /** Path prefixes allowed for proxied channels. Default `/api/`, `/gateway-api/`. */
  channelAllowlist?: HostTransportAllowlistInput;
  /** Optional Host capabilities advertised by the default agent `hello` handler. */
  capabilities?: HostCapabilities;
  /** Optional agent channel message handler (also settable via method). */
  onAgentMessage?: AgentMessageHandler;
  onEvent?: (event: HostTransportEvent) => void;
  onChannelOpen?: (info: {
    channelId: number;
    type: ChannelType;
    metadata?: ChannelMetadata;
  }) => void;
  maxRequestBodyBytes?: number;
  maxResponseBytes?: number;
  maxRecordBytes?: number;
  maxFrameBytes?: number;
  maxQueueBytes?: number;
  maxChannels?: number;
  initialWindow?: number;
  maxWindow?: number;
  maxChunkSize?: number;
  maxWsMessageBytes?: number;
  maxWsPendingBytes?: number;
  upstreamConnectTimeoutMs?: number;
  queueHighWaterBytes?: number;
  queueLowWaterBytes?: number;
  wsBackpressureHighWaterBytes?: number;
  wsBackpressureLowWaterBytes?: number;
}

interface HostChannelState {
  id: number;
  type: ChannelType;
  metadata?: ChannelMetadata;
  decoder: ChannelRecordDecoder;
  request?: http.ClientRequest;
  response?: http.IncomingMessage;
  requestBytes: number;
  requestEnded: boolean;
  responseBytes: number;
  ws?: WebSocket;
  wsPendingMessages: Array<{ binary: boolean; payload: Buffer }>;
  wsPendingBytes: number;
  hostClosing: boolean;
  pendingClose: boolean;
  closeReason?: string;
  disposed: boolean;
  paused: boolean;
  creditPaused: boolean;
  heldCreditBytes: number;
  creditTimer?: ReturnType<typeof setInterval>;
  drainTimer?: ReturnType<typeof setInterval>;
  upstreamDestroyed: boolean;
}

type InternalStats = Omit<HostTransportMetrics, "channelsOpen">;

// ---------------------------------------------------------------------------
// Constants / helpers
// ---------------------------------------------------------------------------

const DEFAULT_ALLOWLIST: readonly string[] = ["/api/", "/gateway-api/"];
const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = FRAME_HEADER_SIZE + MAX_FRAME_PAYLOAD_BYTES;
const DEFAULT_MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_WS_PENDING_BYTES = 1024 * 1024;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const UPSTREAM_CLOSE_REASON_MAX_CHARS = 120;

const BLOCKED_REQUEST_HEADERS = new Set<string>([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "content-length",
  "expect",
]);

const BLOCKED_RESPONSE_HEADERS = new Set<string>([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const PROTOCOL_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

function normalizePrefixes(
  prefixes: readonly string[] | undefined,
  fallback: readonly string[],
): readonly string[] {
  const source = prefixes ?? fallback;
  const normalized: string[] = [];
  for (const prefix of source) {
    if (typeof prefix !== "string") continue;
    const trimmed = prefix.trim();
    if (trimmed.length === 0 || !trimmed.startsWith("/")) continue;
    normalized.push(trimmed);
  }
  return normalized;
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  if (prefix === "/") return true;
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

function normalizeAllowlists(input: HostTransportAllowlistInput | undefined): {
  http: readonly string[];
  sse: readonly string[];
  ws: readonly string[];
} {
  if (Array.isArray(input)) {
    const shared = normalizePrefixes(input, DEFAULT_ALLOWLIST);
    return { http: shared, sse: shared, ws: shared };
  }
  const allow = input as HostTransportAllowlist | undefined;
  const http = normalizePrefixes(allow?.http, DEFAULT_ALLOWLIST);
  const sse =
    allow?.sse !== undefined
      ? normalizePrefixes(allow.sse, DEFAULT_ALLOWLIST)
      : allow?.http !== undefined
        ? http
        : normalizePrefixes(undefined, DEFAULT_ALLOWLIST);
  const ws = normalizePrefixes(allow?.ws, DEFAULT_ALLOWLIST);
  return { http, sse, ws };
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) return Buffer.concat((data as unknown[]).map((item) => toBuffer(item)));
  if (typeof data === "string") return Buffer.from(data, "utf8");
  return Buffer.alloc(0);
}

function parseProtocols(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  const list: string[] = [];
  if (typeof raw === "string") {
    for (const part of raw.split(",")) {
      const token = part.trim();
      if (token) list.push(token);
    }
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") return null;
      const token = item.trim();
      if (token) list.push(token);
    }
  } else {
    return null;
  }
  if (list.length > 32) return null;
  for (const token of list) {
    if (token.length > 128 || !PROTOCOL_TOKEN_PATTERN.test(token)) return null;
  }
  return list;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateReason(reason: string): string {
  const trimmed = reason.slice(0, UPSTREAM_CLOSE_REASON_MAX_CHARS);
  return trimmed.length > 0 ? trimmed : "closed";
}

function assertLimit(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// HostTransportSession
// ---------------------------------------------------------------------------

export class HostTransportSession {
  private readonly localPort: number;
  private readonly hostId: string;
  private readonly logger?: HostTransportLogger;
  private readonly capabilities?: HostCapabilities;
  private readonly onEvent?: (event: HostTransportEvent) => void;
  private readonly onChannelOpen?: (info: {
    channelId: number;
    type: ChannelType;
    metadata?: ChannelMetadata;
  }) => void;
  private readonly allowlists: { http: readonly string[]; sse: readonly string[]; ws: readonly string[] };

  private readonly maxRequestBodyBytes: number;
  private readonly maxResponseBytes: number;
  private readonly maxRecordBytes: number;
  private readonly maxFrameBytes: number;
  private readonly maxWsMessageBytes: number;
  private readonly maxWsPendingBytes: number;
  private readonly upstreamConnectTimeoutMs: number;
  private readonly queueHighWaterBytes: number;
  private readonly queueLowWaterBytes: number;
  private readonly wsBackpressureHighWaterBytes: number;
  private readonly wsBackpressureLowWaterBytes: number;

  private readonly mux: TransportMux;
  private readonly httpAgent: http.Agent;
  private readonly channels = new Map<number, HostChannelState>();

  private carrier: TransportCarrier | null = null;
  private carrierCleanups: Array<() => void> = [];
  private agentHandler?: AgentMessageHandler;
  private closed = false;

  private readonly stats: InternalStats = {
    channelsTotal: 0,
    bytesIn: 0,
    bytesOut: 0,
    errors: 0,
    framesIn: 0,
    framesOut: 0,
    httpRequests: 0,
    sseStreams: 0,
    wsConnections: 0,
    agentMessages: 0,
  };

  constructor(options: HostTransportOptions) {
    if (!Number.isInteger(options.localPort) || options.localPort <= 0 || options.localPort > 65535) {
      throw new Error(`localPort must be an integer in 1..65535, got ${String(options.localPort)}`);
    }
    if (typeof options.hostId !== "string" || options.hostId.trim().length === 0) {
      throw new Error("hostId must be a non-empty string");
    }
    this.localPort = options.localPort;
    this.hostId = options.hostId;
    this.logger = options.logger;
    this.capabilities = options.capabilities;
    this.onEvent = options.onEvent;
    this.onChannelOpen = options.onChannelOpen;
    this.agentHandler = options.onAgentMessage;
    this.allowlists = normalizeAllowlists(options.channelAllowlist);

    this.maxRequestBodyBytes = assertLimit(
      "maxRequestBodyBytes",
      options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES,
    );
    this.maxResponseBytes = assertLimit(
      "maxResponseBytes",
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    );
    this.maxRecordBytes = assertLimit(
      "maxRecordBytes",
      options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    );
    const frameBytes = assertLimit(
      "maxFrameBytes",
      options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
    );
    if (frameBytes < FRAME_HEADER_SIZE) {
      throw new Error(`maxFrameBytes must be >= ${FRAME_HEADER_SIZE}`);
    }
    this.maxFrameBytes = frameBytes;
    this.maxWsMessageBytes = assertLimit(
      "maxWsMessageBytes",
      options.maxWsMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES,
    );
    this.maxWsPendingBytes = assertLimit(
      "maxWsPendingBytes",
      options.maxWsPendingBytes ?? DEFAULT_MAX_WS_PENDING_BYTES,
    );
    this.upstreamConnectTimeoutMs = assertLimit(
      "upstreamConnectTimeoutMs",
      options.upstreamConnectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS,
    );

    const maxQueueBytes = assertLimit(
      "maxQueueBytes",
      options.maxQueueBytes ?? TRANSPORT_MAX_QUEUE_BYTES,
    );
    const defaultHighWater = Math.min(256 * 1024, Math.max(16 * 1024, Math.floor(maxQueueBytes / 4)));
    this.queueHighWaterBytes = assertLimit(
      "queueHighWaterBytes",
      options.queueHighWaterBytes ?? defaultHighWater,
    );
    this.queueLowWaterBytes = assertLimit(
      "queueLowWaterBytes",
      options.queueLowWaterBytes ?? Math.max(4 * 1024, Math.floor(this.queueHighWaterBytes / 4)),
    );
    this.wsBackpressureHighWaterBytes = assertLimit(
      "wsBackpressureHighWaterBytes",
      options.wsBackpressureHighWaterBytes ?? 512 * 1024,
    );
    this.wsBackpressureLowWaterBytes = assertLimit(
      "wsBackpressureLowWaterBytes",
      options.wsBackpressureLowWaterBytes ?? Math.max(16 * 1024, Math.floor(this.wsBackpressureHighWaterBytes / 4)),
    );

    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128 });

    this.mux = new TransportMux({
      role: "server",
      send: (frame) => this.sendFrame(frame),
      autoFlush: true,
      autoCredit: false,
      ...(options.initialWindow !== undefined ? { initialWindow: options.initialWindow } : {}),
      ...(options.maxWindow !== undefined ? { maxWindow: options.maxWindow } : {}),
      ...(options.maxChunkSize !== undefined ? { maxChunkSize: options.maxChunkSize } : {}),
      ...(options.maxChannels !== undefined ? { maxChannels: options.maxChannels } : {}),
      maxQueueBytes,
      handlers: {
        open: (channel, metadata) => {
          this.safe(() => this.handleIncomingOpen(channel, metadata), {
            channelId: channel.id,
            channelType: channel.type,
          });
        },
        data: (channel, payload) => {
          this.safe(() => this.handleIncomingData(channel, payload), {
            channelId: channel.id,
            channelType: channel.type,
          });
        },
        close: (channel) => {
          this.safe(() => this.handleChannelFinished(channel, "close"));
        },
        reset: (channel, reason) => {
          this.safe(() => this.handleChannelFinished(channel, "reset", reason));
        },
        cancel: (channel) => {
          this.safe(() => this.handleChannelFinished(channel, "cancel"));
        },
        error: (error) => {
          this.recordError(error.message, { kind: "mux", code: error.code });
        },
      },
    });
  }

  // ---- lifecycle ---------------------------------------------------------

  /** Attaches a `ws` WebSocket as the transport v2 carrier. */
  attach(ws: WebSocket, options?: WebSocketCarrierOptions): TransportCarrier {
    const carrierOptions: WebSocketCarrierOptions = {
      maxFrameBytes: this.maxFrameBytes,
      ...(options ?? {}),
    };
    const carrier = createWebSocketCarrier(ws, carrierOptions);
    this.attachCarrier(carrier);
    return carrier;
  }

  /** Alias for {@link attach}. */
  attachWebSocket(ws: WebSocket, options?: WebSocketCarrierOptions): TransportCarrier {
    return this.attach(ws, options);
  }

  /** Attaches an already constructed carrier (useful for in-memory tests). */
  attachCarrier(carrier: TransportCarrier): void {
    if (this.closed) throw new Error("HostTransportSession is closed");
    if (this.carrier !== null) throw new Error("HostTransportSession already has an attached carrier");
    this.carrier = carrier;
    const cleanups: Array<() => void> = [];
    this.carrierCleanups = cleanups;
    cleanups.push(
      carrier.onFrame((frame) => {
        this.handleCarrierFrame(frame);
      }),
    );
    cleanups.push(
      carrier.onError((error) => {
        this.recordError(error.message, { kind: "carrier" });
      }),
    );
    cleanups.push(
      carrier.onClose((info) => {
        this.handleCarrierClose(carrier, info);
      }),
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isAttached(): boolean {
    return this.carrier !== null;
  }

  /** Closes and detaches the carrier, aborting every active upstream request/WS. */
  close(): void {
    if (this.closed) return;
    this.closed = true;

    for (const id of Array.from(this.channels.keys())) {
      const state = this.channels.get(id);
      if (state) {
        this.destroyUpstream(state, "session_closed");
        state.hostClosing = true;
      }
      try {
        this.mux.resetChannel(id, "session_closed");
      } catch {
        if (state) this.finalizeState(state, "reset", "session_closed");
      }
    }
    for (const snapshot of this.mux.channelsSnapshot()) {
      if (snapshot.id === 0) continue;
      try {
        this.mux.resetChannel(snapshot.id, "session_closed");
      } catch {
        // ignore already closed channels
      }
    }

    const carrier = this.carrier;
    this.carrier = null;
    this.detachCarrierCleanups();
    try {
      carrier?.close(1000, "session closed");
    } catch {
      // ignore
    }
    try {
      this.httpAgent.destroy();
    } catch {
      // ignore
    }
    this.emit({ type: "session-close" });
  }

  /** Current metrics snapshot. */
  metricsSnapshot(): HostTransportMetrics {
    return {
      ...this.stats,
      channelsOpen: this.channels.size,
    };
  }

  get metrics(): HostTransportMetrics {
    return this.metricsSnapshot();
  }

  /** Registers/replaces the custom agent channel message handler. */
  setAgentMessageHandler(handler?: AgentMessageHandler): void {
    this.agentHandler = handler;
  }

  /** Alias for {@link setAgentMessageHandler}. */
  onAgentMessage(handler: AgentMessageHandler): void {
    this.agentHandler = handler;
  }

  // ---- carrier / mux plumbing -------------------------------------------

  private detachCarrierCleanups(): void {
    const cleanups = this.carrierCleanups;
    this.carrierCleanups = [];
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }

  private handleCarrierFrame(frame: TransportFrame): void {
    if (this.closed) return;
    this.stats.framesIn += 1;
    if (frame.type === FrameType.DATA) {
      this.stats.bytesIn += frame.payload.byteLength;
    }
    try {
      this.mux.handleFrame(frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code =
        error instanceof TransportMuxError || error instanceof TransportFrameError
          ? error.code
          : undefined;
      this.recordError(message, {
        kind: "mux",
        channelId: frame.channelId,
        ...(code ? { code } : {}),
      });
      if (frame.channelId !== 0 && this.mux.getChannel(frame.channelId)) {
        const state = this.channels.get(frame.channelId);
        if (state) {
          this.destroyUpstream(state, "protocol_error");
          state.hostClosing = true;
        }
        try {
          this.mux.resetChannel(frame.channelId, "protocol_error");
        } catch {
          // ignore
        }
      }
    }
  }

  private handleCarrierClose(carrier: TransportCarrier, info: TransportCarrierCloseInfo): void {
    if (this.carrier !== carrier) return;
    this.carrier = null;
    this.detachCarrierCleanups();
    this.abortAllChannels("carrier_closed");
    this.logger?.({
      event: "host.transport.carrier.closed",
      hostId: this.hostId,
      code: info.code,
      reason: info.reason,
      wasClean: info.wasClean,
    });
    this.emit({
      type: "carrier-close",
      reason: info.reason || undefined,
      code: String(info.code),
    });
  }

  private abortAllChannels(reason: string): void {
    for (const id of Array.from(this.channels.keys())) {
      const state = this.channels.get(id);
      if (state) {
        this.destroyUpstream(state, reason);
        state.hostClosing = true;
      }
      try {
        this.mux.resetChannel(id, reason);
      } catch {
        if (state) this.finalizeState(state, "reset", reason);
      }
    }
    for (const snapshot of this.mux.channelsSnapshot()) {
      if (snapshot.id === 0) continue;
      if (this.channels.has(snapshot.id)) continue;
      try {
        this.mux.resetChannel(snapshot.id, reason);
      } catch {
        // ignore
      }
    }
  }

  private sendFrame(frame: TransportFrame): void {
    const carrier = this.carrier;
    if (!carrier || carrier.closed) return;
    try {
      carrier.send(frame);
      this.stats.framesOut += 1;
      if (frame.type === FrameType.DATA) {
        this.stats.bytesOut += frame.payload.byteLength;
      }
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : String(error), { kind: "send" });
    }
  }

  // ---- events / metrics --------------------------------------------------

  private safe(fn: () => void, meta: Record<string, unknown> = {}): void {
    try {
      fn();
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : String(error), meta);
    }
  }

  private emit(event: HostTransportEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // ignore event callback errors
    }
  }

  private recordError(message: string, meta: Record<string, unknown> = {}): void {
    this.stats.errors += 1;
    const text = message.length > 500 ? message.slice(0, 500) : message;
    const channelId = typeof meta.channelId === "number" ? meta.channelId : undefined;
    const channelType =
      typeof meta.channelType === "string" ? (meta.channelType as ChannelType) : undefined;
    const reason = typeof meta.reason === "string" ? meta.reason : undefined;
    const code = typeof meta.code === "string" ? meta.code : undefined;
    this.logger?.({
      event: "host.transport.error",
      hostId: this.hostId,
      message: text,
      ...meta,
    });
    this.emit({
      type: "error",
      message: text,
      ...(channelId !== undefined ? { channelId } : {}),
      ...(channelType ? { channelType } : {}),
      ...(reason ? { reason } : {}),
      ...(code ? { code } : {}),
    });
  }

  private emitChannelOpen(state: HostChannelState): void {
    this.stats.channelsTotal += 1;
    this.emit({
      type: "channel-open",
      channelId: state.id,
      channelType: state.type,
      ...(state.metadata ? { metadata: state.metadata } : {}),
    });
    if (this.onChannelOpen) {
      try {
        this.onChannelOpen({ channelId: state.id, type: state.type, metadata: state.metadata });
      } catch (error) {
        this.logger?.({
          event: "host.transport.hook.error",
          hostId: this.hostId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // ---- channel lifecycle -------------------------------------------------

  private createState(
    channel: ChannelSnapshot,
    metadata: ChannelMetadata | undefined,
  ): HostChannelState {
    return {
      id: channel.id,
      type: channel.type,
      ...(metadata !== undefined ? { metadata } : {}),
      decoder: new ChannelRecordDecoder(this.maxRecordBytes),
      requestBytes: 0,
      requestEnded: false,
      responseBytes: 0,
      wsPendingMessages: [],
      wsPendingBytes: 0,
      hostClosing: false,
      pendingClose: false,
      disposed: false,
      paused: false,
      creditPaused: false,
      heldCreditBytes: 0,
      upstreamDestroyed: false,
    };
  }

  private handleIncomingOpen(channel: ChannelSnapshot, metadata?: ChannelMetadata): void {
    if (this.closed) {
      try {
        this.mux.resetChannel(channel.id, "session_closed");
      } catch {
        // ignore
      }
      return;
    }
    try {
      switch (channel.type) {
        case ChannelType.Http:
        case ChannelType.Sse:
          this.startHttpChannel(channel, metadata);
          break;
        case ChannelType.Ws:
          this.startWsChannel(channel, metadata);
          break;
        case ChannelType.Agent:
          this.startAgentChannel(channel, metadata);
          break;
        default:
          this.denyChannel(channel, "policy_denied", `unsupported channel type ${channel.type}`);
          break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordError(`failed to open ${channel.type} channel: ${message}`, {
        channelId: channel.id,
        channelType: channel.type,
        reason: "open_failed",
      });
      const state = this.channels.get(channel.id);
      if (state) {
        this.destroyUpstream(state, "open_failed");
        state.hostClosing = true;
      }
      try {
        this.mux.resetChannel(channel.id, "open_failed");
      } catch {
        if (state) this.finalizeState(state, "reset", "open_failed");
      }
    }
  }

  private denyChannel(channel: ChannelSnapshot, reason: string, detail: string): void {
    this.recordError(detail, { channelId: channel.id, channelType: channel.type, reason });
    try {
      this.mux.resetChannel(channel.id, reason);
    } catch {
      // ignore
    }
  }

  private handleIncomingData(channel: ChannelSnapshot, payload: Uint8Array): void {
    if (this.closed) return;
    if (channel.id === 0) {
      this.grantCreditDirect(0, payload.byteLength);
      return;
    }
    const state = this.channels.get(channel.id);
    if (!state || state.disposed) return;
    if (state.hostClosing || state.pendingClose) {
      this.releaseInboundCredit(state, payload.byteLength);
      return;
    }
    let records: ChannelRecord[];
    try {
      records = state.decoder.push(payload);
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : String(error), {
        channelId: state.id,
        channelType: state.type,
        reason: "protocol_error",
      });
      this.abortChannel(state.id, "protocol_error");
      return;
    }
    if (records.length === 0) {
      this.releaseInboundCredit(state, payload.byteLength);
      return;
    }
    if (state.type === ChannelType.Http || state.type === ChannelType.Sse) {
      this.processHttpRecords(state, records, payload.byteLength);
    } else if (state.type === ChannelType.Ws) {
      this.processWsRecords(state, records, payload.byteLength);
    } else if (state.type === ChannelType.Agent) {
      this.processAgentRecords(state, records, payload.byteLength);
    } else {
      this.releaseInboundCredit(state, payload.byteLength);
    }
  }

  private handleChannelFinished(
    channel: ChannelSnapshot,
    kind: "close" | "reset" | "cancel",
    reason?: string,
  ): void {
    const state = this.channels.get(channel.id);
    if (!state) {
      this.emit({
        type: kind === "close" ? "channel-close" : kind === "reset" ? "channel-reset" : "channel-cancel",
        channelId: channel.id,
        channelType: channel.type,
        ...(reason ? { reason } : {}),
      });
      return;
    }
    this.finalizeState(state, kind, reason);
  }

  private finalizeState(
    state: HostChannelState,
    kind: "close" | "reset" | "cancel",
    reason?: string,
  ): void {
    if (this.channels.get(state.id) === state) this.channels.delete(state.id);
    this.clearStateTimers(state);
    state.decoder.reset();
    state.wsPendingMessages = [];
    state.wsPendingBytes = 0;
    const hostInitiated = state.hostClosing;
    if (!hostInitiated) {
      this.destroyUpstream(state, reason ?? kind);
    } else if (state.type === ChannelType.Http || state.type === ChannelType.Sse) {
      if (state.request && !state.request.destroyed && !state.requestEnded) {
        try {
          state.request.destroy();
        } catch {
          // ignore
        }
      }
    }
    state.disposed = true;
    this.emit({
      type: kind === "close" ? "channel-close" : kind === "reset" ? "channel-reset" : "channel-cancel",
      channelId: state.id,
      channelType: state.type,
      ...(reason ? { reason } : {}),
    });
  }

  private clearStateTimers(state: HostChannelState): void {
    if (state.drainTimer) {
      clearInterval(state.drainTimer);
      state.drainTimer = undefined;
    }
    if (state.creditTimer) {
      clearInterval(state.creditTimer);
      state.creditTimer = undefined;
    }
  }

  private destroyUpstream(state: HostChannelState, reason: string): void {
    if (state.upstreamDestroyed) return;
    state.upstreamDestroyed = true;
    state.wsPendingMessages = [];
    state.wsPendingBytes = 0;
    const req = state.request;
    if (req && !req.destroyed) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    const res = state.response;
    if (res && !res.destroyed) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
    const ws = state.ws;
    if (ws && ws.readyState !== ws.CLOSED) {
      try {
        if (ws.readyState === ws.OPEN) ws.close(1000, truncateReason(reason));
        else ws.terminate();
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  }

  private abortChannel(channelId: number, reason: string): void {
    const state = this.channels.get(channelId);
    if (state) {
      this.destroyUpstream(state, reason);
      state.hostClosing = true;
      state.disposed = true;
    }
    try {
      this.mux.resetChannel(channelId, reason);
    } catch {
      if (state) this.finalizeState(state, "reset", reason);
    }
  }

  // ---- credit / backpressure --------------------------------------------

  private grantCreditDirect(channelId: number, bytes: number): void {
    if (bytes <= 0) return;
    try {
      this.mux.grantCredit(channelId, bytes);
    } catch (error) {
      if (error instanceof TransportMuxError && error.code === "CHANNEL_CLOSED") return;
      // Channel gone / window cap reached: drop silently to keep streams alive.
    }
  }

  private releaseInboundCredit(state: HostChannelState, bytes: number): void {
    if (bytes <= 0 || state.disposed || !this.channels.has(state.id)) return;
    if (state.creditPaused) {
      state.heldCreditBytes += bytes;
      return;
    }
    this.grantCreditDirect(state.id, bytes);
  }

  private sendRecordToChannel(state: HostChannelState, record: Uint8Array): boolean {
    if (state.disposed || !this.channels.has(state.id)) return false;
    try {
      this.mux.sendData(state.id, record);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason =
        error instanceof TransportMuxError && error.code === "QUEUE_LIMIT_EXCEEDED"
          ? "queue_limit_exceeded"
          : "send_failed";
      this.recordError(message, { channelId: state.id, channelType: state.type, reason });
      this.abortChannel(state.id, reason);
      return false;
    }
    this.maybePauseUpstream(state);
    return true;
  }

  private maybePauseUpstream(state: HostChannelState): void {
    if (state.paused || state.disposed || !this.channels.has(state.id)) return;
    const snapshot = this.mux.getChannel(state.id);
    if (!snapshot) return;
    if (snapshot.queuedBytes >= this.queueHighWaterBytes) {
      state.paused = true;
      this.pauseUpstream(state);
      this.ensureDrainTimer(state);
    }
  }

  private pauseUpstream(state: HostChannelState): void {
    if (state.response && !state.response.destroyed) {
      try {
        state.response.pause();
      } catch {
        // ignore
      }
    }
    if (state.ws && state.ws.readyState === state.ws.OPEN) {
      try {
        state.ws.pause();
      } catch {
        // ignore
      }
    }
  }

  private resumeUpstream(state: HostChannelState): void {
    if (state.response && !state.response.destroyed) {
      try {
        state.response.resume();
      } catch {
        // ignore
      }
    }
    if (state.ws && state.ws.readyState === state.ws.OPEN) {
      try {
        state.ws.resume();
      } catch {
        // ignore
      }
    }
  }

  private ensureDrainTimer(state: HostChannelState): void {
    if (state.drainTimer) return;
    state.drainTimer = setInterval(() => {
      if (state.disposed || !this.channels.has(state.id)) {
        if (state.drainTimer) clearInterval(state.drainTimer);
        state.drainTimer = undefined;
        return;
      }
      const snapshot = this.mux.getChannel(state.id);
      if (!snapshot) {
        if (state.drainTimer) clearInterval(state.drainTimer);
        state.drainTimer = undefined;
        if (state.pendingClose) {
          state.pendingClose = false;
          this.finalizeState(state, "close", state.closeReason);
        }
        return;
      }
      if (state.pendingClose) {
        if (snapshot.queuedBytes === 0) {
          if (state.drainTimer) clearInterval(state.drainTimer);
          state.drainTimer = undefined;
          state.pendingClose = false;
          this.performGracefulClose(state);
        }
        return;
      }
      if (snapshot.queuedBytes <= this.queueLowWaterBytes) {
        if (state.drainTimer) clearInterval(state.drainTimer);
        state.drainTimer = undefined;
        if (state.paused) {
          state.paused = false;
          this.resumeUpstream(state);
        }
      }
    }, 10);
    state.drainTimer.unref?.();
  }

  private closeChannelGracefully(state: HostChannelState, reason?: string): void {
    if (state.disposed || !this.channels.has(state.id)) return;
    state.hostClosing = true;
    if (reason !== undefined) state.closeReason = reason;
    const snapshot = this.mux.getChannel(state.id);
    if (!snapshot) {
      this.finalizeState(state, "close", state.closeReason);
      return;
    }
    if (snapshot.queuedBytes > 0) {
      state.pendingClose = true;
      this.ensureDrainTimer(state);
      return;
    }
    this.performGracefulClose(state);
  }

  private performGracefulClose(state: HostChannelState): void {
    if (state.disposed || !this.channels.has(state.id)) return;
    try {
      this.mux.closeChannel(state.id, state.closeReason);
    } catch {
      this.finalizeState(state, "close", state.closeReason);
    }
  }

  // ---- path / header validation -----------------------------------------

  private resolveAllowedPath(rawPath: unknown, prefixes: readonly string[]): string | null {
    if (typeof rawPath !== "string") return null;
    const raw = rawPath;
    if (raw.length === 0 || raw.length > 8192) return null;
    if (!raw.startsWith("/") || raw.startsWith("//")) return null;
    if (raw.includes("\\") || CONTROL_CHARS_PATTERN.test(raw)) return null;

    const base = `http://127.0.0.1:${this.localPort}`;
    let url: URL;
    try {
      url = new URL(raw, `${base}/`);
    } catch {
      return null;
    }
    if (url.origin !== base) return null;

    const rawPathPart = raw.split(/[?#]/, 1)[0] ?? "";
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPathPart);
    } catch {
      return null;
    }
    for (const segment of decodedPath.split("/")) {
      if (segment === "." || segment === ".." || segment.includes("\\")) return null;
    }
    if (!prefixes.some((prefix) => matchesPrefix(url.pathname, prefix))) return null;
    return url.pathname + url.search;
  }

  private sanitizeRequestHeaders(raw: unknown): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {};
    const connectionTokens = new Set<string>();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (key.toLowerCase() !== "connection") continue;
        const values =
          typeof value === "string"
            ? [value]
            : Array.isArray(value)
              ? value.filter((item): item is string => typeof item === "string")
              : [];
        for (const item of values) {
          for (const token of item.split(",")) {
            const normalized = token.trim().toLowerCase();
            if (normalized) connectionTokens.add(normalized);
          }
        }
      }
    }
    const blocked = new Set<string>([...BLOCKED_REQUEST_HEADERS, ...connectionTokens]);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const lower = key.toLowerCase();
        if (blocked.has(lower)) continue;
        if (lower.startsWith("sec-websocket-")) continue;
        if (!HEADER_NAME_PATTERN.test(lower)) continue;
        if (typeof value === "string") {
          if (CONTROL_CHARS_PATTERN.test(value)) continue;
          headers[lower] = value;
        } else if (Array.isArray(value)) {
          const items = value.filter(
            (item): item is string => typeof item === "string" && !CONTROL_CHARS_PATTERN.test(item),
          );
          if (items.length > 0) headers[lower] = items;
        }
      }
    }
    headers.host = `127.0.0.1:${this.localPort}`;
    return headers;
  }

  private sanitizeResponseHeaders(raw: http.IncomingHttpHeaders): Record<string, string | string[]> {
    const result: Record<string, string | string[]> = {};
    const connectionTokens = new Set<string>();
    const connection = raw.connection;
    if (connection !== undefined) {
      const values = Array.isArray(connection) ? connection : [connection];
      for (const item of values) {
        for (const token of item.split(",")) {
          const normalized = token.trim().toLowerCase();
          if (normalized) connectionTokens.add(normalized);
        }
      }
    }
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (BLOCKED_RESPONSE_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
      result[lower] = value;
    }
    return result;
  }

  // ---- HTTP / SSE --------------------------------------------------------

  private startHttpChannel(channel: ChannelSnapshot, metadata?: ChannelMetadata): void {
    const isSse = channel.type === ChannelType.Sse;
    const meta: ChannelMetadata = metadata ?? {};
    const rawMethod = meta.method;
    const method =
      typeof rawMethod === "string" && rawMethod.trim().length > 0
        ? rawMethod.trim().toUpperCase()
        : "GET";
    if (!/^[A-Z]{1,16}$/.test(method)) {
      this.denyChannel(channel, "policy_denied", `invalid HTTP method ${String(rawMethod)}`);
      return;
    }
    const path = this.resolveAllowedPath(meta.path, isSse ? this.allowlists.sse : this.allowlists.http);
    if (path === null) {
      this.denyChannel(channel, "policy_denied", "path is not allowed");
      return;
    }
    if (meta.body !== undefined && typeof meta.body !== "string") {
      this.denyChannel(channel, "policy_denied", "metadata.body must be a base64 string");
      return;
    }
    let headers: http.OutgoingHttpHeaders;
    try {
      headers = this.sanitizeRequestHeaders(meta.headers);
    } catch (error) {
      this.denyChannel(
        channel,
        "policy_denied",
        `invalid headers: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    let bodyBuffer: Buffer | null = null;
    if (typeof meta.body === "string" && meta.body.length > 0) {
      bodyBuffer = Buffer.from(meta.body, "base64");
      if (bodyBuffer.byteLength > this.maxRequestBodyBytes) {
        this.denyChannel(channel, "request_body_too_large", "request body exceeds limit");
        return;
      }
    }

    const state = this.createState(channel, metadata);
    this.channels.set(channel.id, state);
    if (isSse) this.stats.sseStreams += 1;
    else this.stats.httpRequests += 1;

    let req: http.ClientRequest;
    try {
      req = http.request(
        {
          host: "127.0.0.1",
          port: this.localPort,
          method,
          path,
          headers,
          agent: this.httpAgent,
        },
        (res) => {
          this.handleHttpResponse(state, res);
        },
      );
    } catch (error) {
      this.channels.delete(channel.id);
      const message = error instanceof Error ? error.message : String(error);
      this.recordError(`http request failed to start: ${message}`, {
        channelId: channel.id,
        channelType: channel.type,
        reason: "upstream_error",
      });
      try {
        this.mux.resetChannel(channel.id, "upstream_error");
      } catch {
        // ignore
      }
      return;
    }
    state.request = req;
    req.on("error", (error) => {
      if (state.disposed || state.hostClosing || !this.channels.has(state.id)) return;
      this.recordError(`http upstream request error: ${error.message}`, {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_error",
      });
      this.abortChannel(state.id, "upstream_error");
    });

    this.emitChannelOpen(state);

    const noBodyMethod =
      method === "GET" ||
      method === "HEAD" ||
      method === "OPTIONS" ||
      method === "DELETE" ||
      method === "TRACE";
    let declaredLengthZero = false;
    if (isRecord(meta.headers)) {
      for (const [key, value] of Object.entries(meta.headers)) {
        if (key.toLowerCase() !== "content-length") continue;
        if (String(value).trim() === "0") declaredLengthZero = true;
      }
    }
    let endImmediately: boolean;
    if (meta.end === true) endImmediately = true;
    else if (meta.end === false) endImmediately = false;
    else if (bodyBuffer !== null) endImmediately = true;
    else if (meta.expectBody === true) endImmediately = false;
    else endImmediately = noBodyMethod || declaredLengthZero;

    if (bodyBuffer !== null) {
      state.requestBytes += bodyBuffer.byteLength;
      try {
        req.write(bodyBuffer);
      } catch (error) {
        this.recordError(error instanceof Error ? error.message : String(error), {
          channelId: state.id,
          channelType: state.type,
          reason: "upstream_error",
        });
        this.abortChannel(state.id, "upstream_error");
        return;
      }
    }
    if (endImmediately && !state.disposed) {
      state.requestEnded = true;
      try {
        req.end();
      } catch (error) {
        this.recordError(error instanceof Error ? error.message : String(error), {
          channelId: state.id,
          channelType: state.type,
          reason: "upstream_error",
        });
        this.abortChannel(state.id, "upstream_error");
      }
    }
  }

  private processHttpRecords(
    state: HostChannelState,
    records: ChannelRecord[],
    inboundBytes: number,
  ): void {
    for (const record of records) {
      if (state.disposed || !this.channels.has(state.id)) return;
      if (record.kind === CHANNEL_RECORD_KIND.Text || record.kind === CHANNEL_RECORD_KIND.Binary) {
        const req = state.request;
        if (!req || state.requestEnded || req.destroyed) continue;
        if (state.requestBytes + record.payload.byteLength > this.maxRequestBodyBytes) {
          this.recordError(
            `request body exceeds limit of ${this.maxRequestBodyBytes} bytes`,
            { channelId: state.id, channelType: state.type, reason: "request_body_too_large" },
          );
          this.abortChannel(state.id, "request_body_too_large");
          return;
        }
        state.requestBytes += record.payload.byteLength;
        let ok = true;
        try {
          ok = req.write(record.payload);
        } catch (error) {
          this.recordError(error instanceof Error ? error.message : String(error), {
            channelId: state.id,
            channelType: state.type,
            reason: "upstream_error",
          });
          this.abortChannel(state.id, "upstream_error");
          return;
        }
        if (!ok && !state.creditPaused) {
          state.creditPaused = true;
          req.once("drain", () => {
            if (state.disposed || !this.channels.has(state.id)) return;
            state.creditPaused = false;
            const held = state.heldCreditBytes;
            state.heldCreditBytes = 0;
            if (held > 0) this.releaseInboundCredit(state, held);
          });
        }
      } else if (record.kind === CHANNEL_RECORD_KIND.End) {
        if (state.request && !state.requestEnded) {
          state.requestEnded = true;
          try {
            state.request.end();
          } catch (error) {
            this.recordError(error instanceof Error ? error.message : String(error), {
              channelId: state.id,
              channelType: state.type,
              reason: "upstream_error",
            });
            this.abortChannel(state.id, "upstream_error");
            return;
          }
        }
      } else {
        this.recordError(`unexpected http record kind ${record.kind}`, {
          channelId: state.id,
          channelType: state.type,
          reason: "protocol_error",
        });
        this.abortChannel(state.id, "protocol_error");
        return;
      }
    }
    if (!state.disposed) this.releaseInboundCredit(state, inboundBytes);
  }

  private handleHttpResponse(state: HostChannelState, res: http.IncomingMessage): void {
    if (state.disposed || !this.channels.has(state.id)) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }
    state.response = res;
    const status = res.statusCode ?? 502;
    const responseHeaders = this.sanitizeResponseHeaders(res.headers);
    if (!this.sendRecordToChannel(state, encodeResponseRecord(status, responseHeaders))) {
      return;
    }

    res.on("data", (chunk: Buffer | string) => {
      if (state.disposed || !this.channels.has(state.id)) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.byteLength === 0) return;
      state.responseBytes += buffer.byteLength;
      if (state.responseBytes > this.maxResponseBytes) {
        this.recordError(
          `response body exceeds limit of ${this.maxResponseBytes} bytes`,
          { channelId: state.id, channelType: state.type, reason: "response_too_large" },
        );
        this.abortChannel(state.id, "response_too_large");
        return;
      }
      this.sendRecordToChannel(state, encodeBinaryRecord(buffer));
    });
    res.on("end", () => {
      if (state.disposed || !this.channels.has(state.id)) return;
      this.closeChannelGracefully(state);
    });
    res.on("error", (error) => {
      if (state.disposed || !this.channels.has(state.id)) return;
      this.recordError(`http upstream response error: ${error.message}`, {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_error",
      });
      this.abortChannel(state.id, "upstream_error");
    });
    res.on("aborted", () => {
      if (state.disposed || !this.channels.has(state.id)) return;
      this.recordError("http upstream response aborted", {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_aborted",
      });
      this.abortChannel(state.id, "upstream_aborted");
    });
  }

  // ---- WebSocket ---------------------------------------------------------

  private startWsChannel(channel: ChannelSnapshot, metadata?: ChannelMetadata): void {
    const meta: ChannelMetadata = metadata ?? {};
    const path = this.resolveAllowedPath(meta.path, this.allowlists.ws);
    if (path === null) {
      this.denyChannel(channel, "policy_denied", "ws path is not allowed");
      return;
    }
    const headers = this.sanitizeRequestHeaders(meta.headers);
    const protocols = parseProtocols(meta.protocols);
    if (protocols === null) {
      this.denyChannel(channel, "policy_denied", "invalid ws subprotocols");
      return;
    }

    const state = this.createState(channel, metadata);
    this.channels.set(channel.id, state);
    this.stats.wsConnections += 1;

    const target = `ws://127.0.0.1:${this.localPort}${path}`;
    let ws: WebSocket;
    try {
      const wsOptions = {
        headers,
        handshakeTimeout: this.upstreamConnectTimeoutMs,
        maxPayload: this.maxWsMessageBytes,
        perMessageDeflate: false,
      };
      ws = protocols.length > 0 ? new WebSocket(target, protocols, wsOptions) : new WebSocket(target, wsOptions);
    } catch (error) {
      this.channels.delete(channel.id);
      const message = error instanceof Error ? error.message : String(error);
      this.recordError(`ws connect failed: ${message}`, {
        channelId: channel.id,
        channelType: channel.type,
        reason: "upstream_ws_error",
      });
      try {
        this.mux.resetChannel(channel.id, "upstream_ws_error");
      } catch {
        // ignore
      }
      return;
    }
    state.ws = ws;
    this.emitChannelOpen(state);

    ws.on("open", () => {
      if (state.disposed || state.hostClosing || !this.channels.has(state.id)) return;
      const pending = state.wsPendingMessages;
      state.wsPendingMessages = [];
      state.wsPendingBytes = 0;
      for (const message of pending) {
        if (state.disposed || !this.channels.has(state.id)) break;
        if (ws.readyState !== ws.OPEN) break;
        this.sendWsMessageToSocket(state, ws, message.binary, message.payload);
      }
    });

    ws.on("message", (data, isBinary) => {
      if (state.disposed || state.hostClosing || !this.channels.has(state.id)) return;
      const buffer = toBuffer(data);
      if (buffer.byteLength > this.maxWsMessageBytes) {
        this.recordError(
          `ws message of ${buffer.byteLength} bytes exceeds limit of ${this.maxWsMessageBytes} bytes`,
          { channelId: state.id, channelType: state.type, reason: "ws_message_too_large" },
        );
        this.abortChannel(state.id, "ws_message_too_large");
        return;
      }
      const kind = isBinary ? CHANNEL_RECORD_KIND.Binary : CHANNEL_RECORD_KIND.Text;
      this.sendRecordToChannel(state, encodeChannelRecord(kind, buffer));
    });

    ws.on("close", (code, reasonBuffer) => {
      if (state.disposed || !this.channels.has(state.id)) return;
      if (state.hostClosing) return;
      const reason = reasonBuffer.toString("utf8");
      this.sendRecordToChannel(state, encodeCloseRecord(code, reason));
      if (state.disposed) return;
      this.closeChannelGracefully(state);
    });

    ws.on("error", (error) => {
      if (state.disposed || state.hostClosing || !this.channels.has(state.id)) return;
      this.recordError(`ws upstream error: ${error.message}`, {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_ws_error",
      });
      this.abortChannel(state.id, "upstream_ws_error");
    });

    ws.on("unexpected-response", (_request, response) => {
      if (state.disposed || state.hostClosing || !this.channels.has(state.id)) return;
      const status = response.statusCode ?? 0;
      try {
        response.resume();
      } catch {
        // ignore
      }
      this.recordError(`ws upstream handshake failed with HTTP ${status}`, {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_ws_handshake_failed",
      });
      this.abortChannel(state.id, "upstream_ws_handshake_failed");
    });
  }

  private processWsRecords(
    state: HostChannelState,
    records: ChannelRecord[],
    inboundBytes: number,
  ): void {
    for (const record of records) {
      if (state.disposed || !this.channels.has(state.id)) return;
      if (record.kind === CHANNEL_RECORD_KIND.Text || record.kind === CHANNEL_RECORD_KIND.Binary) {
        this.sendWsUpstreamRecord(state, record.kind === CHANNEL_RECORD_KIND.Binary, record.payload);
        if (state.disposed) return;
      } else if (record.kind === CHANNEL_RECORD_KIND.Close) {
        this.handleInboundWsCloseRecord(state, record.payload);
        if (state.disposed) return;
      } else if (record.kind === CHANNEL_RECORD_KIND.End) {
        // No half-close semantics for WebSocket; ignore.
      } else {
        this.recordError(`unexpected ws record kind ${record.kind}`, {
          channelId: state.id,
          channelType: state.type,
          reason: "protocol_error",
        });
        this.abortChannel(state.id, "protocol_error");
        return;
      }
    }
    if (!state.disposed) this.releaseInboundCredit(state, inboundBytes);
  }

  private sendWsUpstreamRecord(state: HostChannelState, binary: boolean, payload: Uint8Array): void {
    const ws = state.ws;
    if (!ws) return;
    if (ws.readyState === ws.OPEN) {
      this.sendWsMessageToSocket(
        state,
        ws,
        binary,
        Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
      );
      return;
    }
    if (ws.readyState === ws.CONNECTING) {
      const buffer = Buffer.from(payload);
      if (state.wsPendingBytes + buffer.byteLength > this.maxWsPendingBytes) {
        this.recordError("websocket pending message queue exceeded limit", {
          channelId: state.id,
          channelType: state.type,
          reason: "ws_pending_limit_exceeded",
        });
        this.abortChannel(state.id, "ws_pending_limit_exceeded");
        return;
      }
      state.wsPendingMessages.push({ binary, payload: buffer });
      state.wsPendingBytes += buffer.byteLength;
    }
  }

  private sendWsMessageToSocket(
    state: HostChannelState,
    ws: WebSocket,
    binary: boolean,
    payload: Buffer,
  ): void {
    if (state.disposed || ws.readyState !== ws.OPEN) return;
    try {
      ws.send(payload, { binary }, (error) => {
        if (!error) return;
        if (state.disposed || !this.channels.has(state.id)) return;
        this.recordError(`ws upstream send failed: ${error.message}`, {
          channelId: state.id,
          channelType: state.type,
          reason: "upstream_ws_error",
        });
        this.abortChannel(state.id, "upstream_ws_error");
      });
    } catch (error) {
      this.recordError(`ws upstream send failed: ${error instanceof Error ? error.message : String(error)}`, {
        channelId: state.id,
        channelType: state.type,
        reason: "upstream_ws_error",
      });
      this.abortChannel(state.id, "upstream_ws_error");
      return;
    }
    if (ws.bufferedAmount >= this.wsBackpressureHighWaterBytes) {
      this.pauseWsInboundCredit(state);
    }
  }

  private pauseWsInboundCredit(state: HostChannelState): void {
    if (state.creditPaused) return;
    state.creditPaused = true;
    if (state.creditTimer) return;
    state.creditTimer = setInterval(() => {
      if (state.disposed || !this.channels.has(state.id)) {
        if (state.creditTimer) clearInterval(state.creditTimer);
        state.creditTimer = undefined;
        return;
      }
      const ws = state.ws;
      const buffered =
        ws && ws.readyState === ws.OPEN ? ws.bufferedAmount : 0;
      if (!ws || ws.readyState !== ws.OPEN || buffered <= this.wsBackpressureLowWaterBytes) {
        if (state.creditTimer) clearInterval(state.creditTimer);
        state.creditTimer = undefined;
        if (state.creditPaused) {
          state.creditPaused = false;
          const held = state.heldCreditBytes;
          state.heldCreditBytes = 0;
          if (held > 0) this.grantCreditDirect(state.id, held);
        }
      }
    }, 10);
    state.creditTimer.unref?.();
  }

  private handleInboundWsCloseRecord(state: HostChannelState, payload: Uint8Array): void {
    const { code, reason } = decodeCloseRecord(payload);
    const ws = state.ws;
    state.hostClosing = true;
    if (ws) {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.close(code, reason);
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      } else if (ws.readyState === ws.CONNECTING) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    this.closeChannelGracefully(state);
  }

  // ---- Agent -------------------------------------------------------------

  private startAgentChannel(channel: ChannelSnapshot, metadata?: ChannelMetadata): void {
    const state = this.createState(channel, metadata);
    this.channels.set(channel.id, state);
    this.emitChannelOpen(state);
  }

  private processAgentRecords(
    state: HostChannelState,
    records: ChannelRecord[],
    inboundBytes: number,
  ): void {
    for (const record of records) {
      if (state.disposed || !this.channels.has(state.id)) return;
      if (record.kind === CHANNEL_RECORD_KIND.Text || record.kind === CHANNEL_RECORD_KIND.Binary) {
        const text = Buffer.from(record.payload).toString("utf8");
        let message: unknown;
        try {
          message = text.length > 0 ? (JSON.parse(text) as unknown) : {};
        } catch {
          if (record.kind === CHANNEL_RECORD_KIND.Binary) {
            message = {
              type: "binary",
              data: Buffer.from(record.payload).toString("base64"),
            };
          } else {
            message = { type: text.trim() === "ping" ? "ping" : "message", text };
          }
        }
        this.handleAgentMessage(state, message);
      } else if (
        record.kind === CHANNEL_RECORD_KIND.End ||
        record.kind === CHANNEL_RECORD_KIND.Close
      ) {
        this.closeChannelGracefully(state);
        if (state.disposed) return;
      } else {
        this.recordError(`unexpected agent record kind ${record.kind}`, {
          channelId: state.id,
          channelType: state.type,
          reason: "protocol_error",
        });
        this.abortChannel(state.id, "protocol_error");
        return;
      }
    }
    if (!state.disposed) this.releaseInboundCredit(state, inboundBytes);
  }

  private handleAgentMessage(state: HostChannelState, message: unknown): void {
    if (state.disposed || !this.channels.has(state.id)) return;
    this.stats.agentMessages += 1;
    this.emit({
      type: "agent-message",
      channelId: state.id,
      channelType: state.type,
      data: message,
    });

    const reply = (response: unknown): void => {
      if (state.disposed || !this.channels.has(state.id)) return;
      let json: string;
      try {
        json = JSON.stringify(response === undefined ? null : response) ?? "null";
      } catch {
        json = JSON.stringify({ type: "error", message: "unserializable response" });
      }
      this.sendRecordToChannel(state, encodeTextRecord(json));
    };

    const context: AgentMessageContext = {
      channelId: state.id,
      hostId: this.hostId,
      reply,
      close: (reason?: string) => {
        this.closeChannelGracefully(state, reason);
      },
    };

    const handler = this.agentHandler;
    if (handler) {
      let result: unknown;
      try {
        result = handler(message, context);
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        this.logger?.({
          event: "host.transport.agent.handler.error",
          hostId: this.hostId,
          channelId: state.id,
          message: messageText,
        });
        reply({ type: "error", message: messageText.slice(0, 300) });
        return;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        Promise.resolve(result).then(
          (resolved) => {
            if (resolved !== undefined) reply(resolved);
          },
          (error: unknown) => {
            const messageText = error instanceof Error ? error.message : String(error);
            this.logger?.({
              event: "host.transport.agent.handler.error",
              hostId: this.hostId,
              channelId: state.id,
              message: messageText,
            });
            reply({ type: "error", message: messageText.slice(0, 300) });
          },
        );
      } else if (result !== undefined) {
        reply(result);
      }
      return;
    }

    const type = isRecord(message) && typeof message.type === "string" ? message.type : "";
    if (type === "ping" || message === "ping") {
      reply({ type: "pong", hostId: this.hostId, ts: Date.now() });
    } else if (type === "hello") {
      reply({
        type: "hello-ack",
        hostId: this.hostId,
        capabilities: this.capabilities ?? null,
        ts: Date.now(),
      });
    } else {
      reply({ type: "echo", message });
    }
  }
}
