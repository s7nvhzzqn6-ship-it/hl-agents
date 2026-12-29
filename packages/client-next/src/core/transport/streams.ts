/** Browser-safe stream/SSE utilities shared by transport adapters. */
import { createAbortError } from "./types.ts";
import type { SseEvent } from "./types.ts";

export type SseChunk = string | Uint8Array;

export type SseInput =
  | string
  | ReadableStream<Uint8Array>
  | AsyncIterable<SseChunk>
  | Iterable<SseChunk>;

export interface SseParseOptions {
  signal?: AbortSignal;
  /** Initial Last-Event-ID used for events that do not carry their own `id:` field. */
  lastEventId?: string;
  onRetry?: (retryMs: number) => void;
  onComment?: (comment: string) => void;
  /** Emit a pending event when the stream ends without a trailing blank line. Defaults to true. */
  emitTrailingEvent?: boolean;
}

function isReadableStream<T>(value: unknown): value is ReadableStream<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<T>).getReader === "function"
  );
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AsyncIterable<T>)[Symbol.asyncIterator] === "function"
  );
}

async function* toChunkIterable(source: SseInput): AsyncGenerator<SseChunk, void, void> {
  if (typeof source === "string") {
    yield source;
    return;
  }
  if (isReadableStream<Uint8Array>(source)) {
    const reader = source.getReader();
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        yield result.value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (isAsyncIterable<SseChunk>(source)) {
    for await (const chunk of source) yield chunk;
    return;
  }
  for (const chunk of source as Iterable<SseChunk>) yield chunk;
}

/**
 * Parse a text/event-stream source into SseEvent objects.
 * Handles CRLF/LF/CR line endings, multi-line `data:` fields, comments, `id:`, `event:` and `retry:`.
 */
export async function* sseParse(
  source: SseInput,
  options: SseParseOptions = {},
): AsyncGenerator<SseEvent, void, void> {
  const decoder = new TextDecoder();
  const signal = options.signal;
  const emitTrailing = options.emitTrailingEvent ?? true;

  let buffer = "";
  let dataLines: string[] = [];
  let eventType: string | undefined;
  let eventId: string | undefined;
  let retryValue: number | undefined;
  let lastEventId = options.lastEventId;

  const dispatch = (): SseEvent | null => {
    if (dataLines.length === 0) {
      eventType = undefined;
      eventId = undefined;
      retryValue = undefined;
      return null;
    }
    const event: SseEvent = { data: dataLines.join("\n") };
    const id = eventId ?? lastEventId;
    if (id !== undefined) event.id = id;
    if (eventType !== undefined) event.event = eventType;
    if (retryValue !== undefined) event.retry = retryValue;
    dataLines = [];
    eventType = undefined;
    eventId = undefined;
    retryValue = undefined;
    return event;
  };

  const handleLine = (line: string): SseEvent | null => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) {
      options.onComment?.(line.slice(1));
      return null;
    }
    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }
    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventType = value;
        break;
      case "id":
        if (!value.includes("\0")) {
          eventId = value;
          lastEventId = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          const parsed = Number(value);
          retryValue = parsed;
          options.onRetry?.(parsed);
        }
        break;
      default:
        break;
    }
    return null;
  };

  const extractLines = (flush: boolean): string[] => {
    const lines: string[] = [];
    while (true) {
      let index = -1;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === "\n" || ch === "\r") {
          index = i;
          break;
        }
      }
      if (index === -1) {
        if (flush && buffer.length > 0) {
          lines.push(buffer);
          buffer = "";
        }
        return lines;
      }
      const line = buffer.slice(0, index);
      let next = index + 1;
      if (buffer[index] === "\r") {
        if (next < buffer.length) {
          if (buffer[next] === "\n") next++;
        } else if (!flush) {
          // A trailing CR may be the first half of a CRLF split across chunks.
          return lines;
        }
      }
      buffer = buffer.slice(next);
      lines.push(line);
    }
  };

  for await (const chunk of toChunkIterable(source)) {
    if (signal?.aborted) {
      throw createAbortError("SSE parse aborted", signal.reason);
    }
    if (typeof chunk === "string") {
      buffer += chunk;
    } else {
      buffer += decoder.decode(chunk, { stream: true });
    }
    for (const line of extractLines(false)) {
      const event = handleLine(line);
      if (event) yield event;
    }
  }

  if (signal?.aborted) {
    throw createAbortError("SSE parse aborted", signal.reason);
  }
  const decodedTail = decoder.decode();
  if (decodedTail) buffer += decodedTail;
  for (const line of extractLines(true)) {
    const event = handleLine(line);
    if (event) yield event;
  }
  if (emitTrailing) {
    const trailing = dispatch();
    if (trailing) yield trailing;
  }
}

