import { z } from "zod";
import {
  DEFAULT_VOICE_SETTINGS,
  MODEL_PROVIDER_PRESETS,
  type RuntimeSettingsView,
  type SettingsView,
  type UiFontSize,
  type UiTheme,
  type VoiceAudioFormat,
  type VoiceCallEngine,
  type VoiceSettingsView,
  type VoiceSttMode,
  type VoiceTurnDetection,
  type WorkspaceEnvironment,
} from "@hl/contracts";

export function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function parseNumber(raw: string): number {
  const trimmed = raw.trim();
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

export function minutesFromMs(ms: number): string {
  return String(Math.round((ms / 60_000) * 100) / 100);
}

export function providerLabel(provider: string): string {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider)?.label ?? provider;
}

export function nativeEnvLabel(platform?: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return "本机";
}

export function workspaceEnvLabel(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端目录 · SSH";
  return env === "wsl" ? "WSL · Linux" : nativeEnvLabel(platform);
}

export function workspaceEnvOptions(
  view: Pick<SettingsView, "hostPlatform" | "wslSupported" | "remoteSupported">,
): Array<{ env: WorkspaceEnvironment; label: string }> {
  const options: Array<{ env: WorkspaceEnvironment; label: string }> = [
    { env: "windows", label: nativeEnvLabel(view.hostPlatform) },
  ];
  if (view.hostPlatform === "win32" && view.wslSupported) {
    options.push({ env: "wsl", label: "WSL · Linux" });
  }
  if (view.remoteSupported !== false) {
    options.push({ env: "remote", label: "远端目录 · SSH" });
  }
  return options;
}

export function workspacePathPlaceholder(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "wsl" || env === "remote") return "/home/you";
  if (platform === "darwin") return "/Users/you";
  if (platform === "linux") return "/home/you";
  if (platform === "win32") return "D:\\path\\to\\workspace";
  return "/path/to/workspace";
}

export function workspaceEnvHint(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "填写远端服务器上的绝对路径；文件与命令通过 SSH 执行。";
  if (env === "wsl") return "填写 WSL 中的 Linux 绝对路径；命令在 WSL Linux 环境执行。";
  if (platform === "darwin") return "填写 macOS 绝对路径；命令直接在本机执行。";
  if (platform === "linux") return "填写 Linux 绝对路径；命令直接在本机执行。";
  if (platform === "win32") return "填写 Windows 绝对路径；命令使用 Git Bash 执行。";
  return "填写宿主机上的绝对路径，命令在本机执行。";
}

/* -------------------------------------------------------------------------- */
/* 通用 / 外观                                                                 */
/* -------------------------------------------------------------------------- */

export type GeneralDraft = {
  hostName: string;
  maxSteps: string;
  maxToolCalls: string;
  defaultWorkspace: string;
  defaultWorkspaceEnv: WorkspaceEnvironment;
};

export const generalSchema = z.object({
  hostName: z.string().trim().min(1, "主机名称不能为空").max(40, "主机名称最多 40 个字符"),
  maxSteps: z
    .number()
    .int("最多 AI 轮数必须是整数")
    .min(1, "最多 AI 轮数范围为 1–999")
    .max(999, "最多 AI 轮数范围为 1–999"),
  maxToolCalls: z
    .number()
    .int("最多操作步数必须是整数")
    .min(0, "最多操作步数范围为 0–999")
    .max(999, "最多操作步数范围为 0–999"),
  defaultWorkspace: z.string(),
  defaultWorkspaceEnv: z.enum(["windows", "wsl", "remote"]),
});

export function generalDraftFrom(view: SettingsView): GeneralDraft {
  return {
    hostName: view.hostName,
    maxSteps: String(view.maxSteps),
    maxToolCalls: String(view.maxToolCalls),
    defaultWorkspace: view.defaultWorkspace,
    defaultWorkspaceEnv: view.defaultWorkspaceEnv,
  };
}

export type AppearanceDraft = { uiFontSize: UiFontSize; uiTheme: UiTheme };

export const appearanceSchema = z.object({
  uiFontSize: z.enum(["sm", "md", "lg"]),
  uiTheme: z.enum(["light", "dark", "system"]),
});

