/** OpenAI Realtime 兼容协议：会话配置、URL 推导与事件映射（纯逻辑，Socket 连接在 Host）。 */
import { Buffer } from "node:buffer";

export interface RealtimeToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface RealtimeSessionConfig {
  instructions: string;
  voice: string;
  model: string;
  inputSampleRate: number;
  outputSampleRate: number;
  /** server_vad / semantic_vad / null（关闭服务端 VAD） */
  turnDetection: "server_vad" | "semantic_vad" | null;
  silenceDurationMs?: number;
  threshold?: number;
  transcriptionModel?: string;
  language?: string;
  tools?: RealtimeToolDefinition[];
}

export function buildRealtimeSessionUpdate(config: RealtimeSessionConfig): Record<string, unknown> {
  const session: Record<string, unknown> = {
    modalities: ["audio", "text"],
    instructions: config.instructions,
    voice: config.voice,
    input_audio_format: "pcm16",
    output_audio_format: "pcm16",
    input_audio_transcription: {
      model: config.transcriptionModel ?? "whisper-1",
      ...(config.language ? { language: config.language } : {}),
    },
    turn_detection: config.turnDetection
      ? {
          type: config.turnDetection,
          ...(config.silenceDurationMs !== undefined
            ? { silence_duration_ms: config.silenceDurationMs }
            : {}),
          ...(config.threshold !== undefined ? { threshold: config.threshold } : {}),
          prefix_padding_ms: 300,
          create_response: true,
          interrupt_response: true,
        }
      : null,
  };
  if (config.tools && config.tools.length > 0) {
    session.tools = config.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    session.tool_choice = "auto";
  }
  return { type: "session.update", session };
}

/** 联动转写会话（用于级联引擎的流式 STT）：仅输入音频并返回转写，不生成回复。 */
export function buildTranscriptionSessionUpdate(config: {
  transcriptionModel: string;
  language?: string;
  inputSampleRate?: number;
  silenceDurationMs?: number;
}): Record<string, unknown> {
  return {
    type: "session.update",
    session: {
      modalities: ["text"],
      input_audio_format: "pcm16",
      input_audio_transcription: {
        model: config.transcriptionModel,
        ...(config.language ? { language: config.language } : {}),
      },
      turn_detection: config.silenceDurationMs
        ? {
            type: "server_vad",
            silence_duration_ms: config.silenceDurationMs,
            create_response: false,
            interrupt_response: false,
          }
        : null,
    },
  };
}

export interface RealtimeUrlOptions {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  /** 显式路径，如 /v1/realtime；缺省按 baseUrl + /realtime */
  path?: string;
  /** 显式完整 ws/wss 地址（优先级最高） */
  wsUrl?: string;
  /** OpenAI Realtime transcription 会话可用 intent=transcription */
  intent?: "transcription";
}

/** 由 http(s) baseUrl 推导 Realtime WebSocket 地址，附带 model 查询参数。 */
export function realtimeWsUrl(options: RealtimeUrlOptions): string {
  let raw = "";
  if (options.wsUrl?.trim()) {
    raw = options.wsUrl.trim();
  } else {
    const base = options.baseUrl.trim().replace(/\/+$/, "");
    if (!base) throw new Error("realtime baseUrl is not configured");
    const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    const path = options.path?.trim()
      ? options.path.trim().startsWith("/")
        ? options.path.trim()
        : "/" + options.path.trim()
      : "/realtime";
    raw = wsBase + path;
  }
  const url = new URL(raw);
  if (options.model && !url.searchParams.has("model")) {
    url.searchParams.set("model", options.model);
  }
  if (options.intent && !url.searchParams.has("intent")) {
    url.searchParams.set("intent", options.intent);
  }
  return url.toString();
}

export function encodeAudioBase64(pcm: Uint8Array): string {
  return Buffer.from(pcm).toString("base64");
}

