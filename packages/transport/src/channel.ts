/**
 * Channel model, priority classes and flow-control constants shared by the
 * multiplexer and its callers (Gateway Relay / Host / Client).
 */

import { TransportFrameError } from "./frame.ts";

/** Logical stream type multiplexed over a transport connection. */
export const ChannelType = {
  Control: "control",
  Agent: "agent",
  Http: "http",
  Sse: "sse",
  Ws: "ws",
  Bulk: "bulk",
} as const;

export type ChannelType = (typeof ChannelType)[keyof typeof ChannelType];

/**
 * Priority class assigned to a channel type.
 *
 * `control` (control + agent) > `interactive` (ws) > `stream` (sse/http) > `bulk`.
 */
export const ChannelPriority = {
  Control: "control",
  Interactive: "interactive",
  Stream: "stream",
  Bulk: "bulk",
} as const;

export type ChannelPriority = (typeof ChannelPriority)[keyof typeof ChannelPriority];

/** Lifecycle state of a channel. */
export type ChannelState = "opening" | "open" | "closed" | "reset" | "canceled";

/** Optional JSON-serializable metadata attached when a channel is opened. */
export type ChannelMetadata = Record<string, unknown>;

/** All supported channel types. */
export const CHANNEL_TYPES: readonly ChannelType[] = [
  ChannelType.Control,
  ChannelType.Agent,
  ChannelType.Http,
  ChannelType.Sse,
  ChannelType.Ws,
  ChannelType.Bulk,
];

const CHANNEL_TYPE_SET = new Set<string>(CHANNEL_TYPES);

/** Type guard for wire/JSON supplied channel types. */
export function isChannelType(value: unknown): value is ChannelType {
  return typeof value === "string" && CHANNEL_TYPE_SET.has(value);
}

/** Mapping from channel type to its scheduling priority class. */
export const CHANNEL_PRIORITY: Readonly<Record<ChannelType, ChannelPriority>> = {
  control: ChannelPriority.Control,
  agent: ChannelPriority.Control,
  ws: ChannelPriority.Interactive,
  sse: ChannelPriority.Stream,
  http: ChannelPriority.Stream,
  bulk: ChannelPriority.Bulk,
};

/** Lower rank means scheduled earlier. */
export const CHANNEL_PRIORITY_RANK: Readonly<Record<ChannelPriority, number>> = {
  control: 0,
  interactive: 1,
  stream: 2,
  bulk: 3,
};

/** Priority classes ordered from highest to lowest. */
export const CHANNEL_PRIORITY_ORDER: readonly ChannelPriority[] = [
  ChannelPriority.Control,
  ChannelPriority.Interactive,
  ChannelPriority.Stream,
  ChannelPriority.Bulk,
];

/** Returns the priority class for a channel type. */
export function channelPriority(type: ChannelType): ChannelPriority {
  return CHANNEL_PRIORITY[type];
}

/** Returns the numeric scheduling rank (0 = highest) for a channel type. */
export function channelPriorityRank(type: ChannelType): number {
  return CHANNEL_PRIORITY_RANK[CHANNEL_PRIORITY[type]];
}

/** Reserved channel id used by the implicit control channel. */
export const CONTROL_CHANNEL_ID = 0;

/** Per-channel flow-control window advertised when a channel opens (1 MiB). */
export const TRANSPORT_INITIAL_WINDOW_BYTES = 1024 * 1024;

/** Hard cap for a channel's send/receive window (8 MiB). */
export const TRANSPORT_MAX_WINDOW_BYTES = 8 * 1024 * 1024;

/** Maximum DATA payload emitted in one frame (16 KiB). */
export const TRANSPORT_MAX_CHUNK_BYTES = 16 * 1024;

/** Per-channel queued outbound byte limit (8 MiB). */
export const TRANSPORT_MAX_QUEUE_BYTES = 8 * 1024 * 1024;

/** Default maximum number of concurrent non-control channels. */
export const TRANSPORT_DEFAULT_MAX_CHANNELS = 256;

/** Read-only view of a channel exposed to callers and events. */
export interface ChannelSnapshot {
  readonly id: number;
  readonly type: ChannelType;
  readonly priority: ChannelPriority;
  readonly state: ChannelState;
  /** True when this mux allocated the channel id (local initiator). */
  readonly local: boolean;
  readonly sendWindow: number;
  readonly receiveWindow: number;
  readonly queuedBytes: number;
  readonly metadata?: ChannelMetadata;
}

/** Payload structure of an OPEN frame (UTF-8 JSON). */
export interface ChannelOpenPayload {
  type: ChannelType;
  metadata?: ChannelMetadata;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Encodes the OPEN frame payload (`{ type, metadata? }`) as UTF-8 JSON.
 * Throws {@link TransportFrameError} on invalid input.
 */
export function encodeOpenPayload(type: ChannelType, metadata?: ChannelMetadata): Uint8Array {
  if (!isChannelType(type)) {
    throw new TransportFrameError("INVALID_FIELD", `unknown channel type ${String(type)}`);
  }
  let value: ChannelOpenPayload;
  if (metadata === undefined) {
    value = { type };
  } else {
    if (!isPlainObject(metadata)) {
      throw new TransportFrameError("INVALID_FIELD", "channel metadata must be a plain object");
    }
    value = { type, metadata };
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new TransportFrameError(
      "INVALID_FIELD",
      `channel metadata is not JSON serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return encoder.encode(json);
}

/**
 * Decodes and validates an OPEN frame payload.
 * Throws {@link TransportFrameError} when malformed.
 */
export function decodeOpenPayload(payload: Uint8Array): ChannelOpenPayload {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0) {
    throw new TransportFrameError("INVALID_FIELD", "OPEN payload must not be empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payload));
  } catch {
    throw new TransportFrameError("INVALID_FIELD", "OPEN payload is not valid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new TransportFrameError("INVALID_FIELD", "OPEN payload must be a JSON object");
  }
  const type = parsed.type;
  if (!isChannelType(type)) {
    throw new TransportFrameError("INVALID_FIELD", `unknown channel type ${String(type)}`);
  }
  const metadata = parsed.metadata;
  if (metadata === undefined) return { type };
  if (!isPlainObject(metadata)) {
    throw new TransportFrameError("INVALID_FIELD", "channel metadata must be a JSON object");
  }
  return { type, metadata };
}
