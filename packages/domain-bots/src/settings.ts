import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  DEFAULT_COMPUTER_SETTINGS,
  DEFAULT_VOICE_REALTIME,
  DEFAULT_VOICE_SETTINGS,
  DEFAULT_VOICE_STT,
  DEFAULT_VOICE_TTS,
  DEFAULT_VOICE_VAD,
  type BotAvatarStyle,
  type VoiceAudioFormat,
  type VoiceCallEngine,
  type VoiceRealtimeSettings,
  type VoiceSettings,
  type VoiceSttMode,
  type VoiceSttSettings,
  type VoiceTtsSettings,
  type VoiceVadSettings,
  type BotUiDescriptor,
  type CodeAgentCapabilitySettings,
  type CodeAgentProvider,
  type CodeAgentSettings,
  type ComputerUseMode,
  type ComputerUseSettingsView,
  type ModelProvider,
  type ReasoningEffortSetting,
  type RemoteConnection,
  type RuntimeSettings,
  type RuntimeSettingsView,
  type UiFontSize,
  type UsagePricing,
  type UsagePriceTier,
  type UiTheme,
  type WorkspaceEnvironment,
} from "@hl/contracts";
import {
  isWslUncPath,
  wslDirectoryExistsAsync,
  wslDistroAsync,
  wslHome,
  wslHomeAsync,
  wslUncToLinux,
} from "@hl/harness";

/** 模型条目：一个可调用的模型（支持多供应商） */

/** 全局配置（左下角设置）：模型条目 + 默认模型 + 通用默认值 */
export interface GlobalSettings {
  schemaVersion: 2;
  models: ModelEntry[];
  model: string;
  defaultMaxSteps: number;
  defaultMaxToolCalls: number;
  defaultWorkspace: string;
  defaultWorkspaceEnv: WorkspaceEnvironment;
  /** 默认远端连接 id；defaultWorkspaceEnv=remote 时使用 */
  defaultWorkspaceConnectionId?: string;
  /** 已保存的远端 SSH 连接（凭证以 vault:// 引用存放） */
  remoteConnections?: RemoteConnection[];
  hostName: string;
  fallbackModel: string;
  /** 快模型名（模型池条目）；空表示复用当前模型并关闭思考 */
  fastModel: string;
  uiFontSize: UiFontSize;
  uiTheme: UiTheme;
  /** 电脑操作（全局设置 → 电脑操作）；缺省禁用，不向模型注册 computer_* 工具 */
  computer: ComputerUseSettingsView;
  /** 语音通话设置（全局设置 → 能力 → 语音通话）；含上游密钥，仅宿主持有 */
  voice: VoiceSettings;
  /** 运行环境与后台任务配置（全局设置 → 运行环境）；含向量检索密钥，仅宿主持有 */
  runtime: RuntimeSettings;
}

/** 从旧环境变量读取默认运行配置；设置页保存过对应字段后以设置页为准。 */
export function defaultRuntimeSettings(env: NodeJS.ProcessEnv = process.env): RuntimeSettings {
  const retentionRaw = env.HL_TURN_RETENTION?.trim();
  const retentionParsed = retentionRaw ? Number(retentionRaw) : NaN;
  const turnRetention = Number.isFinite(retentionParsed)
    ? Math.min(500, Math.max(20, Math.round(retentionParsed)))
    : 100;
  const rawInterval = env.HL_SELF_IMPROVEMENT_INTERVAL_MS?.trim();
  const intervalParsed = rawInterval ? Number(rawInterval) : NaN;
  let selfImprovementEnabled = true;
  let selfImprovementIntervalMs = 5 * 60 * 1000;
  if (Number.isFinite(intervalParsed)) {
    if (intervalParsed <= 0) selfImprovementEnabled = false;
    else {
      selfImprovementIntervalMs = Math.min(86_400_000, Math.max(5_000, Math.round(intervalParsed)));
    }
  }
  const headlessRaw = (env.HL_HEADLESS_BROWSER ?? "").trim().toLowerCase();
  const embeddingApiKey = env.HL_EMBEDDING_API_KEY?.trim();
  const p2pRaw = (env.HL_HOST_P2P_ENABLED ?? env.HL_HOST_P2P ?? "").trim().toLowerCase();
  const p2pDisabledByEnv = ["0", "false", "off", "no"].includes(p2pRaw);
  return {
    bashEnabled: env.HL_DESKTOP_BASH !== "0",
    wslDistro: env.HL_WSL_DISTRO?.trim() ?? "",
    wslKeepAlive: env.HL_WSL_KEEPALIVE !== "0",
    bashPath: env.HL_BASH_PATH?.trim() ?? "",
    ocrEnabled: env.HL_OCR_DISABLED !== "1",
    ocrPython: env.HL_OCR_PYTHON?.trim() ?? "",
    ffmpegPath: env.HL_FFMPEG_PATH?.trim() ?? "",
    ffprobePath: env.HL_FFPROBE_PATH?.trim() ?? "",
    headlessBrowser: headlessRaw === "1" || headlessRaw === "true" || headlessRaw === "yes",
    headlessBrowserProfile: env.HL_HEADLESS_BROWSER_PROFILE?.trim() ?? "",
    searchBaseUrl: env.HL_SEARCH_BASE_URL?.trim() ?? "",
    searchAllowPrivate: env.HL_SEARCH_ALLOW_PRIVATE === "1",
    embeddingEnabled: Boolean(
      env.HL_EMBEDDING_MODEL?.trim() || env.HL_EMBEDDING_BASE_URL?.trim(),
    ),
    embeddingBaseUrl: env.HL_EMBEDDING_BASE_URL?.trim() ?? "",
    embeddingModel: env.HL_EMBEDDING_MODEL?.trim() ?? "",
    ...(embeddingApiKey ? { embeddingApiKey } : {}),
    selfImprovementEnabled,
    p2pEnabled: !p2pDisabledByEnv,
    selfImprovementIntervalMs,
    turnRetention,
  };
}

