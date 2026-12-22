/** 语音通话（电话式全双工语音）契约：设置视图、通话 WS 消息与引擎枚举。 */

export type VoiceCallEngine = "cascade" | "realtime";
export type RealtimeVoiceProtocol = "openai-realtime";
export type VoiceSttMode = "realtime" | "batch";
export type VoiceAudioFormat = "pcm" | "mp3" | "wav" | "opus";
export type VoiceTurnDetection = "server_vad" | "semantic_vad";

/** 语音通话设置（含密钥，仅 Host 内部持有；视图用 VoiceSettingsView） */
export interface VoiceSettings {
  engine: VoiceCallEngine;
  language: string;
  vad: VoiceVadSettings;
  stt: VoiceSttSettings;
  tts: VoiceTtsSettings;
  realtime: VoiceRealtimeSettings;
}

export interface VoiceVadSettings {
  /** 灵敏度 0..1：越高越容易触发（对应更低的自适应阈值倍数） */
  sensitivity: number;
  /** 静音端点判定毫秒 */
  silenceMs: number;
  /** 最短语音时长毫秒，低于此值不触发打断/提交 */
  minSpeechMs: number;
}

export interface VoiceSttSettings {
  mode: VoiceSttMode;
  baseUrl: string;
  model: string;
  apiKey?: string;
  language?: string;
  /** 可选显式端点路径（如 /v1/audio/transcriptions） */
  path?: string;
  /** 可选显式 Realtime WS 地址 */
  wsUrl?: string;
}

export interface VoiceTtsSettings {
  baseUrl: string;
  model: string;
  apiKey?: string;
  voice: string;
  speed: number;
  format: VoiceAudioFormat;
  /** 流式输出（优先）：SSE → chunked → 整句回退 */
  stream: boolean;
  sampleRate?: number;
  path?: string;
}

export interface VoiceRealtimeSettings {
  protocol: RealtimeVoiceProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  voice: string;
  turnDetection: VoiceTurnDetection;
  silenceDurationMs: number;
  inputSampleRate: number;
  outputSampleRate: number;
  wsPath?: string;
  delegateEnabled: boolean;
}

export interface VoiceSttSettingsView extends Omit<VoiceSttSettings, "apiKey"> {
  hasApiKey: boolean;
  ready: boolean;
}
export interface VoiceTtsSettingsView extends Omit<VoiceTtsSettings, "apiKey"> {
  hasApiKey: boolean;
  ready: boolean;
}
export interface VoiceRealtimeSettingsView extends Omit<VoiceRealtimeSettings, "apiKey"> {
  hasApiKey: boolean;
  ready: boolean;
}

/** 设置写入补丁：apiKey 留空/省略保留旧值，clearApiKey=true 清除 */
export interface VoiceSettingsPatch {
  engine?: VoiceCallEngine;
  language?: string;
  vad?: Partial<VoiceVadSettings>;
  stt?: Partial<VoiceSttSettings> & { clearApiKey?: boolean };
  tts?: Partial<VoiceTtsSettings> & { clearApiKey?: boolean };
  realtime?: Partial<VoiceRealtimeSettings> & { clearApiKey?: boolean };
}

/** 对外设置视图：不泄漏密钥，只给 hasApiKey/ready */
export interface VoiceSettingsView {
  engine: VoiceCallEngine;
  language: string;
  vad: VoiceVadSettings;
  stt: VoiceSttSettingsView;
  tts: VoiceTtsSettingsView;
  realtime: VoiceRealtimeSettingsView;
}

export const DEFAULT_VOICE_VAD: VoiceVadSettings = {
  sensitivity: 0.5,
  silenceMs: 700,
  minSpeechMs: 260,
};

export const DEFAULT_VOICE_STT: VoiceSttSettings = {
  mode: "batch",
  baseUrl: "",
  model: "whisper-1",
  language: "",
};

export const DEFAULT_VOICE_TTS: VoiceTtsSettings = {
  baseUrl: "",
  model: "tts-1",
  voice: "alloy",
  speed: 1,
  format: "pcm",
  stream: true,
  sampleRate: 24000,
};

export const DEFAULT_VOICE_REALTIME: VoiceRealtimeSettings = {
  protocol: "openai-realtime",
  baseUrl: "",
  model: "gpt-4o-realtime-preview",
  voice: "alloy",
  turnDetection: "server_vad",
  silenceDurationMs: 500,
  inputSampleRate: 24000,
  outputSampleRate: 24000,
  delegateEnabled: true,
};

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: "cascade",
  language: "zh",
  vad: { ...DEFAULT_VOICE_VAD },
  stt: { ...DEFAULT_VOICE_STT },
  tts: { ...DEFAULT_VOICE_TTS },
  realtime: { ...DEFAULT_VOICE_REALTIME },
};

/** 通话状态机对外状态 */
export type VoiceCallState =
  | "connecting"
  | "listening"
  | "recognizing"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "ended"
  | "error";

/** 客户端 → Host 控制消息（文本帧；二进制帧为输入 PCM16） */
export type VoiceClientMessage =
  | { type: "start"; engine?: VoiceCallEngine }
  | { type: "mute"; muted: boolean }
  | { type: "barge_in"; epoch?: number; playedMs?: number }
  | { type: "utterance_end"; epoch?: number }
  | { type: "interrupt" }
  | { type: "end" };

/** Host → 客户端消息（文本帧；二进制帧为输出 PCM16） */
export type VoiceServerMessage =
  | {
      type: "ready";
      callId: string;
      engine: VoiceCallEngine;
      inputSampleRate: number;
      outputSampleRate: number;
      bot: { id: string; name: string };
    }
  | { type: "state"; state: VoiceCallState; detail?: string }
  | {
      type: "transcript";
      role: "user" | "assistant";
      delta?: string;
      final?: string;
      turnId?: string;
      interrupted?: boolean;
    }
  | { type: "tool"; name: string; status: "running" | "done" | "error"; detail?: string }
  | { type: "audio"; id: string; epoch: number; mime: string; sampleRate?: number; final?: boolean }
  | { type: "speech_end"; epoch?: number }
  | { type: "error"; code: string; message: string; recoverable: boolean }
  | { type: "ended"; reason: string };
