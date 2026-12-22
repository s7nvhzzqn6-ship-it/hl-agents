/** OpenAI 兼容语音 HTTP 客户端：STT（/audio/transcriptions）与 TTS（/audio/speech，流式优先）。 */
import { Buffer } from "node:buffer";
import { mimeForAudioFormat } from "./text.ts";

export class VoiceHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(message: string, status: number, retryable = false) {
    super(message);
    this.name = "VoiceHttpError";
    this.status = status;
    this.retryable = retryable;
  }
}

export interface VoiceAudioFormatName {
  format: string;
}

export interface AudioChunk {
  data: Uint8Array;
  mime: string;
  format: string;
  sampleRate?: number;
  /** 该合成段（一句话）的最后一个块 */
  final: boolean;
  /** 实际使用的上游模式：sse / audio-stream / full */
  mode?: "sse" | "audio-stream" | "full";
}

export interface TranscribeOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  audio: Uint8Array;
  filename?: string;
  mime?: string;
  language?: string;
  prompt?: string;
  path?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SynthesizeOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  input: string;
  voice: string;
  format?: string;
  speed?: number;
  sampleRate?: number;
  path?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 是否优先尝试真流式（SSE / audio 分块响应体） */
  stream?: boolean;
}

export interface SynthesizeResult {
  audio: Uint8Array;
  mime: string;
  format: string;
}

function trimBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function endpoint(baseUrl: string, path: string, defaultPath: string): string {
  const base = trimBase(baseUrl);
  if (!base) throw new VoiceHttpError("voice service baseUrl is not configured", 400);
  const suffix = path.trim() ? path.trim() : defaultPath;
  if (/^https?:\/\//i.test(suffix)) return suffix;
  return base + (suffix.startsWith("/") ? suffix : "/" + suffix);
}

function authHeaders(apiKey?: string): Record<string, string> {
  const key = apiKey?.trim();
  return key ? { authorization: `Bearer ${key}` } : {};
}

function safeErrorText(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > 300 ? trimmed.slice(0, 300) + "…" : trimmed || "voice upstream error";
}

function maybeTimeoutSignal(signal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  if (!timeoutMs || timeoutMs <= 0) return signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

function wrapAbort(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) {
    const abortError = new Error("voice request aborted");
    abortError.name = "AbortError";
    throw abortError;
  }
  throw error;
}

function readUpstreamError(response: Response): Promise<string> {
  return response
    .text()
    .then((text) => safeErrorText(text))
    .catch(() => `HTTP ${response.status}`);
}

/** 语音转写：multipart 调用 /audio/transcriptions，返回文本。 */
export async function transcribeAudio(options: TranscribeOptions): Promise<string> {
  const url = endpoint(options.baseUrl, options.path ?? "", "/audio/transcriptions");
  const form = new FormData();
  const bytes = new Uint8Array(options.audio);
  const filename = options.filename ?? "audio.wav";
  const mime = options.mime ?? "audio/wav";
  form.append("file", new Blob([bytes], { type: mime }), filename);
  form.append("model", options.model);
  if (options.language) form.append("language", options.language);
  if (options.prompt) form.append("prompt", options.prompt);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: authHeaders(options.apiKey),
      body: form,
      signal: maybeTimeoutSignal(options.signal, options.timeoutMs ?? 60_000),
    });
  } catch (error) {
    wrapAbort(error, options.signal);
  }
  if (!response.ok) {
    const detail = await readUpstreamError(response);
    throw new VoiceHttpError(detail, response.status, response.status === 429 || response.status >= 500);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const body = (await response.json()) as { text?: unknown };
    return typeof body.text === "string" ? body.text.trim() : "";
  }
  return (await response.text()).trim();
}

function speechBody(
  options: SynthesizeOptions,
  streamFormat?: "sse" | "audio",
): Record<string, unknown> {
  const format = options.format ?? "pcm";
  const body: Record<string, unknown> = {
    model: options.model,
    input: options.input,
    voice: options.voice,
    response_format: format,
  };
  if (options.speed !== undefined && options.speed !== 1) body.speed = options.speed;
  if (streamFormat) body.stream_format = streamFormat;
  return body;
}

function sampleRateOf(options: SynthesizeOptions): number | undefined {
  if ((options.format ?? "pcm") !== "pcm") return undefined;
  return options.sampleRate ?? 24000;
}

async function postSpeech(
  url: string,
  options: SynthesizeOptions,
  streamFormat?: "sse" | "audio",
): Promise<Response> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...authHeaders(options.apiKey),
    },
    body: JSON.stringify(speechBody(options, streamFormat)),
    signal: maybeTimeoutSignal(options.signal, options.timeoutMs ?? 120_000),
  });
  if (!response.ok) {
    const detail = await readUpstreamError(response);
    throw new VoiceHttpError(detail, response.status, response.status === 429 || response.status >= 500);
  }
  return response;
}