/** 归一化运行配置：文件字段缺失时回落到环境变量默认值；空字符串是显式选择。 */
export function normalizeRuntimeSettings(
  value: unknown,
  fallback: RuntimeSettings = defaultRuntimeSettings(),
): RuntimeSettings {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);
  const bool = (key: string, fb: boolean): boolean =>
    has(key) && typeof raw[key] === "boolean" ? (raw[key] as boolean) : fb;
  const text = (key: string, fb: string, max: number): string =>
    has(key) && typeof raw[key] === "string" ? (raw[key] as string).trim().slice(0, max) : fb;
  const url = (key: string, fb: string): string => {
    if (!has(key) || typeof raw[key] !== "string") return fb;
    const trimmed = (raw[key] as string).trim();
    if (!trimmed) return "";
    return trimmed.length <= 500 && /^https?:\/\//i.test(trimmed) ? trimmed : fb;
  };
  const numberIn = (key: string, fb: number, min: number, max: number, integer: boolean): number => {
    if (!has(key)) return fb;
    const parsed = raw[key];
    if (typeof parsed !== "number" || !Number.isFinite(parsed)) return fb;
    if (integer && !Number.isInteger(parsed)) return fb;
    return Math.min(max, Math.max(min, parsed));
  };
  const out: RuntimeSettings = {
    bashEnabled: bool("bashEnabled", fallback.bashEnabled),
    wslDistro: text("wslDistro", fallback.wslDistro, 120),
    wslKeepAlive: bool("wslKeepAlive", fallback.wslKeepAlive),
    bashPath: text("bashPath", fallback.bashPath, 1000),
    ocrEnabled: bool("ocrEnabled", fallback.ocrEnabled),
    ocrPython: text("ocrPython", fallback.ocrPython, 1000),
    ffmpegPath: text("ffmpegPath", fallback.ffmpegPath, 1000),
    ffprobePath: text("ffprobePath", fallback.ffprobePath, 1000),
    headlessBrowser: bool("headlessBrowser", fallback.headlessBrowser),
    headlessBrowserProfile: text(
      "headlessBrowserProfile",
      fallback.headlessBrowserProfile,
      1000,
    ),
    searchBaseUrl: url("searchBaseUrl", fallback.searchBaseUrl),
    searchAllowPrivate: bool("searchAllowPrivate", fallback.searchAllowPrivate),
    embeddingEnabled: bool("embeddingEnabled", fallback.embeddingEnabled),
    embeddingBaseUrl: url("embeddingBaseUrl", fallback.embeddingBaseUrl),
    embeddingModel: text("embeddingModel", fallback.embeddingModel, 120),
    selfImprovementEnabled: bool("selfImprovementEnabled", fallback.selfImprovementEnabled),
    p2pEnabled: bool("p2pEnabled", fallback.p2pEnabled),
    selfImprovementIntervalMs: numberIn(
      "selfImprovementIntervalMs",
      fallback.selfImprovementIntervalMs,
      5_000,
      86_400_000,
      true,
    ),
    turnRetention: numberIn("turnRetention", fallback.turnRetention, 20, 500, true),
  };
  if (has("embeddingApiKey")) {
    if (typeof raw.embeddingApiKey === "string") {
      // 空字符串表示用户明确清除，防止旧环境变量在下次加载时重新生效
      out.embeddingApiKey = raw.embeddingApiKey.trim().slice(0, 1000);
    }
  } else if (fallback.embeddingApiKey) {
    out.embeddingApiKey = fallback.embeddingApiKey;
  }
  return out;
}

/** 旧版 harness 工具仍从环境变量读取这些本机工具配置；由宿主在设置加载/保存时同步。 */
export function applyRuntimeEnvSettings(
  runtime: RuntimeSettings,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const putOrDelete = (key: string, value: string): void => {
    if (value) env[key] = value;
    else delete env[key];
  };
  putOrDelete("HL_WSL_DISTRO", runtime.wslDistro.trim());
  putOrDelete("HL_WSL_KEEPALIVE", runtime.wslKeepAlive ? "" : "0");
  putOrDelete("HL_BASH_PATH", runtime.bashPath.trim());
  putOrDelete("HL_OCR_DISABLED", runtime.ocrEnabled ? "" : "1");
  putOrDelete("HL_OCR_PYTHON", runtime.ocrPython.trim());
  putOrDelete("HL_FFMPEG_PATH", runtime.ffmpegPath.trim());
  putOrDelete("HL_FFPROBE_PATH", runtime.ffprobePath.trim());
}

/** 公开给设置视图的运行配置：隐藏密钥明文，只保留是否已配置。 */
export function runtimeSettingsView(
  runtime: RuntimeSettings,
  bashAvailable: boolean,
): RuntimeSettingsView {
  const { embeddingApiKey, ...rest } = runtime;
  return {
    ...rest,
    hasEmbeddingApiKey: Boolean(embeddingApiKey),
    bashAvailable,
  };
}

function urlOr(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > 500) return fallback;
  if (!/^(https?|wss?):\/\//i.test(trimmed)) return fallback;
  return trimmed;
}

function textOr(value: unknown, fallback: string, max = 120): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > max) return fallback;
  return trimmed;
}

function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function sampleRateIn(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.round(value);
  return n >= 8000 && n <= 96000 ? n : fallback;
}

