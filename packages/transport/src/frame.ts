/**
 * Binary frame codec for the multiplexed Gateway/Host/Client transport.
 *
 * Wire layout (20-byte fixed header, network byte order / big-endian):
 *
 * ```text
 * offset  size  field
 * 0       1     version (u8)
 * 1       1     type (u8)
 * 2       2     flags (u16)
 * 4       4     channelId (u32)
 * 8       4     seq (u32)
 * 12      4     ack (u32)
 * 16      4     payload length (u32)
 * 20      N     payload (UTF-8 / opaque bytes)
 * ```
 *
 * The codec intentionally works on plain `Uint8Array` + `DataView` only so it
 * can run in Node.js as well as browsers/workers. Node's `Buffer` is a
 * `Uint8Array` subclass and is accepted everywhere as input.
 */

/** Current transport protocol version. */
export const PROTOCOL_VERSION = 1;

/** Fixed size of the frame header in bytes. */
export const FRAME_HEADER_SIZE = 20;

/** Maximum payload carried by a single frame (64 KiB). */
export const MAX_FRAME_PAYLOAD_BYTES = 64 * 1024;

/** Frame type identifiers on the wire. */
export const FrameType = {
  HELLO: 1,
  WELCOME: 2,
  PING: 3,
  PONG: 4,
  OPEN: 5,
  OPEN_ACK: 6,
  DATA: 7,
  CREDIT: 8,
  CLOSE: 9,
  RESET: 10,
  CANCEL: 11,
  ERROR: 12,
} as const;

export type FrameType = (typeof FrameType)[keyof typeof FrameType];

/** Human readable names for frame types (used in diagnostics/errors). */
export const FRAME_TYPE_NAMES: Readonly<Record<FrameType, string>> = {
  [FrameType.HELLO]: "HELLO",
  [FrameType.WELCOME]: "WELCOME",
  [FrameType.PING]: "PING",
  [FrameType.PONG]: "PONG",
  [FrameType.OPEN]: "OPEN",
  [FrameType.OPEN_ACK]: "OPEN_ACK",
  [FrameType.DATA]: "DATA",
  [FrameType.CREDIT]: "CREDIT",
  [FrameType.CLOSE]: "CLOSE",
  [FrameType.RESET]: "RESET",
  [FrameType.CANCEL]: "CANCEL",
  [FrameType.ERROR]: "ERROR",
};

const KNOWN_FRAME_TYPES = new Set<number>(Object.values(FrameType));

/** Error codes raised by frame encoding/decoding and validation. */
export type TransportFrameErrorCode =
  | "FRAME_TOO_SHORT"
  | "TRUNCATED_PAYLOAD"
  | "LENGTH_MISMATCH"
  | "UNSUPPORTED_VERSION"
  | "UNKNOWN_FRAME_TYPE"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_FIELD"
  | "INVALID_INPUT"
  | "INVALID_CREDIT";

/** Typed error thrown for malformed, oversized or unsupported frames. */
export class TransportFrameError extends Error {
  readonly code: TransportFrameErrorCode;

  constructor(code: TransportFrameErrorCode, message: string) {
    super(message);
    this.name = "TransportFrameError";
    this.code = code;
  }
}

/** Fully materialized transport frame. */
export interface TransportFrame {
  version: number;
  type: FrameType;
  flags: number;
  channelId: number;
  seq: number;
  ack: number;
  payload: Uint8Array;
}

/**
 * Input accepted by {@link encodeFrame}. Omitted scalar fields default to
 * `PROTOCOL_VERSION`, `0` flags/seq/ack, channel `0` and an empty payload.
 */
export interface TransportFrameInput {
  type: FrameType;
  version?: number;
  flags?: number;
  channelId?: number;
  seq?: number;
  ack?: number;
  payload?: Uint8Array;
}

const EMPTY_PAYLOAD = new Uint8Array(0);

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

/** Returns true when `value` is a known frame type identifier. */
export function isFrameType(value: number): value is FrameType {
  return Number.isInteger(value) && KNOWN_FRAME_TYPES.has(value);
}

function assertUint(value: number, max: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new TransportFrameError(
      "INVALID_FIELD",
      `${field} must be an integer in 0..${max}, got ${String(value)}`,
    );
  }
}

/**
 * Validates every field of a materialized frame, throwing a
 * {@link TransportFrameError} when anything is out of bounds.
 */
export function validateFrame(frame: TransportFrame): void {
  if (!Number.isInteger(frame.version) || frame.version !== PROTOCOL_VERSION) {
    throw new TransportFrameError(
      "UNSUPPORTED_VERSION",
      `unsupported protocol version ${String(frame.version)} (expected ${PROTOCOL_VERSION})`,
    );
  }
  if (!isFrameType(frame.type)) {
    throw new TransportFrameError("UNKNOWN_FRAME_TYPE", `unknown frame type ${String(frame.type)}`);
  }
  assertUint(frame.flags, UINT16_MAX, "flags");
  assertUint(frame.channelId, UINT32_MAX, "channelId");
  assertUint(frame.seq, UINT32_MAX, "seq");
  assertUint(frame.ack, UINT32_MAX, "ack");
  if (!(frame.payload instanceof Uint8Array)) {
    throw new TransportFrameError("INVALID_FIELD", "payload must be a Uint8Array");
  }
  if (frame.payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new TransportFrameError(
      "PAYLOAD_TOO_LARGE",
      `payload of ${frame.payload.byteLength} bytes exceeds maximum ${MAX_FRAME_PAYLOAD_BYTES}`,
    );
  }
}

