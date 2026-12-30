import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type {
  CompletionRequest,
  Message,
  ProviderConfig,
  ProviderEvent,
  StopReason,
  Usage,
  VideoInput,
  VideoTransportKind,
} from "../types.ts";
import { normalizeUsage } from "../usage.ts";
import {
  buildToolNameAliases,
  OpenAICompatibleProvider,
  ProviderError,
} from "./openai-compatible.ts";

const DEFAULT_VIDEO_MAX_INLINE_BYTES = 20 * 1024 * 1024;
const GEMINI_FILE_TTL_MS = 47 * 3600_000;

interface GeminiFileRef {
  uri: string;
  mimeType: string;
  name?: string;
  expiresAt: number;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inline_data?: { mime_type: string; data: string };
  file_data?: { mime_type: string; file_uri: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

/** 进程内缓存：同一个视频资产/API 地址/key 不重复上传到 Gemini Files API。 */
const geminiFileCache = new Map<string, GeminiFileRef>();

function parseDataUrl(url: string): { mime: string; data: string } | null {
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/is.exec(url);
  if (!match) return null;
  return { mime: match[1] || "application/octet-stream", data: match[2] ?? "" };
}

async function readVideoBytes(
  video: VideoInput,
  maxBytes: number,
): Promise<{ data: Buffer; mime: string; name: string }> {
  const mime = video.mime || "video/mp4";
  if (video.url) {
    const parsed = parseDataUrl(video.url);
    if (parsed) {
      const data = Buffer.from(parsed.data, "base64");
      if (data.length > maxBytes) {
        throw new ProviderError(
          `视频 ${video.name ?? "video"} 超过当前模型上传上限 ${Math.round(maxBytes / (1024 * 1024))} MB`,
          413,
          false,
          "VIDEO_TOO_LARGE",
        );
      }
      return { data, mime: parsed.mime, name: video.name ?? "video.mp4" };
    }
  }
  if (!video.path) {
    throw new ProviderError("视频输入缺少本地路径或 URL", 422, false, "VIDEO_INPUT_INVALID");
  }
  const info = await stat(video.path).catch(() => null);
  if (!info?.isFile()) {
    throw new ProviderError(`视频文件不存在：${video.path}`, 422, false, "VIDEO_INPUT_NOT_FOUND");
  }
  if (info.size > maxBytes) {
    throw new ProviderError(
      `视频文件 ${video.name ?? video.path} 超过当前模型上传上限 ${Math.round(maxBytes / (1024 * 1024))} MB`,
      413,
      false,
      "VIDEO_TOO_LARGE",
    );
  }
  const data = await readFile(video.path);
  return { data, mime, name: video.name ?? video.path.split(/[\\/]/).pop() ?? "video.mp4" };
}

function geminiError(label: string, status: number, text: string): ProviderError {
  const lower = text.toLowerCase();
  if (status === 401 || status === 403) {
    return new ProviderError(`${label} 鉴权失败（${status}）：${text.slice(0, 300)}`, status, false, "AUTH_REQUIRED");
  }
  if (status === 429 || /rate limit|quota/i.test(lower)) {
    return new ProviderError(`${label} 限流（${status}）：${text.slice(0, 300)}`, status, true, "RATE_LIMITED");
  }
  if (status === 400 || status === 413 || status === 422) {
    return new ProviderError(`${label} 请求被拒绝（${status}）：${text.slice(0, 500)}`, status, false);
  }
  return new ProviderError(`${label} 请求失败（${status}）：${text.slice(0, 500)}`, status, status >= 500, undefined);
}

export class GoogleProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super({ ...config, supportsImages: config.supportsImages ?? true }, "google", "Gemini");
  }

  protected override resolvedVideoTransport(): Exclude<VideoTransportKind, "auto"> {
    const configured = this.config.videoTransport ?? "auto";
    if (configured !== "auto") return configured;
    return this.supportsVideo() ? "gemini-files" : "none";
  }

  /** Gemini OpenAI 兼容接口本身不支持原生视频，视频走下面的原生 Gemini REST 适配器。 */
  protected override supportsOpenAiVideoUrl(): boolean {
    return false;
  }