/** 校验并归一化语音通话设置；非法字段回退到 fallback，密钥字段保留原样供上层合并。 */
export function normalizeVoiceSettings(
  value: unknown,
  fallback: VoiceSettings = DEFAULT_VOICE_SETTINGS,
): VoiceSettings {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const rawVad =
    raw.vad && typeof raw.vad === "object" ? (raw.vad as Record<string, unknown>) : {};
  const rawStt =
    raw.stt && typeof raw.stt === "object" ? (raw.stt as Record<string, unknown>) : {};
  const rawTts =
    raw.tts && typeof raw.tts === "object" ? (raw.tts as Record<string, unknown>) : {};
  const rawRt =
    raw.realtime && typeof raw.realtime === "object"
      ? (raw.realtime as Record<string, unknown>)
      : {};

  const engine: VoiceCallEngine =
    raw.engine === "realtime" || raw.engine === "cascade" ? raw.engine : fallback.engine;
  const language = textOr(raw.language, fallback.language, 20);

  const vad: VoiceVadSettings = {
    sensitivity: numberIn(rawVad.sensitivity, fallback.vad.sensitivity, 0, 1),
    silenceMs: Math.round(numberIn(rawVad.silenceMs, fallback.vad.silenceMs, 150, 5000)),
    minSpeechMs: Math.round(numberIn(rawVad.minSpeechMs, fallback.vad.minSpeechMs, 50, 2000)),
  };

  const sttMode: VoiceSttMode =
    rawStt.mode === "realtime" || rawStt.mode === "batch"
      ? rawStt.mode
      : fallback.stt.mode;
  const stt: VoiceSttSettings = {
    mode: sttMode,
    baseUrl: urlOr(rawStt.baseUrl, fallback.stt.baseUrl),
    model: textOr(rawStt.model, fallback.stt.model),
    ...(typeof rawStt.apiKey === "string" && rawStt.apiKey.trim()
      ? { apiKey: rawStt.apiKey.trim() }
      : {}),
    ...(typeof rawStt.language === "string"
      ? { language: rawStt.language.trim().slice(0, 20) }
      : { language: fallback.stt.language ?? "" }),
    ...(typeof rawStt.path === "string"
      ? rawStt.path.trim().startsWith("/")
        ? { path: rawStt.path.trim().slice(0, 200) }
        : {}
      : fallback.stt.path
        ? { path: fallback.stt.path }
        : {}),
    ...(typeof rawStt.wsUrl === "string"
      ? /^wss?:\/\//i.test(rawStt.wsUrl.trim())
        ? { wsUrl: rawStt.wsUrl.trim().slice(0, 500) }
        : {}
      : fallback.stt.wsUrl
        ? { wsUrl: fallback.stt.wsUrl }
        : {}),
  };

  const format: VoiceAudioFormat =
    rawTts.format === "pcm" ||
    rawTts.format === "mp3" ||
    rawTts.format === "wav" ||
    rawTts.format === "opus"
      ? rawTts.format
      : fallback.tts.format;
  const tts: VoiceTtsSettings = {
    baseUrl: urlOr(rawTts.baseUrl, fallback.tts.baseUrl),
    model: textOr(rawTts.model, fallback.tts.model),
    ...(typeof rawTts.apiKey === "string" && rawTts.apiKey.trim()
      ? { apiKey: rawTts.apiKey.trim() }
      : {}),
    voice: textOr(rawTts.voice, fallback.tts.voice, 80),
    speed: Math.round(numberIn(rawTts.speed, fallback.tts.speed, 0.25, 4) * 100) / 100,
    format,
    stream: typeof rawTts.stream === "boolean" ? rawTts.stream : fallback.tts.stream,
    sampleRate: sampleRateIn(rawTts.sampleRate, fallback.tts.sampleRate ?? 24000),
    ...(typeof rawTts.path === "string"
      ? rawTts.path.trim().startsWith("/")
        ? { path: rawTts.path.trim().slice(0, 200) }
        : {}
      : fallback.tts.path
        ? { path: fallback.tts.path }
        : {}),
  };

  const realtime: VoiceRealtimeSettings = {
    protocol: "openai-realtime",
    baseUrl: urlOr(rawRt.baseUrl, fallback.realtime.baseUrl),
    model: textOr(rawRt.model, fallback.realtime.model),
    ...(typeof rawRt.apiKey === "string" && rawRt.apiKey.trim()
      ? { apiKey: rawRt.apiKey.trim() }
      : {}),
    voice: textOr(rawRt.voice, fallback.realtime.voice, 80),
    turnDetection:
      rawRt.turnDetection === "semantic_vad" || rawRt.turnDetection === "server_vad"
        ? rawRt.turnDetection
        : fallback.realtime.turnDetection,
    silenceDurationMs: Math.round(
      numberIn(rawRt.silenceDurationMs, fallback.realtime.silenceDurationMs, 100, 5000),
    ),
    inputSampleRate: sampleRateIn(rawRt.inputSampleRate, fallback.realtime.inputSampleRate),
    outputSampleRate: sampleRateIn(rawRt.outputSampleRate, fallback.realtime.outputSampleRate),
    delegateEnabled:
      typeof rawRt.delegateEnabled === "boolean"
        ? rawRt.delegateEnabled
        : fallback.realtime.delegateEnabled,
    ...(typeof rawRt.wsPath === "string"
      ? rawRt.wsPath.trim().startsWith("/") || /^wss?:\/\//i.test(rawRt.wsPath.trim())
        ? { wsPath: rawRt.wsPath.trim().slice(0, 500) }
        : {}
      : fallback.realtime.wsPath
        ? { wsPath: fallback.realtime.wsPath }
        : {}),
  };

  return { engine, language, vad, stt, tts, realtime };
}

const COMPUTER_MODES: ComputerUseMode[] = ["disabled", "readonly", "dry-run", "guide", "background", "manual", "auto"];