/**
 * Encodes a frame into a freshly allocated `Uint8Array`.
 * Throws {@link TransportFrameError} on invalid or oversized input.
 */
export function encodeFrame(frame: TransportFrameInput): Uint8Array {
  const version = frame.version ?? PROTOCOL_VERSION;
  const flags = frame.flags ?? 0;
  const channelId = frame.channelId ?? 0;
  const seq = frame.seq ?? 0;
  const ack = frame.ack ?? 0;
  const payload = frame.payload ?? EMPTY_PAYLOAD;

  const normalized: TransportFrame = {
    version,
    type: frame.type,
    flags,
    channelId,
    seq,
    ack,
    payload,
  };
  validateFrame(normalized);

  const payloadLength = payload.byteLength;
  const out = new Uint8Array(FRAME_HEADER_SIZE + payloadLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, version);
  view.setUint8(1, frame.type);
  view.setUint16(2, flags, false);
  view.setUint32(4, channelId, false);
  view.setUint32(8, seq, false);
  view.setUint32(12, ack, false);
  view.setUint32(16, payloadLength, false);
  if (payloadLength > 0) out.set(payload, FRAME_HEADER_SIZE);
  return out;
}

/**
 * Decodes a single binary frame. The returned payload is a detached copy, so
 * it is safe to keep after the input buffer is reused.
 *
 * Throws {@link TransportFrameError} for short, truncated, oversized,
 * trailing-data or unsupported frames.
 */
export function decodeFrame(input: Uint8Array): TransportFrame {
  if (!(input instanceof Uint8Array)) {
    throw new TransportFrameError("INVALID_INPUT", "frame input must be a Uint8Array");
  }
  if (input.byteLength < FRAME_HEADER_SIZE) {
    throw new TransportFrameError(
      "FRAME_TOO_SHORT",
      `frame of ${input.byteLength} bytes is shorter than header (${FRAME_HEADER_SIZE} bytes)`,
    );
  }

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const version = view.getUint8(0);
  if (version !== PROTOCOL_VERSION) {
    throw new TransportFrameError(
      "UNSUPPORTED_VERSION",
      `unsupported protocol version ${version} (expected ${PROTOCOL_VERSION})`,
    );
  }
  const typeByte = view.getUint8(1);
  if (!isFrameType(typeByte)) {
    throw new TransportFrameError("UNKNOWN_FRAME_TYPE", `unknown frame type ${typeByte}`);
  }
  const flags = view.getUint16(2, false);
  const channelId = view.getUint32(4, false);
  const seq = view.getUint32(8, false);
  const ack = view.getUint32(12, false);
  const payloadLength = view.getUint32(16, false);
  if (payloadLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new TransportFrameError(
      "PAYLOAD_TOO_LARGE",
      `declared payload of ${payloadLength} bytes exceeds maximum ${MAX_FRAME_PAYLOAD_BYTES}`,
    );
  }

  const expectedLength = FRAME_HEADER_SIZE + payloadLength;
  if (input.byteLength < expectedLength) {
    throw new TransportFrameError(
      "TRUNCATED_PAYLOAD",
      `frame declares ${payloadLength} payload bytes but only ${input.byteLength - FRAME_HEADER_SIZE} are present`,
    );
  }
  if (input.byteLength > expectedLength) {
    throw new TransportFrameError(
      "LENGTH_MISMATCH",
      `frame has ${input.byteLength - expectedLength} trailing bytes after payload`,
    );
  }

  const payload = new Uint8Array(payloadLength);
  if (payloadLength > 0) {
    payload.set(input.subarray(FRAME_HEADER_SIZE, expectedLength));
  }

  return {
    version,
    type: typeByte,
    flags,
    channelId,
    seq,
    ack,
    payload,
  };
}

/** Byte length of the CREDIT frame payload (incremental credit as u32 BE). */
export const CREDIT_PAYLOAD_SIZE = 4;

/** Encodes the incremental byte credit carried by a CREDIT frame. */
export function encodeCreditPayload(bytes: number): Uint8Array {
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > UINT32_MAX) {
    throw new TransportFrameError(
      "INVALID_CREDIT",
      `credit must be an integer in 0..${UINT32_MAX}, got ${String(bytes)}`,
    );
  }
  const out = new Uint8Array(CREDIT_PAYLOAD_SIZE);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, bytes, false);
  return out;
}

/** Decodes the incremental byte credit carried by a CREDIT frame. */
export function decodeCreditPayload(payload: Uint8Array): number {
  if (!(payload instanceof Uint8Array) || payload.byteLength !== CREDIT_PAYLOAD_SIZE) {
    throw new TransportFrameError(
      "INVALID_CREDIT",
      `CREDIT payload must be ${CREDIT_PAYLOAD_SIZE} bytes`,
    );
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return view.getUint32(0, false);
}