/** 整段合成：JSON 调用 /audio/speech，返回完整音频字节。 */
export async function synthesizeAudio(options: SynthesizeOptions): Promise<SynthesizeResult> {
  const url = endpoint(options.baseUrl, options.path ?? "", "/audio/speech");
  const format = options.format ?? "pcm";
  let response: Response;
  try {
    response = await postSpeech(url, options);
  } catch (error) {
    wrapAbort(error, options.signal);
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  return {
    audio,
    format,
    mime: response.headers.get("content-type") ?? mimeForAudioFormat(format),
  };
}

function decodeBase64Audio(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

/** 解析 SSE 音频流：每行 `data: {...}`，识别 speech.audio.delta / speech.audio.done。 */
async function* parseSseAudio(
  response: Response,
  options: SynthesizeOptions,
): AsyncGenerator<AudioChunk> {
  const format = options.format ?? "pcm";
  const mime = mimeForAudioFormat(format);
  const sampleRate = sampleRateOf(options);
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let sawAudio = false;
  try {
    for (;;) {
      if (options.signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        wrapAbort(new Error("aborted"), options.signal);
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line || line.startsWith(":") || !line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = typeof event.type === "string" ? event.type : "";
        if (type === "speech.audio.done" || type === "response.audio.done") {
          yield {
            data: new Uint8Array(0),
            mime,
            format,
            sampleRate,
            final: true,
            mode: "sse",
          };
          return;
        }
        if (type && !type.includes("audio") && !type.includes("delta")) continue;
        const encoded =
          typeof event.audio === "string"
            ? event.audio
            : typeof event.delta === "string"
              ? event.delta
              : typeof event.data === "string"
                ? event.data
                : undefined;
        if (!encoded) continue;
        const data = decodeBase64Audio(encoded);
        if (data.length === 0) continue;
        sawAudio = true;
        yield {
          data,
          mime,
          format,
          sampleRate,
          final: false,
          mode: "sse",
        };
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  if (sawAudio) {
    yield { data: new Uint8Array(0), mime, format, sampleRate, final: true, mode: "sse" };
  }
}

/** 分块响应体直通（stream_format: "audio"）。 */
async function* passAudioBody(
  response: Response,
  options: SynthesizeOptions,
): AsyncGenerator<AudioChunk> {
  const format = options.format ?? "pcm";
  const mime = response.headers.get("content-type") ?? mimeForAudioFormat(format);
  const sampleRate = sampleRateOf(options);
  const reader = response.body?.getReader();
  if (!reader) return;
  let any = false;
  try {
    for (;;) {
      if (options.signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        wrapAbort(new Error("aborted"), options.signal);
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      any = true;
      yield { data: new Uint8Array(value), mime, format, sampleRate, final: false, mode: "audio-stream" };
    }
  } finally {
    reader.releaseLock?.();
  }
  if (any) {
    yield { data: new Uint8Array(0), mime, format, sampleRate, final: true, mode: "audio-stream" };
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * 流式合成：按优先级自动探测
 * 1. `stream_format: "sse"`，解析 speech.audio.delta（推荐 PCM）；
 * 2. `stream_format: "audio"`，逐块直通响应体；
 * 3. 普通整段响应（回退）。
 * 取消时立即停止迭代并中止上游请求。
 */
export async function* synthesizeStream(
  options: SynthesizeOptions,
  signal?: AbortSignal,
): AsyncGenerator<AudioChunk> {
  const opts: SynthesizeOptions = { ...options, ...(signal ? { signal } : {}) };
  const url = endpoint(opts.baseUrl, opts.path ?? "", "/audio/speech");
  const format = opts.format ?? "pcm";
  const mime = mimeForAudioFormat(format);
  const sampleRate = sampleRateOf(opts);
  const streaming = opts.stream !== false;

  if (streaming) {
    // 1. SSE
    try {
      const response = await postSpeech(url, opts, "sse");
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        let saw = false;
        let pendingFinal: AudioChunk | null = null;
        for await (const chunk of parseSseAudio(response, opts)) {
          if (chunk.final) {
            pendingFinal = chunk;
            continue;
          }
          saw = true;
          yield chunk;
        }
        if (saw) {
          yield pendingFinal ?? {
            data: new Uint8Array(0),
            mime,
            format,
            sampleRate,
            final: true,
            mode: "sse",
          };
          return;
        }
      }
    } catch (error) {
      if (isAbortError(error) || opts.signal?.aborted) throw error;
      // 非 2xx/参数不支持：走后续回退
    }

    // 2. audio chunked
    try {
      const response = await postSpeech(url, opts, "audio");
      const contentType = response.headers.get("content-type") ?? "";
      // 有的兼容服务忽略 stream_format，直接返回 JSON（可能是 base64 或错误）
      if (!contentType.includes("application/json")) {
        let saw = false;
        for await (const chunk of passAudioBody(response, opts)) {
          if (!chunk.final) saw = true;
          yield chunk;
        }
        if (saw) return;
      }
    } catch (error) {
      if (isAbortError(error) || opts.signal?.aborted) throw error;
    }
  }

  // 3. 普通整段响应
  let response: Response;
  try {
    response = await postSpeech(url, opts);
  } catch (error) {
    wrapAbort(error, opts.signal);
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  yield {
    data: audio,
    mime: response.headers.get("content-type") ?? mime,
    format,
    sampleRate,
    final: true,
    mode: "full",
  };
}