/** 校验并归一化单个电脑操作设置字段；非法值回退到 fallback（供存盘容错与 API 复用） */
export function normalizeComputerSettings(
  value: unknown,
  fallback: ComputerUseSettingsView = DEFAULT_COMPUTER_SETTINGS,
): ComputerUseSettingsView {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const numberIn = (input: unknown, fall: number, min: number, max: number): number => {
    if (typeof input !== "number" || !Number.isFinite(input)) return fall;
    return Math.min(max, Math.max(min, input));
  };
  // 极简模式：对外只有「启用 / 禁用」一个开关。任何非禁用模式一律折叠为 auto，
  // 老配置里的 readonly / dry-run / guide / background / manual 不再暴露，也避免残留中途模式。
  const rawMode =
    typeof raw.mode === "string" && (COMPUTER_MODES as string[]).includes(raw.mode)
      ? (raw.mode as ComputerUseMode)
      : fallback.mode;
  const mode: ComputerUseMode = rawMode === "disabled" ? "disabled" : "auto";
  const hotkeyRaw = typeof raw.stopHotkey === "string" ? raw.stopHotkey.trim().toLowerCase() : "";
  const messageRaw =
    typeof raw.takeoverMessage === "string" ? raw.takeoverMessage.trim().slice(0, 120) : "";
  return {
    mode,
    // 隐藏字段一律钉死为安全默认值：模式固定、观测无需逐次批准、提示条默认不遮挡画面。
    aiCanChangeMode: false,
    approveObserve: false,
    showTakeoverBanner: false,
    toolMode: "all",
    defaultScale: numberIn(raw.defaultScale, fallback.defaultScale, 0.1, 1),
    typingIntervalMs: Math.round(numberIn(raw.typingIntervalMs, fallback.typingIntervalMs, 0, 500)),
    inputSpeed: Math.round(numberIn(raw.inputSpeed, fallback.inputSpeed, 0.5, 5) * 100) / 100,
    scrollUnits: Math.round(numberIn(raw.scrollUnits, fallback.scrollUnits, 1, 20)),
    stopHotkey:
      hotkeyRaw && hotkeyRaw.length <= 40 ? hotkeyRaw : (fallback.stopHotkey || DEFAULT_COMPUTER_SETTINGS.stopHotkey),
    takeoverMinutes: Math.round(numberIn(raw.takeoverMinutes, fallback.takeoverMinutes, 0, 24 * 60)),
    takeoverMessage: messageRaw || DEFAULT_COMPUTER_SETTINGS.takeoverMessage,
    cdpPort: Math.round(numberIn(raw.cdpPort, fallback.cdpPort, 0, 65535)),
  };
}

/** 每 Bot 配置（右键 Bot 卡片）：名字、工作目录、选用模型、运行限制 */

export const MAX_STEPS_LIMIT = 999;
export const MAX_TOOL_CALLS_LIMIT = 999;

/** 编码执行手：provider 必须已知，permission 只允许两档 */
export function normalizeCodeAgent(value: unknown): CodeAgentSettings | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!provider) return undefined;
  const permission =
    raw.permission === "read-only" || raw.permission === "workspace-write"
      ? raw.permission
      : "workspace-write";
  const model =
    typeof raw.model === "string" && raw.model.trim() ? raw.model.trim().slice(0, 120) : undefined;
  return {
    provider: provider as CodeAgentSettings["provider"],
    permission,
    ...(model ? { model } : {}),
    ...(raw.codeOnly === true ? { codeOnly: true } : {}),
  };
}

/** 按执行手分开的能力白名单；只保留已实现的 provider，空对象归一为 undefined */
export function normalizeCodeAgentCapabilities(
  value: unknown,
): Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> = {};
  for (const provider of ["pi", "codebuddy"] as const) {
    const entry = raw[provider];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const tools = normalizeToolList(record.tools);
    const mcpServers = normalizeToolList(record.mcpServers);
    const skills = normalizeToolList(record.skills);
    if (tools === undefined && mcpServers === undefined && skills === undefined) continue;
    out[provider] = {
      ...(tools !== undefined ? { tools } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(skills !== undefined ? { skills } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeToolList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!name || name.length > 80 || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/** 归一化单条 Bot 专属 skills 目录；相对路径与空值返回 null */
export function normalizeSkillDirEntry(
  value: string,
  environment: WorkspaceEnvironment = "windows",
): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  if (environment === "wsl") {
    const expanded =
      trimmed === "~" || trimmed.startsWith("~/")
        ? `${wslHome()}${trimmed === "~" ? "" : trimmed.slice(1)}`
        : trimmed;
    return expanded.startsWith("/") ? path.posix.normalize(expanded) : null;
  }
  // 远端目录是 SSH 另一侧的 POSIX 路径，绝不能用宿主 path.resolve 本地化
  if (environment === "remote") {
    const expanded =
      trimmed === "~" || trimmed.startsWith("~/")
        ? `/root${trimmed === "~" ? "" : trimmed.slice(1)}`
        : trimmed;
    return expanded.startsWith("/") ? path.posix.normalize(expanded) : null;
  }
  const expanded = expandHome(trimmed);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : null;
}

/** 归一化 Bot 专属 skills 扫描目录；非法条目静默丢弃，空数组是有效值 */
export function normalizeSkillDirs(
  value: unknown,
  environment: WorkspaceEnvironment = "windows",
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const dir = normalizeSkillDirEntry(item, environment);
    if (dir && !out.includes(dir)) out.push(dir);
  }
  return out;
}

export function normalizeLimit(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

export function normalizeContextChars(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < 32_000 || rounded > 2_000_000) return fallback;
  return rounded;
}

const AVATAR_SHAPES = new Set<string>(BOT_AVATAR_SHAPES);
const AVATAR_COLORS = new Set<string>(BOT_AVATAR_COLORS);

export function normalizeUi(value: unknown): BotUiDescriptor | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<BotUiDescriptor>;
  const out: BotUiDescriptor = {};
  if (typeof raw.kind === "string" && raw.kind.trim()) out.kind = raw.kind.trim().slice(0, 32);
  if (typeof raw.icon === "string" && raw.icon.trim()) out.icon = raw.icon.trim().slice(0, 32);
  if (typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)) out.color = raw.color;
  if (Array.isArray(raw.settingsTabs)) {
    const tabs = raw.settingsTabs.filter((t): t is string => typeof t === "string").slice(0, 16);
    if (tabs.length) out.settingsTabs = tabs;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeAvatar(value: unknown): BotAvatarStyle | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.shape !== "string" || !AVATAR_SHAPES.has(raw.shape)) return undefined;
  if (typeof raw.color !== "string" || !AVATAR_COLORS.has(raw.color)) return undefined;
  return {
    shape: raw.shape as BotAvatarStyle["shape"],
    color: raw.color as BotAvatarStyle["color"],
  };
}