  private geminiApiBase(): string {
    const raw = this.config.baseUrl.replace(/\/+$/, "");
    let base = raw.replace(/\/openai$/i, "");
    if (!/\/v\d+(?:beta)?$/i.test(base)) base = `${base}/v1beta`;
    return base;
  }

  private geminiUploadBase(): string {
    try {
      const url = new URL(this.geminiApiBase());
      const marker = "/v1beta";
      const index = url.pathname.lastIndexOf(marker);
      const prefix = index >= 0 ? url.pathname.slice(0, index) : "";
      return `${url.origin}${prefix}/upload/v1beta/files`;
    } catch {
      return "https://generativelanguage.googleapis.com/upload/v1beta/files";
    }
  }

  private geminiHeaders(contentType?: string): Record<string, string> {
    return {
      ...(this.config.headers ?? {}),
      ...(contentType ? { "content-type": contentType } : {}),
      "x-goog-api-key": this.config.apiKey,
    };
  }

  private async geminiFetch(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    const response = await fetch(url, { ...init, signal });
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    throw geminiError("Gemini", response.status, text);
  }

  private async uploadGeminiFile(video: VideoInput, signal: AbortSignal): Promise<GeminiFileRef> {
    const maxBytes = this.config.videoMaxInlineBytes ?? DEFAULT_VIDEO_MAX_INLINE_BYTES;
    const apiBase = this.geminiApiBase();
    let contentKey = video.artifactId || video.url || "";
    if (!contentKey && video.path) {
      const info = await stat(video.path).catch(() => null);
      contentKey = `${video.path}:${info?.size ?? 0}:${info?.mtimeMs ?? 0}`;
    }
    const cacheKey =
      `${apiBase}|${createHash("sha256").update(this.config.apiKey).digest("hex").slice(0, 12)}|` +
      contentKey;
    const cached = geminiFileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached;

    const bytes = await readVideoBytes(video, maxBytes);
    const startResponse = await this.geminiFetch(
      `${this.geminiUploadBase()}`,
      {
        method: "POST",
        headers: {
          ...this.geminiHeaders("application/json"),
          "x-goog-upload-protocol": "resumable",
          "x-goog-upload-command": "start",
          "x-goog-upload-header-content-length": String(bytes.data.length),
          "x-goog-upload-header-content-type": bytes.mime,
        },
        body: JSON.stringify({ file: { display_name: bytes.name } }),
      },
      signal,
    );
    const uploadUrl =
      startResponse.headers.get("x-goog-upload-url") ??
      startResponse.headers.get("x-goog-upload-uri");
    if (!uploadUrl) {
      throw new ProviderError("Gemini Files API 未返回上传地址", 502, true);
    }
    const uploadResponse = await this.geminiFetch(
      uploadUrl,
      {
        method: "PUT",
        headers: {
          ...this.geminiHeaders(bytes.mime),
          "x-goog-upload-offset": "0",
          "x-goog-upload-command": "upload, finalize",
          "content-length": String(bytes.data.length),
        },
        body: new Uint8Array(bytes.data),
      },
      signal,
    );
    const uploaded = (await uploadResponse.json()) as {
      file?: { name?: string; uri?: string; state?: string; mimeType?: string };
    };
    const file = uploaded.file;
    if (!file?.uri) throw new ProviderError("Gemini Files API 上传响应缺少 file.uri", 502, true);
    let current = file;
    let attempts = 0;
    while (current.state && current.state !== "ACTIVE" && attempts < 60) {
      if (current.state === "FAILED") {
        throw new ProviderError("Gemini 视频文件处理失败", 422, false, "VIDEO_PROCESSING_FAILED");
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (signal.aborted) throw new ProviderError("Gemini 请求已被用户取消", 499, false, "ABORTED");
      const name = current.name;
      if (!name) break;
      const statusResponse = await this.geminiFetch(
        `${apiBase}/${name}`,
        { method: "GET", headers: this.geminiHeaders() },
        signal,
      );
      const polled = (await statusResponse.json()) as {
        name?: string;
        uri?: string;
        state?: string;
        mimeType?: string;
      };
      current = polled;
      attempts += 1;
    }
    if (current.state && current.state !== "ACTIVE") {
      throw new ProviderError("Gemini 视频文件处理超时", 504, true, "VIDEO_PROCESSING_TIMEOUT");
    }
    const ref: GeminiFileRef = {
      uri: current.uri ?? file.uri,
      mimeType: current.mimeType ?? bytes.mime,
      ...(current.name ? { name: current.name } : {}),
      expiresAt: Date.now() + GEMINI_FILE_TTL_MS,
    };
    geminiFileCache.set(cacheKey, ref);
    return ref;
  }

  private async toGeminiContents(
    messages: Message[],
    toolName: (name: string) => string,
    signal: AbortSignal,
  ): Promise<{ contents: GeminiContent[]; systemText: string }> {
    const systemParts: string[] = [];
    const contents: GeminiContent[] = [];
    const toolNames = new Map<string, string>();
    for (const message of messages) {
      if (message.role === "system") {
        if (message.content) systemParts.push(message.content);
        continue;
      }
      if (message.role === "tool") {
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: toolName(toolNames.get(message.toolCallId ?? "") ?? "tool"),
                response: { content: message.content },
              },
            },
          ],
        });
        continue;
      }
      if (message.role === "assistant") {
        const parts: GeminiPart[] = [];
        if (message.content) parts.push({ text: message.content });
        for (const call of message.toolCalls ?? []) {
          toolNames.set(call.id, call.name);
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(call.arguments || "{}") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            args = {};
          }
          parts.push({ functionCall: { name: toolName(call.name), args } });
        }
        if (parts.length > 0) contents.push({ role: "model", parts });
        continue;
      }

      const parts: GeminiPart[] = [];
      if (message.content) parts.push({ text: message.content });
      const notices: string[] = [];
      for (const image of message.images ?? []) {
        if (!this.supportsImages()) {
          notices.push("[图片附件未发送：当前模型条目没有开启图片输入。]");
          break;
        }
        const parsed = parseDataUrl(image.url);
        if (!parsed) {
          notices.push("[图片附件未发送：Gemini 原生视频模式只支持内联 data URL 图片。]");
          continue;
        }
        parts.push({ inline_data: { mime_type: parsed.mime, data: parsed.data } });
      }
      for (const video of message.videos ?? []) {
        if (!this.supportsVideo() || this.resolvedVideoTransport() === "none") {
          notices.push(
            "[视频附件未发送：当前模型条目没有开启视频输入。请到「设置 → 模型」勾选「支持视频输入」，或改用支持视频的模型。]",
          );
          break;
        }
        if (this.resolvedVideoTransport() !== "gemini-files") {
          notices.push("[视频附件未发送：Gemini 原生适配器当前只支持 gemini-files 传输。]");
          break;
        }
        const ref = await this.uploadGeminiFile(video, signal);
        parts.push({ file_data: { mime_type: ref.mimeType, file_uri: ref.uri } });
      }
      if (notices.length > 0) parts.push({ text: notices.join("\n") });
      if (parts.length === 0) parts.push({ text: message.content || "" });
      contents.push({ role: "user", parts });
    }
    return { contents, systemText: systemParts.join("\n\n") };
  }

  override async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const hasVideo = request.messages.some(
      (message) => message.role === "user" && Boolean(message.videos?.length),
    );
    const transport = this.resolvedVideoTransport();
    if (!hasVideo || !this.supportsVideo() || transport !== "gemini-files") {
      yield* super.complete(request);
      return;
    }
    yield* this.completeWithGeminiVideo(request);
  }

  private async *completeWithGeminiVideo(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const timeoutMs = this.config.timeoutMs ?? 120_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const forwardAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", forwardAbort, { once: true });
    const label = this.label;
    try {
      const toolAliases = buildToolNameAliases([
        ...request.tools.map((tool) => tool.name),
        ...request.messages.flatMap((message) => message.toolCalls?.map((call) => call.name) ?? []),
      ]);
      const { contents, systemText } = await this.toGeminiContents(
        request.messages,
        toolAliases.outbound,
        controller.signal,
      );
      const generationConfig: Record<string, unknown> = {};
      if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
      if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
      const body: Record<string, unknown> = {
        contents,
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
        ...(request.tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: request.tools.map((tool) => ({
                    name: toolAliases.outbound(tool.name),
                    description: tool.description,
                    parameters: tool.inputSchema,
                  })),
                },
              ],
            }
          : {}),
      };
      const endpoint =
        `${this.geminiApiBase()}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
      const response = await this.geminiFetch(
        endpoint,
        {
          method: "POST",
          headers: this.geminiHeaders("application/json"),
          body: JSON.stringify(body),
        },
        controller.signal,
      );
      if (!response.body) throw new ProviderError(`${label} response has no body`, 502, true);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const calls: Array<{ id: string; name: string; args: string }> = [];
      let usage: Usage | undefined;
      let finish: StopReason = "end";
      const emitChunk = function* (chunk: {
        candidates?: Array<{
          content?: { parts?: GeminiPart[] };
          finishReason?: string;
        }>;
        usageMetadata?: Record<string, unknown>;
        error?: { message?: string; status?: string; code?: number };
      }): Generator<ProviderEvent> {
        if (chunk.error) {
          throw new ProviderError(
            `${label}: ${chunk.error.message ?? chunk.error.status ?? "请求失败"}`,
            chunk.error.code ?? 400,
            false,
          );
        }
        if (chunk.usageMetadata) {
          const raw = chunk.usageMetadata;
          const inputTokens =
            typeof raw.promptTokenCount === "number" && Number.isFinite(raw.promptTokenCount)
              ? raw.promptTokenCount
              : 0;
          const outputTokens =
            typeof raw.candidatesTokenCount === "number" && Number.isFinite(raw.candidatesTokenCount)
              ? raw.candidatesTokenCount
              : 0;
          const cacheRead = raw.cachedContentTokenCount;
          const thoughtTokens =
            typeof raw.thoughtsTokenCount === "number" && Number.isFinite(raw.thoughtsTokenCount)
              ? raw.thoughtsTokenCount
              : 0;
          usage = normalizeUsage({
            inputTokens,
            outputTokens: outputTokens + thoughtTokens,
            ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
              ? { cacheReadTokens: cacheRead }
              : {}),
          });
        }
        const candidate = chunk.candidates?.[0];
        if (!candidate) return;
        for (const part of candidate.content?.parts ?? []) {
          if (part.thought && part.text) {
            yield { type: "thinking", delta: part.text };
            continue;
          }
          if (typeof part.text === "string" && part.text) {
            yield { type: "text", delta: part.text };
          }
          if (part.functionCall) {
            const name = part.functionCall.name;
            if (!name) continue;
            calls.push({
              id: `call_${randomUUID()}`,
              name,
              args: JSON.stringify(part.functionCall.args ?? {}),
            });
          }
        }
        const reason = candidate.finishReason;
        if (reason === "MAX_TOKENS") finish = "length";
        else if (reason === "STOP" && calls.length === 0) finish = "end";
        else if (
          reason === "SAFETY" ||
          reason === "RECITATION" ||
          reason === "BLOCKLIST" ||
          reason === "PROHIBITED_CONTENT"
        ) {
          finish = "error";
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          for (const rawLine of block.split("\n")) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            let json: unknown;
            try {
              json = JSON.parse(data);
            } catch {
              continue;
            }
            if (!json || typeof json !== "object") continue;
            yield* emitChunk(json as Parameters<typeof emitChunk>[0]);
          }
        }
      }
      for (const call of calls) {
        yield {
          type: "tool_call",
          call: {
            id: call.id,
            name: toolAliases.inbound(call.name),
            arguments: call.args || "{}",
          },
        };
      }
      if (usage) yield { type: "usage", usage };
      yield { type: "done", stopReason: calls.length > 0 ? "tool_use" : finish };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (controller.signal.aborted) {
        if (request.signal?.aborted) {
          throw new ProviderError(`${label} 请求已被用户取消`, 499, false, "ABORTED");
        }
        throw new ProviderError(`${label} 请求超时（${Math.round(timeoutMs / 1000)}s）`, 504, false);
      }
      throw new ProviderError(
        error instanceof Error ? error.message : `${label} request failed`,
        500,
        true,
      );
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", forwardAbort);
    }
  }
}