export function decodeAudioBase64(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

export function buildInputAudioAppend(pcm: Uint8Array): Record<string, unknown> {
  return { type: "input_audio_buffer.append", audio: encodeAudioBase64(pcm) };
}

export function buildInputAudioCommit(): Record<string, unknown> {
  return { type: "input_audio_buffer.commit" };
}

export function buildResponseCreate(): Record<string, unknown> {
  return { type: "response.create" };
}

export function buildResponseCancel(responseId?: string): Record<string, unknown> {
  return {
    type: "response.cancel",
    ...(responseId ? { response_id: responseId } : {}),
  };
}

/** 按实际播放毫秒裁剪助手音频 item：必须用助手音频 item 的 id，不可用 speech_started.item_id。 */
export function buildConversationItemTruncate(input: {
  itemId: string;
  contentIndex: number;
  audioEndMs: number;
}): Record<string, unknown> {
  return {
    type: "conversation.item.truncate",
    item_id: input.itemId,
    content_index: input.contentIndex,
    audio_end_ms: Math.max(0, Math.round(input.audioEndMs)),
  };
}

export function buildFunctionCallOutput(callId: string, output: string): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: callId,
      output,
    },
  };
}

export type RealtimeBackendEvent =
  | { type: "speech_started"; itemId?: string }
  | { type: "speech_stopped"; itemId?: string }
  | {
      type: "audio_delta";
      responseId?: string;
      itemId?: string;
      contentIndex: number;
      audio: Uint8Array;
    }
  | {
      type: "transcript_delta";
      role: "user" | "assistant";
      itemId?: string;
      responseId?: string;
      delta: string;
    }
  | {
      type: "transcript_final";
      role: "user" | "assistant";
      itemId?: string;
      responseId?: string;
      text: string;
    }
  | { type: "response_created"; responseId?: string }
  | { type: "response_done"; responseId?: string; status?: string }
  | { type: "tool_call"; callId: string; name: string; arguments: string }
  | { type: "error"; message: string; code?: string };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 把上游 Realtime 服务端事件映射为规范事件。
 * 同时兼容新命名（response.output_audio.* / response.output_audio_transcript.*）
 * 与旧别名（response.audio.* / response.audio_transcript.*）。
 */
export function mapRealtimeServerEvent(raw: unknown): RealtimeBackendEvent | null {
  const event = asRecord(raw);
  const type = str(event.type) ?? "";
  switch (type) {
    case "input_audio_buffer.speech_started":
      return { type: "speech_started", itemId: str(event.item_id) };
    case "input_audio_buffer.speech_stopped":
      return { type: "speech_stopped", itemId: str(event.item_id) };
    case "input_audio_buffer.committed":
      return null;
    case "response.created": {
      const response = asRecord(event.response);
      return { type: "response_created", responseId: str(response.id) ?? str(event.response_id) };
    }
    case "response.done": {
      const response = asRecord(event.response);
      return {
        type: "response_done",
        responseId: str(response.id) ?? str(event.response_id),
        status: str(response.status),
      };
    }
    case "response.output_audio.delta":
    case "response.audio.delta": {
      const delta = str(event.delta);
      if (!delta) return null;
      return {
        type: "audio_delta",
        responseId: str(event.response_id),
        itemId: str(event.item_id),
        contentIndex: num(event.content_index) ?? 0,
        audio: decodeAudioBase64(delta),
      };
    }
    case "response.output_audio_transcript.delta":
    case "response.audio_transcript.delta": {
      const delta = str(event.delta);
      if (!delta) return null;
      return {
        type: "transcript_delta",
        role: "assistant",
        itemId: str(event.item_id),
        responseId: str(event.response_id),
        delta,
      };
    }
    case "response.output_audio_transcript.done":
    case "response.audio_transcript.done": {
      const text = str(event.transcript) ?? str(event.text);
      if (!text) return null;
      return {
        type: "transcript_final",
        role: "assistant",
        itemId: str(event.item_id),
        responseId: str(event.response_id),
        text,
      };
    }
    case "conversation.item.input_audio_transcription.delta": {
      const delta = str(event.delta) ?? str(event.transcript);
      if (!delta) return null;
      return {
        type: "transcript_delta",
        role: "user",
        itemId: str(event.item_id),
        delta,
      };
    }
    case "conversation.item.input_audio_transcription.completed":
    case "conversation.item.input_audio_transcription.done": {
      const text = str(event.transcript) ?? str(event.text);
      if (!text) return null;
      return {
        type: "transcript_final",
        role: "user",
        itemId: str(event.item_id),
        text,
      };
    }
    case "response.output_item.done": {
      const item = asRecord(event.item);
      if (item.type === "function_call") {
        const callId = str(item.call_id) ?? str(item.id) ?? "";
        const name = str(item.name) ?? "";
        const args = str(item.arguments) ?? "{}";
        if (name) return { type: "tool_call", callId, name, arguments: args };
      }
      return null;
    }
    case "response.function_call_arguments.done": {
      const name = str(event.name) ?? "";
      const callId = str(event.call_id) ?? str(event.item_id) ?? "";
      const args = str(event.arguments) ?? "{}";
      if (!name) return null;
      return { type: "tool_call", callId, name, arguments: args };
    }
    case "error": {
      const err = asRecord(event.error);
      return {
        type: "error",
        message: str(err.message) ?? str(event.message) ?? "realtime error",
        code: str(err.code) ?? str(err.type),
      };
    }
    default:
      return null;
  }
}