export function normalizeModel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const model = value.trim();
  if (!model || model.length > 120) return fallback;
  return model;
}

const REASONING_EFFORTS: ReasoningEffortSetting[] = [
  "auto",
  "adaptive",
  "off",
  "low",
  "medium",
  "high",
];

export function normalizeFontSize(value: unknown): UiFontSize {
  return value === "sm" || value === "lg" ? value : "md";
}

export function normalizeTheme(value: unknown): UiTheme {
  return value === "dark" || value === "system" ? value : "light";
}

export function isReasoningEffortSetting(value: unknown): value is ReasoningEffortSetting {
  return typeof value === "string" && REASONING_EFFORTS.includes(value as ReasoningEffortSetting);
}

export function normalizeReasoningEffort(
  value: unknown,
  fallback: ReasoningEffortSetting,
): ReasoningEffortSetting {
  return isReasoningEffortSetting(value) ? value : fallback;
}

export function normalizeName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const name = value.trim();
  if (!name || name.length > 40) return fallback;
  return name;
}

export function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/** 归一化落盘的远端连接：只保留结构合法的条目，凭证引用原样保留 */
function normalizeRemoteConnections(value: unknown[]): import("@hl/contracts").RemoteConnection[] {
  const out: import("@hl/contracts").RemoteConnection[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id.trim() : "";
    const host = typeof c.host === "string" ? c.host.trim() : "";
    if (!id || !host) continue;
    const port = typeof c.port === "number" ? Math.trunc(c.port) : Number(c.port);
    const auth =
      c.auth === "privateKey" || c.auth === "agent" ? c.auth : "password";
    out.push({
      id,
      host,
      port: Number.isFinite(port) && port > 0 && port <= 65535 ? port : 22,
      user: typeof c.user === "string" ? c.user.trim() : "root",
      name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : host,
      auth,
      ...(typeof c.credentialRef === "string" && c.credentialRef.trim()
        ? { credentialRef: c.credentialRef.trim() }
        : {}),
      ...(typeof c.passphraseRef === "string" && c.passphraseRef.trim()
        ? { passphraseRef: c.passphraseRef.trim() }
        : {}),
      ...(typeof c.timeoutSeconds === "number" && c.timeoutSeconds > 0
        ? { timeoutSeconds: Math.min(300, Math.trunc(c.timeoutSeconds)) }
        : {}),
      ...(typeof c.createdAt === "number" ? { createdAt: c.createdAt } : {}),
      ...(typeof c.updatedAt === "number" ? { updatedAt: c.updatedAt } : {}),
    });
  }
  return out;
}

/** 运行环境只接受 windows / wsl / remote；非 Windows 宿主没有 WSL，一律归到本机环境 */
export function normalizeWorkspaceEnv(
  value: unknown,
  fallback: WorkspaceEnvironment = "windows",
): WorkspaceEnvironment {
  if (value === "remote") return "remote";
  if (process.platform !== "win32") return "windows";
  return value === "wsl" || value === "windows" || value === "remote" ? value : fallback;
}

/**
 * 返回宿主真正可用的工作环境：WSL 不可用（或根本不是 Windows）时回退到本机。
 * 用于对外视图，避免旧配置里残留的 wsl 值与界面选项不一致。
 */
export function availableWorkspaceEnv(
  value: WorkspaceEnvironment,
  options: { platform?: string; wslSupported?: boolean } = {},
): WorkspaceEnvironment {
  const platform = options.platform ?? process.platform;
  if (value === "wsl" && !(platform === "win32" && options.wslSupported)) return "windows";
  return value;
}

/**
 * 写入磁盘前把环境收成宿主真正可用的值。
 * normalizeWorkspaceEnv 在 Windows 上会保留 wsl；WSL 不可用时这里再落到 windows。
 */
export function persistedWorkspaceEnv(
  value: unknown,
  fallback: WorkspaceEnvironment,
  options: { platform?: string; wslSupported?: boolean } = {},
): WorkspaceEnvironment {
  const platform = options.platform ?? process.platform;
  // remote 与宿主平台无关，任何平台都保留
  if (value === "remote") return "remote";
  // value 明确指定时尊重它（允许从 remote 切回 windows）；未指定时才沿用 fallback，
  // 否则非 Windows 宿主上任何局部设置保存都会把 remote 夹成 windows。
  const requested = value === "wsl" || value === "windows" ? value : undefined;
  const chosen =
    requested ??
    (fallback === "wsl" || fallback === "windows" || fallback === "remote" ? fallback : "windows");
  // WSL 只在 Windows 宿主可用
  const normalized = platform !== "win32" && chosen === "wsl" ? "windows" : chosen;
  return availableWorkspaceEnv(normalized, { platform, wslSupported: options.wslSupported });
}