export function appearanceDraftFrom(view: SettingsView): AppearanceDraft {
  return { uiFontSize: view.uiFontSize, uiTheme: view.uiTheme };
}

/* -------------------------------------------------------------------------- */
/* 模型选择                                                                    */
/* -------------------------------------------------------------------------- */

export type ModelsDraft = { model: string; fallbackModel: string; fastModel: string };

export const modelsSchema = z.object({
  model: z.string().min(1, "请选择默认模型"),
  fallbackModel: z.string(),
  fastModel: z.string(),
});

export function modelsDraftFrom(view: SettingsView): ModelsDraft {
  return { model: view.model, fallbackModel: view.fallbackModel, fastModel: view.fastModel };
}

/* -------------------------------------------------------------------------- */
/* 运行环境                                                                    */
/* -------------------------------------------------------------------------- */

export type RuntimeDraft = {
  bashEnabled: boolean;
  wslDistro: string;
  wslKeepAlive: boolean;
  bashPath: string;
  ocrEnabled: boolean;
  ocrPython: string;
  ffmpegPath: string;
  ffprobePath: string;
  headlessBrowser: boolean;
  headlessBrowserProfile: string;
  searchBaseUrl: string;
  searchAllowPrivate: boolean;
  embeddingEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingModel: string;
  selfImprovementEnabled: boolean;
  p2pEnabled: boolean;
  intervalMinutes: string;
  turnRetention: string;
};

export const runtimeSchema = z.object({
  intervalMinutes: z
    .number()
    .min(0.1, "自进化扫描间隔需在 0.1–1440 分钟之间")
    .max(1440, "自进化扫描间隔需在 0.1–1440 分钟之间"),
  turnRetention: z
    .number()
    .int("历史保留轮数必须是整数")
    .min(20, "历史保留轮数范围为 20–500")
    .max(500, "历史保留轮数范围为 20–500"),
});

export function runtimeDraftFrom(runtime: RuntimeSettingsView): RuntimeDraft {
  return {
    bashEnabled: runtime.bashEnabled,
    wslDistro: runtime.wslDistro,
    wslKeepAlive: runtime.wslKeepAlive,
    bashPath: runtime.bashPath,
    ocrEnabled: runtime.ocrEnabled,
    ocrPython: runtime.ocrPython,
    ffmpegPath: runtime.ffmpegPath ?? "",
    ffprobePath: runtime.ffprobePath ?? "",
    headlessBrowser: runtime.headlessBrowser,
    headlessBrowserProfile: runtime.headlessBrowserProfile,
    searchBaseUrl: runtime.searchBaseUrl,
    searchAllowPrivate: runtime.searchAllowPrivate,
    embeddingEnabled: runtime.embeddingEnabled,
    embeddingBaseUrl: runtime.embeddingBaseUrl,
    embeddingModel: runtime.embeddingModel,
    selfImprovementEnabled: runtime.selfImprovementEnabled,
    p2pEnabled: runtime.p2pEnabled,
    intervalMinutes: minutesFromMs(runtime.selfImprovementIntervalMs),
    turnRetention: String(runtime.turnRetention),
  };
}

/* -------------------------------------------------------------------------- */
/* 语音                                                                        */
/* -------------------------------------------------------------------------- */

export function normalizeVoice(view: VoiceSettingsView | undefined): VoiceSettingsView {
  const defaults = DEFAULT_VOICE_SETTINGS;
  if (!view) {
    return {
      engine: defaults.engine,
      language: defaults.language,
      vad: { ...defaults.vad },
      stt: { ...defaults.stt, hasApiKey: false, ready: false },
      tts: { ...defaults.tts, hasApiKey: false, ready: false },
      realtime: { ...defaults.realtime, hasApiKey: false, ready: false },
    };
  }
  return {
    engine: view.engine ?? defaults.engine,
    language: view.language ?? defaults.language,
    vad: { ...defaults.vad, ...(view.vad ?? {}) },
    stt: {
      ...defaults.stt,
      ...(view.stt ?? {}),
      hasApiKey: view.stt?.hasApiKey ?? false,
      ready: view.stt?.ready ?? false,
    },
    tts: {
      ...defaults.tts,
      ...(view.tts ?? {}),
      hasApiKey: view.tts?.hasApiKey ?? false,
      ready: view.tts?.ready ?? false,
    },
    realtime: {
      ...defaults.realtime,
      ...(view.realtime ?? {}),
      hasApiKey: view.realtime?.hasApiKey ?? false,
      ready: view.realtime?.ready ?? false,
    },
  };
}