export type ReadableSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>
  | Uint8Array
  | string;

export function readableToStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
export function readableToStream(
  source: string | Uint8Array | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): ReadableStream<Uint8Array>;
export function readableToStream(source: ReadableSource): ReadableStream<Uint8Array> {
  if (isReadableStream<Uint8Array>(source)) return source;
  const encoder = new TextEncoder();
  let iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array>;
  if (typeof source === "string") {
    iterator = [encoder.encode(source)][Symbol.iterator]();
  } else if (source instanceof Uint8Array) {
    iterator = [source][Symbol.iterator]();
  } else if (isAsyncIterable<Uint8Array>(source)) {
    iterator = source[Symbol.asyncIterator]();
  } else {
    iterator = (source as Iterable<Uint8Array>)[Symbol.iterator]();
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next();
        if (result.done) {
          controller.close();
          return;
        }
        const value = result.value;
        controller.enqueue(value instanceof Uint8Array ? value : encoder.encode(String(value)));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      if (typeof iterator.return === "function") {
        try {
          await iterator.return(reason);
        } catch {
          // ignore cancellation errors from source iterators
        }
      }
    },
  });
}

export function streamToAsyncIterable<T>(stream: ReadableStream<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const reader = stream.getReader();
      let finished = false;
      return {
        async next(): Promise<IteratorResult<T>> {
          if (finished) return { done: true, value: undefined };
          try {
            const result = await reader.read();
            if (result.done) {
              finished = true;
              try {
                reader.releaseLock();
              } catch {
                // ignore
              }
              return { done: true, value: undefined };
            }
            return { done: false, value: result.value };
          } catch (error) {
            finished = true;
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
            throw error;
          }
        },
        async return(): Promise<IteratorResult<T>> {
          if (!finished) {
            finished = true;
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
          return { done: true, value: undefined };
        },
        async throw(error?: unknown): Promise<IteratorResult<T>> {
          if (!finished) {
            finished = true;
            try {
              await reader.cancel(error);
            } catch {
              // ignore
            }
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
          throw error;
        },
      };
    },
  };
}

export interface MergedAbort {
  readonly signal: AbortSignal;
  cleanup(): void;
  dispose(): void;
}

/** Combine multiple AbortSignals into one controller. Call cleanup() to detach listeners. */
export function mergeAbort(...signals: Array<AbortSignal | null | undefined>): MergedAbort {
  const controller = new AbortController();
  const valid = signals.filter((signal): signal is AbortSignal => signal != null);
  const bindings: Array<{ signal: AbortSignal; listener: () => void }> = [];
  let cleared = false;

  const cleanup = (): void => {
    if (cleared) return;
    cleared = true;
    for (const binding of bindings) {
      binding.signal.removeEventListener("abort", binding.listener);
    }
    bindings.length = 0;
  };

  const abortFrom = (signal: AbortSignal): void => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
    cleanup();
  };

  const alreadyAborted = valid.find((signal) => signal.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    cleared = true;
  } else {
    for (const signal of valid) {
      const listener = () => abortFrom(signal);
      signal.addEventListener("abort", listener, { once: true });
      bindings.push({ signal, listener });
    }
  }

  return {
    signal: controller.signal,
    cleanup,
    dispose: cleanup,
  };
}