export async function resolveWorkspace(
  value: unknown,
  environment: WorkspaceEnvironment = "windows",
): Promise<string> {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("workspace is required");
  }
  const trimmed = value.trim();
  if (environment === "remote") {
    // 远端目录在 SSH 另一侧，宿主侧无法校验存在性；只接受绝对路径（POSIX 风格）。
    // 真正的存在性在创建连接、列目录与运行时校验。
    if (!trimmed.startsWith("/")) {
      throw new Error("Remote workspace must be an absolute path, e.g. /home/you/project");
    }
    return path.posix.normalize(trimmed);
  }
  if (environment === "wsl") {
    // 允许直接粘贴资源管理器里的 \\wsl$\... UNC 路径，统一转回 Linux 路径
    const unc = isWslUncPath(trimmed) ? wslUncToLinux(trimmed) : null;
    const source = unc ?? trimmed;
    const distro = await wslDistroAsync();
    // WSL 下 ~ 是该发行版用户的 home，不能用 Windows 的 os.homedir()
    const expanded =
      source === "~" || source.startsWith("~/")
        ? `${await wslHomeAsync(distro)}${source === "~" ? "" : source.slice(1)}`
        : source;
    if (!expanded.startsWith("/")) {
      throw new Error("WSL workspace must be an absolute Linux path, e.g. /home/you/project");
    }
    if (!(await wslDirectoryExistsAsync(expanded, distro))) {
      throw new Error("workspace must be an existing directory in WSL");
    }
    return expanded;
  }
  const expanded = expandHome(trimmed);
  if (!path.isAbsolute(expanded)) {
    throw new Error("workspace must be an absolute path");
  }
  const resolved = path.resolve(expanded);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error("workspace must be an existing directory");
  }
  return resolved;
}

async function loadWorkspace(
  value: unknown,
  fallback: string,
  environment: WorkspaceEnvironment = "windows",
): Promise<string> {
  try {
    return await resolveWorkspace(value, environment);
  } catch {
    return fallback;
  }
}

// 已下沉到 @hl/harness，此处重导出保持 host 内部引用兼容。
import { atomicWriteJson } from "@hl/harness";
import type { BotSettings, ModelEntry } from "./state-types.ts";
export type { BotSettings, ModelEntry } from "./state-types.ts";
export { atomicWriteJson };

export class SettingsStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "settings.json");
  }

  /** 启动早期只读取运行环境配置（无头浏览器/向量检索），避免重复解析模型与工作区。 */
  async loadRuntime(): Promise<RuntimeSettings> {
    const base = defaultRuntimeSettings();
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, unknown>;
      return normalizeRuntimeSettings(raw.runtime, base);
    } catch {
      return base;
    }
  }

  async load(fallback: {
    provider: ModelProvider;
    model: string;
    baseUrl: string;
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
  }): Promise<GlobalSettings> {
    const base: GlobalSettings = {
      schemaVersion: 2,
      models: [
        {
          name: fallback.model,
          provider: fallback.provider,
          model: fallback.model,
          baseUrl: fallback.baseUrl,
        },
      ],
      model: fallback.model,
      defaultMaxSteps: fallback.maxSteps,
      defaultMaxToolCalls: fallback.maxToolCalls,
      defaultWorkspace: fallback.workspace,
      defaultWorkspaceEnv: "windows",
      hostName: "hl",
      fallbackModel: (process.env.HL_FALLBACK_MODEL ?? "").trim().slice(0, 80),
      fastModel: (process.env.HL_FAST_MODEL ?? "").trim().slice(0, 80),
      uiFontSize: "md",
      uiTheme: "dark",
      computer: { ...DEFAULT_COMPUTER_SETTINGS },
      voice: {
        ...DEFAULT_VOICE_SETTINGS,
        vad: { ...DEFAULT_VOICE_VAD },
        stt: { ...DEFAULT_VOICE_STT },
        tts: { ...DEFAULT_VOICE_TTS },
        realtime: { ...DEFAULT_VOICE_REALTIME },
      },
      runtime: defaultRuntimeSettings(),
    };
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, unknown>;
      const legacy = Array.isArray(raw.models);
      let models: ModelEntry[];
      if (legacy) {
        models = normalizeModelEntries(raw.models, base.models, fallback);
      } else {
        models = normalizeModelEntries(raw.models, base.models, fallback);
      }
      const model = normalizeModel(raw.model, models[0]?.name ?? fallback.model);
      const defaultMaxSteps = normalizeLimit(raw.defaultMaxSteps, fallback.maxSteps, 1, MAX_STEPS_LIMIT);
      const defaultMaxToolCalls = normalizeLimit(
        raw.defaultMaxToolCalls,
        fallback.maxToolCalls,
        0,
        MAX_TOOL_CALLS_LIMIT,
      );
      const defaultWorkspaceEnv = normalizeWorkspaceEnv(raw.defaultWorkspaceEnv, "windows");
      const defaultWorkspace = await loadWorkspace(
        raw.defaultWorkspace,
        fallback.workspace,
        defaultWorkspaceEnv,
      );
      return {
        schemaVersion: 2,
        models,
        model: models.some((entry) => entry.name === model) ? model : (models[0]?.name ?? fallback.model),
        defaultMaxSteps,
        defaultMaxToolCalls,
        defaultWorkspace,
        defaultWorkspaceEnv,
        hostName: normalizeName(raw.hostName, "hl"),
        fallbackModel:
          typeof raw.fallbackModel === "string"
            ? raw.fallbackModel.trim().slice(0, 80)
            : base.fallbackModel,
        fastModel:
          typeof raw.fastModel === "string"
            ? raw.fastModel.trim().slice(0, 80)
            : base.fastModel,
        uiFontSize: normalizeFontSize(raw.uiFontSize),
        uiTheme: normalizeTheme(raw.uiTheme),
        computer: normalizeComputerSettings(raw.computer, base.computer),
        voice: normalizeVoiceSettings(raw.voice, base.voice),
        runtime: normalizeRuntimeSettings(raw.runtime, base.runtime),
        ...(typeof raw.defaultWorkspaceConnectionId === "string" && raw.defaultWorkspaceConnectionId.trim()
          ? { defaultWorkspaceConnectionId: raw.defaultWorkspaceConnectionId.trim() }
          : {}),
        ...(Array.isArray(raw.remoteConnections)
          ? { remoteConnections: normalizeRemoteConnections(raw.remoteConnections) }
          : {}),
      };
    } catch {
      return base;
    }
  }

  async save(settings: GlobalSettings): Promise<void> {
    await atomicWriteJson(this.file, settings);
  }
}