export type VoiceDraft = {
  engine: VoiceCallEngine;
  language: string;
  vad: { sensitivity: string; silenceMs: string; minSpeechMs: string };
  stt: {
    mode: VoiceSttMode;
    baseUrl: string;
    model: string;
    language: string;
    path: string;
    wsUrl: string;
  };
  tts: {
    baseUrl: string;
    model: string;
    voice: string;
    speed: string;
    format: VoiceAudioFormat;
    stream: boolean;
    sampleRate: string;
    path: string;
  };
  realtime: {
    protocol: "openai-realtime";
    baseUrl: string;
    model: string;
    voice: string;
    turnDetection: VoiceTurnDetection;
    silenceDurationMs: string;
    inputSampleRate: string;
    outputSampleRate: string;
    wsPath: string;
    delegateEnabled: boolean;
  };
};

export const voiceSchema = z.object({
  sensitivity: z
    .number()
    .min(0, "灵敏度范围为 0–1")
    .max(1, "灵敏度范围为 0–1"),
  silenceMs: z
    .number()
    .int("静音端点时长必须是整数")
    .min(200, "静音端点时长范围为 200–3000 ms")
    .max(3000, "静音端点时长范围为 200–3000 ms"),
  minSpeechMs: z
    .number()
    .int("最短语音时长必须是整数")
    .min(80, "最短语音时长范围为 80–1500 ms")
    .max(1500, "最短语音时长范围为 80–1500 ms"),
  speed: z
    .number()
    .min(0.25, "语速范围为 0.25–4.0")
    .max(4, "语速范围为 0.25–4.0"),
  sampleRate: z
    .number()
    .int("PCM 采样率必须是整数")
    .min(8000, "PCM 采样率范围为 8000–48000 Hz")
    .max(48000, "PCM 采样率范围为 8000–48000 Hz")
    .optional(),
  silenceDurationMs: z
    .number()
    .int("静音端点时长必须是整数")
    .min(150, "实时静音端点时长范围为 150–3000 ms")
    .max(3000, "实时静音端点时长范围为 150–3000 ms"),
  inputSampleRate: z
    .number()
    .int("输入采样率必须是整数")
    .min(8000, "采样率范围为 8000–48000 Hz")
    .max(48000, "采样率范围为 8000–48000 Hz"),
  outputSampleRate: z
    .number()
    .int("输出采样率必须是整数")
    .min(8000, "采样率范围为 8000–48000 Hz")
    .max(48000, "采样率范围为 8000–48000 Hz"),
});

export function voiceDraftFrom(view: VoiceSettingsView): VoiceDraft {
  return {
    engine: view.engine,
    language: view.language,
    vad: {
      sensitivity: String(view.vad.sensitivity),
      silenceMs: String(view.vad.silenceMs),
      minSpeechMs: String(view.vad.minSpeechMs),
    },
    stt: {
      mode: view.stt.mode,
      baseUrl: view.stt.baseUrl,
      model: view.stt.model,
      language: view.stt.language ?? "",
      path: view.stt.path ?? "",
      wsUrl: view.stt.wsUrl ?? "",
    },
    tts: {
      baseUrl: view.tts.baseUrl,
      model: view.tts.model,
      voice: view.tts.voice,
      speed: String(view.tts.speed),
      format: view.tts.format,
      stream: view.tts.stream,
      sampleRate: view.tts.sampleRate !== undefined ? String(view.tts.sampleRate) : "",
      path: view.tts.path ?? "",
    },
    realtime: {
      protocol: view.realtime.protocol,
      baseUrl: view.realtime.baseUrl,
      model: view.realtime.model,
      voice: view.realtime.voice,
      turnDetection: view.realtime.turnDetection,
      silenceDurationMs: String(view.realtime.silenceDurationMs),
      inputSampleRate: String(view.realtime.inputSampleRate),
      outputSampleRate: String(view.realtime.outputSampleRate),
      wsPath: view.realtime.wsPath ?? "",
      delegateEnabled: view.realtime.delegateEnabled,
    },
  };
}
