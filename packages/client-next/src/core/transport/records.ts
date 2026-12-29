/**
 * Browser-safe channel record framing shared with the Host transport v2
 * implementation (`packages/host/src/transport/host-transport.ts`).
 *
 * Every mux DATA stream is a sequence of records with a 5-byte header:
 *
 * ```text
 * [kind: u8][payloadLength: u32 BE][payload bytes]
 * ```
 *
 * Kinds:
 *   1 TEXT     UTF-8 text message (ws text / agent JSON)
 *   2 BINARY   opaque bytes (http/sse body chunks, ws binary, agent binary)
 *   3 END      half-close request body (http/sse)
 *   4 CLOSE    JSON `{ code, reason }` close notification (ws)
 *   5 RESPONSE JSON `{ status, headers }` HTTP/SSE response head
 *
 * Records may be split across multiple mux DATA frames and multiple records
 * may arrive in one DATA frame; {@link ChannelRecordDecoder} incrementally
 * reassembles both cases. Only plain `Uint8Array`/`DataView`/`TextEncoder`/
 * `TextDecoder` are used (no Node.js imports).
 */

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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isChannelRecordKind(value: number): value is ChannelRecordKind {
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
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(1, payload.byteLength, false);
  if (payload.byteLength > 0) out.set(payload, CHANNEL_RECORD_HEADER_BYTES);
  return out;
}

export function encodeTextRecord(text: string): Uint8Array {
  return encodeChannelRecord(CHANNEL_RECORD_KIND.Text, encoder.encode(text));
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
  const record: ChannelCloseRecord = { code, reason };
  return encodeChannelRecord(CHANNEL_RECORD_KIND.Close, encoder.encode(JSON.stringify(record)));
}

export function encodeResponseRecord(
  status: number,
  headers: Record<string, string | string[]>,
): Uint8Array {
  return encodeChannelRecord(
    CHANNEL_RECORD_KIND.Response,
    encoder.encode(JSON.stringify({ status, headers })),
  );
}

export function decodeCloseRecord(payload: Uint8Array): ChannelCloseRecord {
  try {
    const parsed = JSON.parse(decoder.decode(payload)) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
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

export interface DecodedResponseRecord {
  status: number;
  headers: Record<string, string | string[]>;
}

export function decodeResponseRecord(payload: Uint8Array): DecodedResponseRecord {
  try {
    const parsed = JSON.parse(decoder.decode(payload)) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const status =
        typeof record.status === "number" &&
        Number.isInteger(record.status) &&
        record.status >= 100 &&
        record.status <= 999
          ? record.status
          : 502;
      const headers: Record<string, string | string[]> = {};
      if (
        record.headers !== null &&
        typeof record.headers === "object" &&
        !Array.isArray(record.headers)
      ) {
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

/**
 * Incremental decoder for channel records carried across mux DATA frames.
 * Accepts arbitrary chunk boundaries and returns every complete record found.
 */
export class ChannelRecordDecoder {
  private readonly chunks: Uint8Array[] = [];
  private headOffset = 0;
  private bufferedBytes = 0;
  private readonly maxRecordBytes: number;

  constructor(maxRecordBytes: number = DEFAULT_MAX_RECORD_BYTES) {
    if (!Number.isInteger(maxRecordBytes) || maxRecordBytes <= 0) {
      throw new ChannelRecordError(
        "INVALID_RECORD",
        `maxRecordBytes must be a positive integer, got ${String(maxRecordBytes)}`,
      );
    }
    this.maxRecordBytes = maxRecordBytes;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  reset(): void {
    this.chunks.length = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  push(chunk: Uint8Array): ChannelRecord[] {
    if (chunk.byteLength > 0) {
      this.chunks.push(chunk.slice());
      this.bufferedBytes += chunk.byteLength;
    }
    const records: ChannelRecord[] = [];
    while (this.bufferedBytes >= CHANNEL_RECORD_HEADER_BYTES) {
      const header = this.peekHeader();
      const kindByte = header[0] ?? 0;
      if (!isChannelRecordKind(kindByte)) {
        throw new ChannelRecordError(
          "UNKNOWN_RECORD_KIND",
          `unknown channel record kind ${String(kindByte)}`,
        );
      }
      const length = new DataView(
        header.buffer,
        header.byteOffset,
        header.byteLength,
      ).getUint32(1, false);
      if (length > this.maxRecordBytes) {
        throw new ChannelRecordError(
          "RECORD_TOO_LARGE",
          `channel record of ${length} bytes exceeds limit of ${this.maxRecordBytes} bytes`,
        );
      }
      if (this.bufferedBytes < CHANNEL_RECORD_HEADER_BYTES + length) break;
      this.consume(CHANNEL_RECORD_HEADER_BYTES);
      const payload = this.consume(length);
      records.push({ kind: kindByte, payload });
    }
    return records;
  }

  private peekHeader(): Uint8Array {
    const out = new Uint8Array(CHANNEL_RECORD_HEADER_BYTES);
    let filled = 0;
    let chunkIndex = 0;
    let offset = this.headOffset;
    while (filled < CHANNEL_RECORD_HEADER_BYTES) {
      const chunk = this.chunks[chunkIndex];
      if (!chunk) break;
      const take = Math.min(CHANNEL_RECORD_HEADER_BYTES - filled, chunk.byteLength - offset);
      out.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      chunkIndex += 1;
      offset = 0;
    }
    return out;
  }

  private consume(n: number): Uint8Array {
    const out = new Uint8Array(n);
    if (n <= 0) return out;
    let written = 0;
    while (written < n) {
      const chunk = this.chunks[0];
      if (!chunk) break;
      const available = chunk.byteLength - this.headOffset;
      const take = Math.min(n - written, available);
      out.set(chunk.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.bufferedBytes -= take;
      if (this.headOffset >= chunk.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }
}