const MODEL_PROVIDERS: ModelProvider[] = [
  "deepseek",
  "openai",
  "opencode-go",
  "qwen",
  "kimi",
  "mimo",
  "claude",
  "google",
  "ollama",
];

export function isModelProvider(value: unknown): value is ModelProvider {
  return MODEL_PROVIDERS.includes(value as ModelProvider);
}

/** 模型单价：非负有限数；0 表示免费，超过 1e6 视为无效。 */
function readUnitPrice(input: unknown): number | undefined {
  return typeof input === "number" && Number.isFinite(input) && input >= 0 && input <= 1_000_000
    ? input
    : undefined;
}

/** 附加请求头：限 16 条，键限 header token，值为非空短字符串（不放密钥，密钥仍走 apiKey） */
export function normalizeModelHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= 16) break;
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) continue;
    if (typeof raw !== "string") continue;
    const val = raw.trim();
    if (!val || val.length > 400) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 校验并归一化单个价格档：input/output 必填，命中价可选（缺省回落到未命中价） */
function normalizePriceTier(value: unknown): UsagePriceTier | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const inputPerMillion = readUnitPrice(raw.inputPerMillion);
  const outputPerMillion = readUnitPrice(raw.outputPerMillion);
  if (inputPerMillion === undefined || outputPerMillion === undefined) return undefined;
  const cacheReadPerMillion = readUnitPrice(raw.cacheReadPerMillion);
  return {
    inputPerMillion,
    ...(cacheReadPerMillion === undefined ? {} : { cacheReadPerMillion }),
    outputPerMillion,
  };
}

export function normalizeModelPricing(value: unknown): UsagePricing | undefined {
  const offPeak = normalizePriceTier(value);
  if (!offPeak) return undefined;
  if (offPeak.inputPerMillion === 0 && offPeak.outputPerMillion === 0) return undefined;
  const raw = value as Record<string, unknown>;
  const peak = normalizePriceTier(raw.peak);
  return {
    ...offPeak,
    ...(peak ? { peak } : {}),
  };
}