export interface BargeInState {
  /** 当前正在生成的助手 response id */
  responseId?: string;
  /** 当前助手音频 item（用于 truncate） */
  itemId?: string;
  contentIndex: number;
  /** 被打断时实际已播放毫秒数（客户端上报，缺省按 host 估算） */
  playedMs: number;
}

/**
 * 打断竞态控制器：
 * - 记录当前 responseId 与助手音频 itemId/contentIndex；
 * - cancel 幂等：同一 response 只取消一次，已取消 response 的迟到音频丢弃；
 * - 若 response 已 done 则忽略 cancel；新一轮 response.created 开启新纪元。
 */
export class RealtimeBargeInController {
  private currentResponseId?: string;
  private currentItemId?: string;
  private currentContentIndex = 0;
  private cancelled = new Set<string>();
  private assistantItemByResponse = new Map<string, { itemId: string; contentIndex: number }>();

  noteResponseCreated(responseId?: string): void {
    this.currentResponseId = responseId;
    this.currentItemId = undefined;
    this.currentContentIndex = 0;
  }

  noteAudioDelta(responseId: string | undefined, itemId: string | undefined, contentIndex: number): boolean {
    if (responseId) {
      if (this.cancelled.has(responseId)) return false;
      if (this.currentResponseId && this.currentResponseId !== responseId) return false;
      this.currentResponseId = responseId;
    }
    if (itemId) {
      this.currentItemId = itemId;
      this.currentContentIndex = contentIndex;
      if (responseId) {
        this.assistantItemByResponse.set(responseId, { itemId, contentIndex });
      }
    }
    return true;
  }

  noteResponseDone(responseId?: string): void {
    if (responseId) {
      this.cancelled.delete(responseId);
      this.assistantItemByResponse.delete(responseId);
    }
    if (!responseId || this.currentResponseId === responseId) {
      this.currentResponseId = undefined;
      this.currentItemId = undefined;
      this.currentContentIndex = 0;
    }
  }

  activeResponseId(): string | undefined {
    return this.currentResponseId;
  }

  isCancelled(responseId: string | undefined): boolean {
    return Boolean(responseId && this.cancelled.has(responseId));
  }

  /** 当前是否有一个尚未结束的回应可被打断 */
  canCancel(): boolean {
    return Boolean(this.currentResponseId);
  }

  /**
   * 构造打断时要发给上游的事件（response.cancel + conversation.item.truncate）。
   * 幂等：同一 response 重复调用返回空数组；不存在的 item 不伪造 truncate。
   */
  cancel(playedMs?: number): Record<string, unknown>[] {
    const responseId = this.currentResponseId;
    if (!responseId) return [];
    if (this.cancelled.has(responseId)) return [];
    this.cancelled.add(responseId);
    const item = responseId
      ? this.assistantItemByResponse.get(responseId) ?? (this.currentItemId ? { itemId: this.currentItemId, contentIndex: this.currentContentIndex } : undefined)
      : this.currentItemId
        ? { itemId: this.currentItemId, contentIndex: this.currentContentIndex }
        : undefined;
    const events: Record<string, unknown>[] = [buildResponseCancel(responseId)];
    if (item?.itemId) {
      const endMs = Math.max(0, Math.round(playedMs ?? 0));
      events.push(
        buildConversationItemTruncate({
          itemId: item.itemId,
          contentIndex: item.contentIndex,
          audioEndMs: endMs,
        }),
      );
    }
    this.currentResponseId = undefined;
    this.currentItemId = undefined;
    this.currentContentIndex = 0;
    return events;
  }

  /** 从上游 speech_started 触发打断（与客户端 barge_in 共用幂等逻辑，speech_started.item_id 绝不用于 truncate） */
  onSpeechStarted(playedMs?: number): Record<string, unknown>[] {
    return this.cancel(playedMs);
  }
}