export function normalizeModelEntries(
  value: unknown,
  fallback: ModelEntry[],
  defaults: { baseUrl: string; model: string },
): ModelEntry[] {
  if (!Array.isArray(value)) return fallback;
  const out: ModelEntry[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      // v1 迁移：纯字符串模型名
      const name = item.trim();
      if (!name || name.length > 80 || out.some((entry) => entry.name === name)) continue;
      out.push({ name, provider: "deepseek", model: name, baseUrl: defaults.baseUrl });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
    const provider = isModelProvider(raw.provider) ? raw.provider : "deepseek";
    if (!name || name.length > 80 || !model || model.length > 120 || !/^https?:\/\//.test(baseUrl)) continue;
    if (out.some((entry) => entry.name === name)) continue;
    const apiKey = typeof raw.apiKey === "string" && raw.apiKey.trim() ? raw.apiKey.trim() : undefined;
    // 备用 key 只接受 vault 引用，拒绝明文，避免密钥落盘到 settings.json
    const fallbackApiKeyRef =
      typeof raw.fallbackApiKeyRef === "string" && raw.fallbackApiKeyRef.trim().startsWith("vault://")
        ? raw.fallbackApiKeyRef.trim()
        : undefined;
    const supportsImages =
      typeof raw.supportsImages === "boolean" ? raw.supportsImages : undefined;
    const supportsVideo =
      typeof raw.supportsVideo === "boolean" ? raw.supportsVideo : undefined;
    const videoTransport =
      raw.videoTransport === "auto" ||
      raw.videoTransport === "openai-video-url" ||
      raw.videoTransport === "gemini-files" ||
      raw.videoTransport === "none"
        ? raw.videoTransport
        : undefined;
    const videoMaxBytes =
      typeof raw.videoMaxBytes === "number" &&
      Number.isFinite(raw.videoMaxBytes) &&
      raw.videoMaxBytes >= 1024 * 1024 &&
      raw.videoMaxBytes <= 1024 * 1024 * 1024
        ? Math.floor(raw.videoMaxBytes)
        : undefined;
    const contextWindow =
      typeof raw.contextWindow === "number" &&
      Number.isFinite(raw.contextWindow) &&
      raw.contextWindow >= 4_000 &&
      raw.contextWindow <= 20_000_000
        ? Math.floor(raw.contextWindow)
        : undefined;
    const pricing = normalizeModelPricing(raw.pricing);
    const headers = normalizeModelHeaders(raw.headers);
    out.push({
      name,
      provider,
      model,
      baseUrl,
      apiKey,
      ...(fallbackApiKeyRef ? { fallbackApiKeyRef } : {}),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(supportsVideo === undefined ? {} : { supportsVideo }),
      ...(videoTransport === undefined ? {} : { videoTransport }),
      ...(videoMaxBytes === undefined ? {} : { videoMaxBytes }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(pricing ? { pricing } : {}),
      ...(headers ? { headers } : {}),
    });
  }
  return out.length ? out : fallback;
}

export class BotSettingsStore {
  private readonly file: string;

  constructor(root: string, botId: string) {
    this.file = path.join(root, "bots", botId, "settings.json");
  }

  async load(fallback: BotSettings): Promise<BotSettings> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<BotSettings>;
      const rawWorkspace = typeof parsed.workspace === "string" ? parsed.workspace : fallback.workspace;
      // 旧配置可能把 WSL UNC 路径存成 windows 环境；按路径自动纠正
      const workspaceEnv = isWslUncPath(rawWorkspace)
        ? "wsl"
        : normalizeWorkspaceEnv(parsed.workspaceEnv, fallback.workspaceEnv ?? "windows");
      return {
        schemaVersion: 1,
        name: normalizeName(parsed.name, fallback.name),
        avatar: normalizeAvatar(parsed.avatar) ?? fallback.avatar,
        workspace: await loadWorkspace(parsed.workspace, fallback.workspace, workspaceEnv),
        workspaceEnv,
        model: normalizeModel(parsed.model, fallback.model),
        ...(typeof parsed.computerModel === "string" && parsed.computerModel.trim()
          ? { computerModel: parsed.computerModel.trim().slice(0, 120) }
          : fallback.computerModel
            ? { computerModel: fallback.computerModel }
            : {}),
        maxSteps: normalizeLimit(parsed.maxSteps, fallback.maxSteps, 1, MAX_STEPS_LIMIT),
        maxToolCalls: normalizeLimit(
          parsed.maxToolCalls,
          fallback.maxToolCalls,
          0,
          MAX_TOOL_CALLS_LIMIT,
        ),
        contextChars: normalizeContextChars(parsed.contextChars, fallback.contextChars),
        enabledTools: normalizeToolList(parsed.enabledTools) ?? fallback.enabledTools,
        enabledSkills: normalizeToolList(parsed.enabledSkills) ?? fallback.enabledSkills,
        enabledSkillsWsl: normalizeToolList(parsed.enabledSkillsWsl) ?? fallback.enabledSkillsWsl,
        skillDirs: normalizeSkillDirs(parsed.skillDirs, "windows") ?? fallback.skillDirs,
        skillDirsWsl: normalizeSkillDirs(parsed.skillDirsWsl, "wsl") ?? fallback.skillDirsWsl,
        enabledConnectors: normalizeToolList(parsed.enabledConnectors) ?? fallback.enabledConnectors,
        enabledMcpServers: normalizeToolList(parsed.enabledMcpServers) ?? fallback.enabledMcpServers,
        enabledMcpTools: normalizeToolList(parsed.enabledMcpTools) ?? fallback.enabledMcpTools,
        reasoningEffort: normalizeReasoningEffort(
          parsed.reasoningEffort,
          fallback.reasoningEffort,
        ),
        codeAgent: normalizeCodeAgent(parsed.codeAgent) ?? fallback.codeAgent,
        codeAgentCapabilities:
          normalizeCodeAgentCapabilities(parsed.codeAgentCapabilities) ??
          fallback.codeAgentCapabilities,
        codeAgentCapabilitiesWsl:
          normalizeCodeAgentCapabilities(parsed.codeAgentCapabilitiesWsl) ??
          fallback.codeAgentCapabilitiesWsl,
        ...(typeof parsed.workspaceConnectionId === "string" && parsed.workspaceConnectionId.trim()
          ? { workspaceConnectionId: parsed.workspaceConnectionId.trim() }
          : fallback.workspaceConnectionId
            ? { workspaceConnectionId: fallback.workspaceConnectionId }
            : {}),
        enabledSkillsRemote:
          normalizeToolList(parsed.enabledSkillsRemote) ?? fallback.enabledSkillsRemote,
        skillDirsRemote:
          normalizeSkillDirs(parsed.skillDirsRemote, "remote") ?? fallback.skillDirsRemote,
        codeAgentCapabilitiesRemote:
          normalizeCodeAgentCapabilities(parsed.codeAgentCapabilitiesRemote) ??
          fallback.codeAgentCapabilitiesRemote,
        autoOpenRemoteDesktop:
          typeof parsed.autoOpenRemoteDesktop === "boolean"
            ? parsed.autoOpenRemoteDesktop
            : (fallback.autoOpenRemoteDesktop ?? false),
        learnFromDelegation:
          typeof parsed.learnFromDelegation === "boolean"
            ? parsed.learnFromDelegation
            : (fallback.learnFromDelegation ?? true),
        ui: normalizeUi(parsed.ui) ?? fallback.ui,
      };
    } catch {
      return { ...fallback, schemaVersion: 1 };
    }
  }

  /**
   * 只读取 Bot 启用的连接器列表，用于统计「几个 Bot 可用」。
   * 刻意跳过工作区校验：校验 WSL 路径会同步调用 wsl.exe，一个 Bot 就要几百毫秒。
   * 文件缺失或损坏时返回 undefined，与完整 load() 的兜底语义一致（表示全部可用）。
   */
  async loadEnabledConnectors(): Promise<string[] | undefined> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as {
        enabledConnectors?: unknown;
      };
      return normalizeToolList(raw.enabledConnectors);
    } catch {
      return undefined;
    }
  }

  async save(settings: BotSettings): Promise<void> {
    await atomicWriteJson(this.file, settings);
  }
}
