import type { ReasoningEffort } from "@hl/ai";
import {
  createHarness,
  isWslUncPath,
  McpManager,
  type AppConfig,
  type SkillRegistry,
} from "@hl/harness";
import type {
  BotSettingsView,
  CodeAgentCapabilitySettings,
  CodeAgentProvider,
  CodeAgentProviderView,
  CodeAgentSettings,
  ConversationMeta,
  ComputerUseSettingsView,
  HostEvent,
  RuntimeSettings,
  ServerEvent,
  SettingsView,
} from "@hl/contracts";
import { COMPUTER_TASK_TOOL_NAME } from "@hl/contracts";
import type { BotRegistry } from "./bots.ts";
import {
  isReasoningEffortSetting,
  MAX_STEPS_LIMIT,
  MAX_TOOL_CALLS_LIMIT,
  normalizeAvatar,
  normalizeComputerSettings,
  normalizeVoiceSettings,
  normalizeUi,
  normalizeModelEntries,
  normalizeName,
  normalizeToolList,
  persistedWorkspaceEnv,
  resolveWorkspace,
  type BotSettings,
  type ModelEntry,
  type SettingsStore,
} from "./settings.ts";
import { adapterFor, ensureGitRepo, isProvider } from "@hl/code-agents";
import { SkillLibraryError, type SkillLibrary } from "./skills.ts";
import { HttpError } from "@hl/contracts";
import type { ConversationState, RuntimeOptions } from "@hl/domain-bots";

type ConnectorToolPackage = { id: string };

const COMPUTER_PATCH_FIELDS = new Set([
  "mode",
  "aiCanChangeMode",
  "defaultScale",
  "typingIntervalMs",
  "inputSpeed",
  "scrollUnits",
  "stopHotkey",
  "takeoverMinutes",
  "takeoverMessage",
  "approveObserve",
  "showTakeoverBanner",
  "cdpPort",
  "toolMode",
]);

/** 严格校验电脑操作设置的 PATCH 内容：字段未知或类型/范围不合法直接 422，避免拼写错误被静默忽略 */
function validateComputerPatch(raw: Record<string, unknown>): void {
  const bad = (field: string, detail: string): never => {
    throw new HttpError(422, "INVALID_INPUT", `computer.${field} ${detail}`);
  };
  for (const key of Object.keys(raw)) {
    if (!COMPUTER_PATCH_FIELDS.has(key)) bad(key, "是未知字段");
  }
  if (
    raw.mode !== undefined &&
    !["disabled", "readonly", "manual", "auto"].includes(String(raw.mode))
  ) {
    bad("mode", "只能是 disabled / readonly / manual / auto");
  }
  if (raw.toolMode !== undefined && raw.toolMode !== "all" && raw.toolMode !== "lite") {
    bad("toolMode", "只能是 all 或 lite");
  }
  for (const field of ["aiCanChangeMode", "approveObserve", "showTakeoverBanner"]) {
    if (raw[field] !== undefined && typeof raw[field] !== "boolean") {
      bad(field, "必须是布尔值");
    }
  }
  const numberIn = (field: string, min: number, max: number, integer = false): void => {
    const value = raw[field];
    if (value === undefined) return;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    ) {
      bad(field, `必须是 ${min}..${max} 之间的${integer ? "整数" : "数字"}`);
    }
  };
  numberIn("defaultScale", 0.1, 1);
  numberIn("typingIntervalMs", 0, 500, true);
  numberIn("inputSpeed", 0.5, 5);
  numberIn("scrollUnits", 1, 20, true);
  numberIn("takeoverMinutes", 0, 1440, true);
  numberIn("cdpPort", 0, 65535, true);
  if (raw.stopHotkey !== undefined) {
    if (
      typeof raw.stopHotkey !== "string" ||
      !raw.stopHotkey.trim() ||
      raw.stopHotkey.trim().length > 40
    ) {
      bad("stopHotkey", "必须是 1..40 个字符的字符串");
    }
  }
  if (raw.takeoverMessage !== undefined) {
    if (typeof raw.takeoverMessage !== "string" || raw.takeoverMessage.trim().length > 120) {
      bad("takeoverMessage", "必须是不超过 120 个字符的字符串");
    }
  }
}

const RUNTIME_BOOL_FIELDS = [
  "bashEnabled",
  "wslKeepAlive",
  "ocrEnabled",
  "headlessBrowser",
  "searchAllowPrivate",
  "embeddingEnabled",
  "selfImprovementEnabled",
  "p2pEnabled",
] as const;

const RUNTIME_TEXT_FIELDS: ReadonlyArray<readonly [string, number]> = [
  ["wslDistro", 120],
  ["bashPath", 1000],
  ["ocrPython", 1000],
  ["ffmpegPath", 1000],
  ["ffprobePath", 1000],
  ["headlessBrowserProfile", 1000],
  ["embeddingModel", 120],
];

const RUNTIME_URL_FIELDS = ["searchBaseUrl", "embeddingBaseUrl"] as const;

const RUNTIME_PATCH_FIELDS = new Set<string>([
  ...RUNTIME_BOOL_FIELDS,
  ...RUNTIME_TEXT_FIELDS.map(([field]) => field),
  ...RUNTIME_URL_FIELDS,
  "embeddingApiKey",
  "selfImprovementIntervalMs",
  "turnRetention",
]);

/** 严格校验 runtime PATCH；密钥空串表示保留，null 清除。 */
function applyRuntimePatch(current: RuntimeSettings, input: unknown): RuntimeSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(422, "INVALID_INPUT", "runtime must be an object");
  }
  const raw = input as Record<string, unknown>;
  const bad = (field: string, detail: string): never => {
    throw new HttpError(422, "INVALID_INPUT", `runtime.${field} ${detail}`);
  };
  for (const key of Object.keys(raw)) {
    if (!RUNTIME_PATCH_FIELDS.has(key)) bad(key, "是未知字段");
  }
  const next = { ...current } as unknown as Record<string, unknown>;
  for (const field of RUNTIME_BOOL_FIELDS) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== "boolean") bad(field, "必须是布尔值");
    next[field] = raw[field];
  }
  for (const [field, max] of RUNTIME_TEXT_FIELDS) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== "string") bad(field, "必须是字符串");
    const value = (raw[field] as string).trim();
    if (value.length > max) bad(field, `不能超过 ${max} 个字符`);
    next[field] = value;
  }
  for (const field of RUNTIME_URL_FIELDS) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== "string") bad(field, "必须是字符串");
    const value = (raw[field] as string).trim();
    if (value && (value.length > 500 || !/^https?:\/\//i.test(value))) {
      bad(field, "必须为空或 http/https 地址（不超过 500 字符）");
    }
    next[field] = value;
  }
  if (raw.embeddingApiKey !== undefined) {
    if (raw.embeddingApiKey === null) {
      // 用空串作为“已明确清除”的落盘标记，避免下次启动又从环境变量兜底恢复
      next.embeddingApiKey = "";
    } else if (typeof raw.embeddingApiKey !== "string") {
      bad("embeddingApiKey", "必须是字符串或 null");
    } else {
      const value = raw.embeddingApiKey.trim();
      if (value.length > 1000) bad("embeddingApiKey", "不能超过 1000 个字符");
      if (value) next.embeddingApiKey = value;
    }
  }
  if (raw.turnRetention !== undefined) {
    if (
      typeof raw.turnRetention !== "number" ||
      !Number.isInteger(raw.turnRetention) ||
      raw.turnRetention < 20 ||
      raw.turnRetention > 500
    ) {
      bad("turnRetention", "必须是 20..500 的整数");
    }
    next.turnRetention = raw.turnRetention;
  }
  if (raw.selfImprovementIntervalMs !== undefined) {
    if (
      typeof raw.selfImprovementIntervalMs !== "number" ||
      !Number.isFinite(raw.selfImprovementIntervalMs) ||
      raw.selfImprovementIntervalMs < 5_000 ||
      raw.selfImprovementIntervalMs > 86_400_000
    ) {
      bad("selfImprovementIntervalMs", "必须是 5000..86400000 毫秒");
    }
    next.selfImprovementIntervalMs = Math.round(raw.selfImprovementIntervalMs as number);
  }
  return next as unknown as RuntimeSettings;
}

interface Ctx {
  config: AppConfig;
  epoch: string;
  model: string;
  fallbackModel: string;
  fastModel: string;
  models: ModelEntry[];
  defaults: {
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
    workspaceEnv: import("@hl/contracts").WorkspaceEnvironment;
    hostName: string;
    uiFontSize: "sm" | "md" | "lg";
    uiTheme: "light" | "dark" | "system";
  };
  connectorPackagesCache: ConnectorToolPackage[];
  codeAgentViews: CodeAgentProviderView[];
  mcp: McpManager;
  skills: SkillLibrary;
  settings: SettingsStore;
  /** 全局电脑操作设置（内存副本） */
  computerSettings: ComputerUseSettingsView;
  /** 语音通话设置（内存副本，含密钥，仅宿主持有） */
  voiceSettings: import("@hl/contracts").VoiceSettings;
  /** 运行环境与后台任务设置（含向量检索密钥，仅宿主持有） */
  runtimeSettings: RuntimeSettings;
  /** 应用运行配置变化：同步兼容 env、重建受影响 runtime 与后台任务 */
  applyRuntimeSettings(previous: RuntimeSettings): void;
  computerResetProbeCache(botId?: string): void;
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  metaHarness: ReturnType<typeof createHarness>;
  ensureState(botId: string): Promise<ConversationState>;
  modelEntry(name: string): ModelEntry;
  reasoningEffortFor(settings: BotSettings): ReasoningEffort | undefined;
  enabledSkillsFor(profile: BotSettings, env?: import("@hl/contracts").WorkspaceEnvironment, botId?: string): string[];
  prepareBotSkillRegistry(
    profile: BotSettings,
    env: import("@hl/contracts").WorkspaceEnvironment,
  ): Promise<SkillRegistry>;
  codeAgentCapabilitiesFor(
    profile: BotSettings,
    env: import("@hl/contracts").WorkspaceEnvironment,
  ): Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> | undefined;
  enabledMcpServersFor(profile: BotSettings): string[];
  enabledMcpToolsFor(profile: BotSettings): string[];
  enabledConnectorsFor(profile: BotSettings): string[];
  availableToolsFor(botId: string): Array<{ name: string; risk: string; description: string }>;
  botSettingsView(botId: string): BotSettingsView;
  settingsView(): SettingsView;
  metaOf(state: ConversationState): ConversationMeta;
  replaceRuntime(state: ConversationState, options?: RuntimeOptions): void;
  refreshRuntimeContext(state: ConversationState, query?: string, extraSections?: string[]): void;
  rebuildAllRuntimes(): void;
  rebuildChangedRuntimes(): void;
  refreshFallbackKeys(): Promise<void>;
  loadIdentity(botId: string): Promise<void>;
  mcpServerNames(): string[];
  broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void;
  broadcastHost(event: HostEvent): void;
  remoteRegistry(): import("./remote-registry.ts").RemoteRegistry;
}

/** 全局设置与单 Bot 设置：校验、落盘、重建 runtime。 */
export const settingsApi = {
  async updateSettings(this: Ctx, input: {
    models?: unknown;
    model?: unknown;
    fallbackModel?: unknown;
    fastModel?: unknown;
    defaultMaxSteps?: unknown;
    defaultMaxToolCalls?: unknown;
    defaultWorkspace?: unknown;
    defaultWorkspaceEnv?: unknown;
    hostName?: unknown;
    uiFontSize?: unknown;
    uiTheme?: unknown;
    computer?: unknown;
    voice?: unknown;
    runtime?: unknown;
  }): Promise<SettingsView> {
    let fallbackChanged = false;
    let fastChanged = false;
    const previousRuntime = this.runtimeSettings;
    let nextModels = this.models;
    if (input.models !== undefined) {
      if (!Array.isArray(input.models)) {
        throw new HttpError(422, "INVALID_INPUT", "models must be an array");
      }
      // 编辑时未重新填写 apiKey 的条目，保留原 key
      const merged = input.models.map((item) => {
        if (!item || typeof item !== "object") return item;
        const raw = item as Record<string, unknown>;
        const name = typeof raw.name === "string" ? raw.name.trim() : "";
        const existing = this.models.find((entry) => entry.name === name);
        const apiKey =
          typeof raw.apiKey === "string" && raw.apiKey.trim()
            ? raw.apiKey.trim()
            : existing?.apiKey;
        // 备用 key 引用：传 vault:// 字符串则采用，传空串表示清除，未传则保留原值。
        // normalizeModelEntries 会再次校验只允许 vault:// 引用，明文一律丢弃。
        const fallbackApiKeyRef = raw.fallbackApiKeyRef;
        const resolvedRef =
          fallbackApiKeyRef === undefined
            ? existing?.fallbackApiKeyRef
            : fallbackApiKeyRef;
        // headers：前端未提交该字段时保留原值；显式传 {} 可清除
        const headers = raw.headers === undefined ? existing?.headers : raw.headers;
        const contextWindow =
          raw.contextWindow === undefined ? existing?.contextWindow : raw.contextWindow;
        return {
          ...raw,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          apiKey,
          ...(resolvedRef ? { fallbackApiKeyRef: resolvedRef } : {}),
          ...(headers !== undefined ? { headers } : {}),
        };
      });
      const normalized = normalizeModelEntries(merged, this.models, {
        baseUrl: this.config.baseUrl,
        model: this.config.model,
      });
      if (normalized.length === 0) {
        throw new HttpError(422, "INVALID_INPUT", "at least one model is required");
      }
      nextModels = normalized;
    }

    let nextModel = this.model;
    if (input.model !== undefined) {
      if (
        typeof input.model !== "string" ||
        !nextModels.some((entry) => entry.name === input.model)
      ) {
        throw new HttpError(422, "INVALID_INPUT", "unknown model");
      }
      nextModel = input.model;
    } else if (!nextModels.some((entry) => entry.name === nextModel)) {
      nextModel = nextModels[0]?.name ?? nextModel;
    }

    const nextDefaults = { ...this.defaults };
    if (input.defaultMaxSteps !== undefined) {
      if (
        typeof input.defaultMaxSteps !== "number" ||
        !Number.isInteger(input.defaultMaxSteps) ||
        input.defaultMaxSteps < 1 ||
        input.defaultMaxSteps > MAX_STEPS_LIMIT
      ) {
        throw new HttpError(422, "INVALID_INPUT", `defaultMaxSteps must be 1..${MAX_STEPS_LIMIT}`);
      }
      nextDefaults.maxSteps = input.defaultMaxSteps;
    }
    if (input.defaultMaxToolCalls !== undefined) {
      if (
        typeof input.defaultMaxToolCalls !== "number" ||
        !Number.isInteger(input.defaultMaxToolCalls) ||
        input.defaultMaxToolCalls < 0 ||
        input.defaultMaxToolCalls > MAX_TOOL_CALLS_LIMIT
      ) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          `defaultMaxToolCalls must be 0..${MAX_TOOL_CALLS_LIMIT}`,
        );
      }
      nextDefaults.maxToolCalls = input.defaultMaxToolCalls;
    }
    if (input.defaultWorkspaceEnv !== undefined) {
      nextDefaults.workspaceEnv = persistedWorkspaceEnv(input.defaultWorkspaceEnv, "windows", {
        wslSupported: this.skills.wslSupported(),
      });
    }
    if (input.defaultWorkspace !== undefined) {
      try {
        nextDefaults.workspace = await resolveWorkspace(
          input.defaultWorkspace,
          nextDefaults.workspaceEnv,
        );
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_WORKSPACE",
          error instanceof Error ? error.message : "invalid workspace",
        );
      }
    }
    if (input.hostName !== undefined) {
      if (typeof input.hostName !== "string" || !input.hostName.trim() || input.hostName.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "hostName must be 1..40 chars");
      }
      nextDefaults.hostName = input.hostName.trim();
    }
    if (input.uiFontSize !== undefined) {
      if (input.uiFontSize !== "sm" && input.uiFontSize !== "md" && input.uiFontSize !== "lg") {
        throw new HttpError(422, "INVALID_INPUT", "uiFontSize must be sm, md or lg");
      }
      nextDefaults.uiFontSize = input.uiFontSize;
    }
    if (input.uiTheme !== undefined) {
      if (input.uiTheme !== "light" && input.uiTheme !== "dark" && input.uiTheme !== "system") {
        throw new HttpError(422, "INVALID_INPUT", "uiTheme must be light, dark or system");
      }
      nextDefaults.uiTheme = input.uiTheme;
    }
    if (input.fallbackModel !== undefined) {
      if (typeof input.fallbackModel !== "string" || input.fallbackModel.length > 80) {
        throw new HttpError(422, "INVALID_INPUT", "fallbackModel must be a short string");
      }
      const name = input.fallbackModel.trim();
      if (name && !nextModels.some((entry) => entry.name === name)) {
        throw new HttpError(422, "INVALID_INPUT", "fallbackModel must exist in the model pool");
      }
      fallbackChanged = name !== this.fallbackModel;
      this.fallbackModel = name;
    }

    if (input.fastModel !== undefined) {
      if (typeof input.fastModel !== "string" || input.fastModel.length > 80) {
        throw new HttpError(422, "INVALID_INPUT", "fastModel must be a short string");
      }
      const name = input.fastModel.trim();
      if (name && !nextModels.some((entry) => entry.name === name)) {
        throw new HttpError(422, "INVALID_INPUT", "fastModel must exist in the model pool");
      }
      fastChanged = name !== this.fastModel;
      this.fastModel = name;
    }

    let computerChanged = false;
    if (input.computer !== undefined) {
      if (!input.computer || typeof input.computer !== "object" || Array.isArray(input.computer)) {
        throw new HttpError(422, "INVALID_INPUT", "computer must be an object");
      }
      const raw = input.computer as Record<string, unknown>;
      validateComputerPatch(raw);
      const next = normalizeComputerSettings(
        { ...this.computerSettings, ...raw },
        this.computerSettings,
      );
      computerChanged = JSON.stringify(next) !== JSON.stringify(this.computerSettings);
      this.computerSettings = next;
    }

    let voiceChanged = false;
    if (input.voice !== undefined) {
      if (!input.voice || typeof input.voice !== "object" || Array.isArray(input.voice)) {
        throw new HttpError(422, "INVALID_INPUT", "voice must be an object");
      }
      const rawVoice = input.voice as Record<string, unknown>;
      const prev = this.voiceSettings;
      // 合并一节语音配置：未传字段保留旧值；apiKey 非空替换、null/clearApiKey=true 清除、留空保留
      const mergeSection = <T extends object>(rawSection: unknown, existing: T): T => {
        if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) {
          return { ...existing };
        }
        const incoming = { ...(rawSection as Record<string, unknown>) };
        const clear = incoming.clearApiKey === true || incoming.apiKey === null;
        const keyValue = typeof incoming.apiKey === "string" ? incoming.apiKey.trim() : "";
        delete incoming.clearApiKey;
        delete incoming.hasApiKey;
        delete incoming.ready;
        delete incoming.apiKey;
        const merged: Record<string, unknown> = { ...existing, ...incoming };
        const existingKey = (existing as { apiKey?: unknown }).apiKey;
        if (clear) delete merged.apiKey;
        else if (keyValue) merged.apiKey = keyValue;
        else if (typeof existingKey === "string" && existingKey) merged.apiKey = existingKey;
        else delete merged.apiKey;
        return merged as T;
      };
      const rawVad =
        rawVoice.vad && typeof rawVoice.vad === "object" && !Array.isArray(rawVoice.vad)
          ? (rawVoice.vad as Record<string, unknown>)
          : {};
      const next = normalizeVoiceSettings(
        {
          ...prev,
          ...rawVoice,
          vad: { ...prev.vad, ...rawVad },
          stt: mergeSection(rawVoice.stt, prev.stt),
          tts: mergeSection(rawVoice.tts, prev.tts),
          realtime: mergeSection(rawVoice.realtime, prev.realtime),
        },
        prev,
      );
      voiceChanged = JSON.stringify(next) !== JSON.stringify(prev);
      this.voiceSettings = next;
    }

    let runtimeChanged = false;
    if (input.runtime !== undefined) {
      const nextRuntime = applyRuntimePatch(this.runtimeSettings, input.runtime);
      runtimeChanged = JSON.stringify(nextRuntime) !== JSON.stringify(previousRuntime);
      this.runtimeSettings = nextRuntime;
    }

    const modelsChanged = JSON.stringify(nextModels) !== JSON.stringify(this.models);
    const previousModel = this.model;
    this.models = nextModels;
    this.model = nextModel;
    this.defaults = nextDefaults;

    if (modelsChanged) {
      // 备用 key 引用可能变了：重新解密到内存缓存，再重建 runtime 让新 provider 生效
      await this.refreshFallbackKeys();
      this.rebuildChangedRuntimes();
    } else {
      this.metaHarness.runtime.setModel(this.modelEntry(this.model).model);
    }

    if (fallbackChanged || fastChanged) this.rebuildChangedRuntimes();
    if (computerChanged) {
      this.rebuildChangedRuntimes();
      this.computerResetProbeCache();
    }

    if (nextModel !== previousModel) {
      for (const state of this.states.values()) {
        if (state.profile.model !== previousModel) continue;
        state.profile.model = nextModel;
        await state.botSettings.save(state.profile).catch(() => undefined);
      }
      this.rebuildChangedRuntimes();
    }
    if (runtimeChanged) this.applyRuntimeSettings(previousRuntime);

    await this.settings.save({
      schemaVersion: 2,
      models: this.models,
      model: this.model,
      fallbackModel: this.fallbackModel,
      fastModel: this.fastModel,
      defaultMaxSteps: this.defaults.maxSteps,
      defaultMaxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      defaultWorkspaceEnv: this.defaults.workspaceEnv,
      remoteConnections: this.remoteRegistry().toPersisted(),
      hostName: this.defaults.hostName,
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
      computer: this.computerSettings,
      voice: this.voiceSettings,
      runtime: this.runtimeSettings,
    });
    return this.settingsView();
  },

  /** 每 Bot 设置：名字、工作目录、选用模型、人格 */
  async updateBotSettings(
    this: Ctx,
    botId: string,
    input: {
      name?: unknown;
      avatar?: unknown;
      group?: unknown;
      purpose?: unknown;
      specialties?: unknown;
      capability?: unknown;
      workspace?: unknown;
      workspaceEnv?: unknown;
      model?: unknown;
      computerModel?: unknown;
      soul?: unknown;
      maxSteps?: unknown;
      maxToolCalls?: unknown;
      enabledTools?: unknown;
      enabledSkills?: unknown;
      enabledSkillsWsl?: unknown;
      enabledSkillsRemote?: unknown;
      skillDirs?: unknown;
      skillDirsWsl?: unknown;
      skillDirsRemote?: unknown;
      workspaceConnectionId?: unknown;
      enabledConnectors?: unknown;
      enabledMcpServers?: unknown;
      enabledMcpTools?: unknown;
      contextChars?: unknown;
      reasoningEffort?: unknown;
      codeAgent?: unknown;
      codeAgentCapabilities?: unknown;
      codeAgentCapabilitiesWsl?: unknown;
      codeAgentCapabilitiesRemote?: unknown;
      autoOpenRemoteDesktop?: unknown;
      learnFromDelegation?: unknown;
      ui?: unknown;
    },
  ): Promise<BotSettingsView> {
    const state = await this.ensureState(botId);
    const profile = { ...state.profile };
    let soulChanged = false;

    if (input.soul !== undefined) {
      if (typeof input.soul !== "string") {
        throw new HttpError(422, "INVALID_INPUT", "soul must be a string");
      }
      const definition = (await this.registry.get(botId)) ?? { name: profile.name, id: botId };
      try {
        await this.registry.writeSoul(botId, input.soul);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          error instanceof Error ? error.message : "invalid soul",
        );
      }
      await this.loadIdentity(botId);
      // definition 可能已被 readSoul 生成
      void definition;
      soulChanged = true;
    }

    if (input.name !== undefined) {
      if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "name must be a non-empty string");
      }
      profile.name = normalizeName(input.name, profile.name);
    }

    if (input.avatar !== undefined) {
      if (input.avatar === null) {
        delete profile.avatar;
      } else {
        const avatar = normalizeAvatar(input.avatar);
        if (!avatar) {
          throw new HttpError(422, "INVALID_INPUT", "avatar must be a supported shape and color");
        }
        profile.avatar = avatar;
      }
    }

    if (input.ui !== undefined) {
      if (input.ui === null) {
        delete profile.ui;
      } else {
        const ui = normalizeUi(input.ui);
        if (!ui) {
          throw new HttpError(422, "INVALID_INPUT", "ui descriptor is invalid");
        }
        profile.ui = ui;
      }
    }

    if (input.group !== undefined) {
      if (typeof input.group !== "string" || input.group.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "group must be at most 40 characters");
      }
      const definition = await this.registry.setGroup(botId, input.group.trim() || undefined);
      state.group = definition.group;
    }

    if (input.specialties !== undefined) {
      if (!Array.isArray(input.specialties) || input.specialties.some((item) => typeof item !== "string")) {
        throw new HttpError(422, "INVALID_INPUT", "specialties must be an array of strings");
      }
      try {
        await this.registry.setSpecialties(botId, input.specialties as string[]);
        await (this as unknown as { refreshBotProfiles?: () => Promise<void> }).refreshBotProfiles?.();
      } catch (error) {
        throw new HttpError(422, "INVALID_INPUT", error instanceof Error ? error.message : "invalid specialties");
      }
    }

    if (input.capability !== undefined) {
      if (!input.capability || typeof input.capability !== "object" || Array.isArray(input.capability)) {
        throw new HttpError(422, "INVALID_INPUT", "capability must be an object");
      }
      try {
        await this.registry.setCapability(botId, input.capability as Partial<import("@hl/contracts").BotCapabilityPack>);
        await (this as unknown as { refreshBotProfiles?: () => Promise<void> }).refreshBotProfiles?.();
      } catch (error) {
        throw new HttpError(422, "INVALID_INPUT", error instanceof Error ? error.message : "invalid capability");
      }
    }

    if (input.purpose !== undefined) {
      if (typeof input.purpose !== "string" || input.purpose.trim().length > 200) {
        throw new HttpError(422, "INVALID_INPUT", "purpose must be at most 200 characters");
      }
      const nextPurpose = input.purpose.trim();
      const existing = await this.registry.get(botId);
      if (nextPurpose !== (existing?.purpose ?? "")) {
        await this.registry.upsert({
          id: botId,
          name: existing?.name ?? profile.name,
          purpose: nextPurpose,
        });
        await (this as unknown as { refreshBotProfiles?: () => Promise<void> }).refreshBotProfiles?.();
      }
    }

    if (input.model !== undefined) {
      if (typeof input.model !== "string" || !input.model.trim() || input.model.trim().length > 120) {
        throw new HttpError(422, "INVALID_INPUT", "model must be a non-empty string");
      }
      const model = input.model.trim();
      if (!this.models.some((entry) => entry.name === model)) {
        throw new HttpError(422, "INVALID_INPUT", "model is not in the configured models");
      }
      profile.model = model;
    }

    if (input.computerModel !== undefined) {
      if (input.computerModel === null || input.computerModel === "") {
        delete profile.computerModel;
      } else if (
        typeof input.computerModel !== "string" ||
        !input.computerModel.trim() ||
        input.computerModel.trim().length > 120
      ) {
        throw new HttpError(422, "INVALID_INPUT", "computerModel must be a model name");
      } else {
        const computerModel = input.computerModel.trim();
        if (!this.models.some((entry) => entry.name === computerModel)) {
          throw new HttpError(422, "INVALID_INPUT", "computerModel is not in the configured models");
        }
        profile.computerModel = computerModel;
      }
    }

    let limitsChanged = false;
    let contextChanged = false;
    if (input.contextChars !== undefined) {
      if (
        typeof input.contextChars !== "number" ||
        !Number.isFinite(input.contextChars) ||
        input.contextChars < 32_000 ||
        input.contextChars > 2_000_000
      ) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          "contextChars must be between 32000 and 2000000",
        );
      }
      const nextChars = Math.floor(input.contextChars);
      contextChanged = nextChars !== profile.contextChars;
      profile.contextChars = nextChars;
    }
    if (input.reasoningEffort !== undefined) {
      if (!isReasoningEffortSetting(input.reasoningEffort)) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          "reasoningEffort must be auto, adaptive, off, low, medium or high",
        );
      }
      limitsChanged = limitsChanged || input.reasoningEffort !== profile.reasoningEffort;
      profile.reasoningEffort = input.reasoningEffort;
    }
    if (input.autoOpenRemoteDesktop !== undefined) {
      if (typeof input.autoOpenRemoteDesktop !== "boolean") {
        throw new HttpError(422, "INVALID_INPUT", "autoOpenRemoteDesktop must be a boolean");
      }
      profile.autoOpenRemoteDesktop = input.autoOpenRemoteDesktop;
    }
    if (input.learnFromDelegation !== undefined) {
      if (typeof input.learnFromDelegation !== "boolean") {
        throw new HttpError(422, "INVALID_INPUT", "learnFromDelegation must be a boolean");
      }
      profile.learnFromDelegation = input.learnFromDelegation;
    }
    if (input.maxSteps !== undefined) {
      if (
        typeof input.maxSteps !== "number" ||
        !Number.isInteger(input.maxSteps) ||
        input.maxSteps < 1 ||
        input.maxSteps > MAX_STEPS_LIMIT
      ) {
        throw new HttpError(422, "INVALID_INPUT", `maxSteps must be an integer between 1 and ${MAX_STEPS_LIMIT}`);
      }
      limitsChanged = limitsChanged || input.maxSteps !== profile.maxSteps;
      profile.maxSteps = input.maxSteps;
    }
    if (input.maxToolCalls !== undefined) {
      if (
        typeof input.maxToolCalls !== "number" ||
        !Number.isInteger(input.maxToolCalls) ||
        input.maxToolCalls < 0 ||
        input.maxToolCalls > MAX_TOOL_CALLS_LIMIT
      ) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          `maxToolCalls must be an integer between 0 and ${MAX_TOOL_CALLS_LIMIT}`,
        );
      }
      limitsChanged = limitsChanged || input.maxToolCalls !== profile.maxToolCalls;
      profile.maxToolCalls = input.maxToolCalls;
    }

    let toolsChanged = false;
    if (input.enabledTools !== undefined) {
      if (!Array.isArray(input.enabledTools) || input.enabledTools.some((n) => typeof n !== "string")) {
        throw new HttpError(422, "INVALID_INPUT", "enabledTools must be a string array");
      }
      const available = new Set(this.availableToolsFor(botId).map((tool) => tool.name));
      const requested = input.enabledTools as string[];
      // 兼容旧 Bot 保存的 computer_* 白名单：勾选了任意 computer_* 即等价于开启 computer_task
      const migratedComputer =
        available.has(COMPUTER_TASK_TOOL_NAME) &&
        requested.some((name) => name === COMPUTER_TASK_TOOL_NAME || name.startsWith("computer_"));
      const next = [
        ...new Set([
          ...requested.filter((name) => available.has(name)),
          ...(migratedComputer ? [COMPUTER_TASK_TOOL_NAME] : []),
        ]),
      ];
      const current =
        profile.enabledTools ?? this.availableToolsFor(botId).map((tool) => tool.name);
      toolsChanged =
        next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledTools = next;
    }

    // Bot 专属扫描目录先校验并写入 profile，后面的技能开关才能看到新目录里的技能
    let skillsChanged = false;
    const skillDirInputs: Array<[unknown, "windows" | "wsl" | "remote"]> = [
      [input.skillDirs, "windows"],
      [input.skillDirsWsl, "wsl"],
      [input.skillDirsRemote, "remote"],
    ];
    for (const [value, env] of skillDirInputs) {
      if (value === undefined) continue;
      try {
        const next = await this.skills.resolveBotSkillDirs(value === null ? [] : value, env);
        const current =
          env === "wsl"
            ? profile.skillDirsWsl ?? []
            : env === "remote"
              ? profile.skillDirsRemote ?? []
              : profile.skillDirs ?? [];
        if (JSON.stringify(next) !== JSON.stringify(current)) skillsChanged = true;
        if (env === "wsl") {
          if (next.length) profile.skillDirsWsl = next;
          else delete profile.skillDirsWsl;
        } else if (env === "remote") {
          if (next.length) profile.skillDirsRemote = next;
          else delete profile.skillDirsRemote;
        } else if (next.length) profile.skillDirs = next;
        else delete profile.skillDirs;
      } catch (error) {
        if (error instanceof SkillLibraryError) {
          throw new HttpError(422, "INVALID_INPUT", error.message);
        }
        throw error;
      }
    }

    const skillRegistries = {
      windows: await this.prepareBotSkillRegistry(profile, "windows"),
      wsl: await this.prepareBotSkillRegistry(profile, "wsl"),
      remote: await this.prepareBotSkillRegistry(profile, "remote"),
    };

    // 技能开关按环境各存一份：Windows / WSL / Remote 的技能库不同，互不干扰
    const skillInputs: Array<[unknown, "windows" | "wsl" | "remote"]> = [
      [input.enabledSkills, "windows"],
      [input.enabledSkillsWsl, "wsl"],
      [input.enabledSkillsRemote, "remote"],
    ];
    for (const [value, env] of skillInputs) {
      if (value === undefined) continue;
      const field = env === "wsl" ? "enabledSkillsWsl" : "enabledSkills";
      if (!Array.isArray(value) || value.some((name) => typeof name !== "string")) {
        throw new HttpError(422, "INVALID_INPUT", `${field} must be a string array`);
      }
      const available = new Set(skillRegistries[env].list().map((skill) => skill.name));
      const next = [...new Set(value.filter((name): name is string => available.has(name)))];
      const current = this.enabledSkillsFor(profile, env, botId);
      if (next.length !== current.length || next.some((name) => !current.includes(name))) {
        skillsChanged = true;
      }
      if (env === "wsl") profile.enabledSkillsWsl = next;
      else if (env === "remote") profile.enabledSkillsRemote = next;
      else profile.enabledSkills = next;
    }

    let connectorsChanged = false;
    if (input.enabledConnectors !== undefined) {
      if (
        !Array.isArray(input.enabledConnectors) ||
        input.enabledConnectors.some((id) => typeof id !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledConnectors must be a string array");
      }
      const available = new Set(this.connectorPackagesCache.map((pkg) => pkg.id));
      const next = [
        ...new Set(
          input.enabledConnectors.filter((id): id is string => available.has(id)),
        ),
      ];
      const current = this.enabledConnectorsFor(profile);
      connectorsChanged = next.length !== current.length || next.some((id) => !current.includes(id));
      profile.enabledConnectors = next;
    }

    let codeAgentChanged = false;
    if (input.codeAgent !== undefined) {
      if (input.codeAgent === null) {
        codeAgentChanged = profile.codeAgent !== undefined;
        delete profile.codeAgent;
      } else {
        const raw = input.codeAgent as Record<string, unknown>;
        if (!raw || typeof raw !== "object") {
          throw new HttpError(422, "INVALID_INPUT", "codeAgent must be an object or null");
        }
        const provider = raw.provider;
        const adapter = typeof provider === "string" ? adapterFor(provider) : undefined;
        if (!adapter || !isProvider(provider)) {
          throw new HttpError(422, "INVALID_INPUT", "codeAgent.provider 未注册");
        }
        const permission =
          raw.permission === undefined ? "workspace-write" : raw.permission;
        if (permission !== "read-only" && permission !== "workspace-write") {
          throw new HttpError(
            422,
            "INVALID_INPUT",
            "codeAgent.permission 只能是 read-only 或 workspace-write",
          );
        }
        if (permission === "read-only" && !adapter.supportsReadOnly) {
          throw new HttpError(422, "INVALID_INPUT", `${adapter.label} 不支持只读模式`);
        }
        const view = this.codeAgentViews.find((entry) => entry.provider === provider);
        if (view && view.status === "not-installed") {
          throw new HttpError(422, "CODE_AGENT_NOT_INSTALLED", `${adapter.label} 尚未安装`);
        }
        const model =
          typeof raw.model === "string" && raw.model.trim()
            ? raw.model.trim().slice(0, 120)
            : undefined;
        const next: CodeAgentSettings = {
          provider: adapter.provider,
          permission,
          ...(model ? { model } : {}),
          ...(raw.codeOnly === true ? { codeOnly: true } : {}),
        };
        codeAgentChanged = JSON.stringify(profile.codeAgent ?? null) !== JSON.stringify(next);
        profile.codeAgent = next;
      }
    }

    // 执行手能力白名单同样按环境各存一份
    let codeAgentCapabilitiesChanged = false;
    const capabilityInputs: Array<[unknown, "windows" | "wsl" | "remote"]> = [
      [input.codeAgentCapabilities, "windows"],
      [input.codeAgentCapabilitiesWsl, "wsl"],
      [input.codeAgentCapabilitiesRemote, "remote"],
    ];
    for (const [value, env] of capabilityInputs) {
      if (value === undefined) continue;
      const field =
        env === "wsl"
          ? "codeAgentCapabilitiesWsl"
          : env === "remote"
            ? "codeAgentCapabilitiesRemote"
            : "codeAgentCapabilities";
      const current =
        env === "wsl"
          ? profile.codeAgentCapabilitiesWsl
          : env === "remote"
            ? profile.codeAgentCapabilitiesRemote
            : profile.codeAgentCapabilities;
      if (value === null) {
        if (current !== undefined) codeAgentCapabilitiesChanged = true;
        if (env === "wsl") delete profile.codeAgentCapabilitiesWsl;
        else if (env === "remote") delete profile.codeAgentCapabilitiesRemote;
        else delete profile.codeAgentCapabilities;
        continue;
      }
      if (typeof value !== "object") {
        throw new HttpError(422, "INVALID_INPUT", `${field} must be an object`);
      }
      const raw = value as Record<string, unknown>;
      const availableMcp = new Set(this.mcpServerNames());
      const next: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> = {};
      for (const [provider, entry] of Object.entries(raw)) {
        const adapter = adapterFor(provider);
        if (!adapter || !entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const rawTools = normalizeToolList(record.tools);
        const filteredTools = rawTools?.filter((name) => adapter.tools.includes(name));
        // 显式空数组表示全部关闭；给了名字但全被过滤掉时按“未配置”处理，避免误关闭全部
        const tools =
          rawTools === undefined
            ? undefined
            : rawTools.length === 0
              ? []
              : filteredTools && filteredTools.length > 0
                ? filteredTools
                : undefined;
        const rawMcp = normalizeToolList(record.mcpServers);
        const filteredMcp =
          rawMcp && adapter.supportsMcp ? rawMcp.filter((name) => availableMcp.has(name)) : undefined;
        const mcpServers =
          rawMcp === undefined || !adapter.supportsMcp
            ? undefined
            : rawMcp.length === 0
              ? []
              : filteredMcp && filteredMcp.length > 0
                ? filteredMcp
                : undefined;
        // 技能白名单只保留该环境技能库里真实存在的名字
        const rawSkills = normalizeToolList(record.skills);
        const availableSkills = new Set(
          skillRegistries[env].list().map((skill) => skill.name),
        );
        const skills =
          rawSkills && adapter.supportsSkills
            ? rawSkills.filter((name) => availableSkills.has(name))
            : undefined;
        if (tools === undefined && mcpServers === undefined && skills === undefined) continue;
        next[adapter.provider] = {
          ...(tools !== undefined ? { tools } : {}),
          ...(mcpServers !== undefined ? { mcpServers } : {}),
          ...(skills !== undefined ? { skills } : {}),
        };
      }
      const normalized = Object.keys(next).length > 0 ? next : undefined;
      if (JSON.stringify(current ?? null) !== JSON.stringify(normalized ?? null)) {
        codeAgentCapabilitiesChanged = true;
      }
      if (env === "wsl") {
        if (normalized) profile.codeAgentCapabilitiesWsl = normalized;
        else delete profile.codeAgentCapabilitiesWsl;
      } else if (env === "remote") {
        if (normalized) profile.codeAgentCapabilitiesRemote = normalized;
        else delete profile.codeAgentCapabilitiesRemote;
      } else if (normalized) profile.codeAgentCapabilities = normalized;
      else delete profile.codeAgentCapabilities;
    }

    // Skills 白名单默认全部关闭：挂了执行手就写一份显式空白名单，
    // 避免 UI 显示全关但运行时仍沿用执行手的全局默认技能。
    if (profile.codeAgent) {
      for (const env of ["windows", "wsl"] as const) {
        const current =
          env === "wsl" ? profile.codeAgentCapabilitiesWsl : profile.codeAgentCapabilities;
        const provider = profile.codeAgent.provider;
        if (current?.[provider]?.skills !== undefined) continue;
        const next = {
          ...(current ?? {}),
          [provider]: { ...(current?.[provider] ?? {}), skills: [] },
        };
        if (env === "wsl") profile.codeAgentCapabilitiesWsl = next;
        else profile.codeAgentCapabilities = next;
        codeAgentCapabilitiesChanged = true;
      }
    }

    let mcpChanged = false;
    if (input.enabledMcpServers !== undefined) {
      if (
        !Array.isArray(input.enabledMcpServers) ||
        input.enabledMcpServers.some((name) => typeof name !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledMcpServers must be a string array");
      }
      const available = new Set(this.mcpServerNames());
      const next = [
        ...new Set(input.enabledMcpServers.filter((name): name is string => available.has(name))),
      ];
      const current = this.enabledMcpServersFor(profile);
      mcpChanged = next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledMcpServers = next;
    }

    if (input.enabledMcpTools !== undefined) {
      if (
        !Array.isArray(input.enabledMcpTools) ||
        input.enabledMcpTools.some((name) => typeof name !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledMcpTools must be a string array");
      }
      const available = new Set(
        this.mcp.toolSummaries().map((tool) => tool.name),
      );
      const next = [
        ...new Set(input.enabledMcpTools.filter((name): name is string => available.has(name))),
      ];
      const current = this.enabledMcpToolsFor(profile);
      mcpChanged = mcpChanged || next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledMcpTools = next;
    }

    const rawWorkspace = input.workspace ?? profile.workspace;
    // 资源管理器复制出来的 \\wsl$\... 先按 WSL 处理，再按宿主实际能力夹紧，
    // 避免 WSL 不可用时把 wsl 写回磁盘。
    const requestedEnv =
      typeof rawWorkspace === "string" && isWslUncPath(rawWorkspace) ? "wsl" : input.workspaceEnv;
    const nextWorkspaceEnv = persistedWorkspaceEnv(requestedEnv, profile.workspaceEnv ?? "windows", {
      wslSupported: this.skills.wslSupported(),
    });
    const environmentChanged = nextWorkspaceEnv !== (profile.workspaceEnv ?? "windows");
    if (environmentChanged) profile.workspaceEnv = nextWorkspaceEnv;

    // remote 环境必须绑定一个已保存的远端连接。
    // 记录连接是否变化：切换连接时技能注册表与运行时都必须跟着换，否则仍用旧连接的技能。
    let connectionChanged = false;
    if (input.workspaceConnectionId !== undefined) {
      if (input.workspaceConnectionId !== null && typeof input.workspaceConnectionId !== "string") {
        throw new HttpError(422, "INVALID_INPUT", "workspaceConnectionId must be a string");
      }
      const nextId = input.workspaceConnectionId ? String(input.workspaceConnectionId) : undefined;
      if (nextId) {
        const exists = this.remoteRegistry().get(nextId);
        if (!exists) {
          throw new HttpError(422, "INVALID_INPUT", "所选远端连接不存在，请重新选择");
        }
        profile.workspaceConnectionId = nextId;
      } else {
        delete profile.workspaceConnectionId;
      }
      connectionChanged = (state.profile.workspaceConnectionId ?? "") !== (nextId ?? "");
    }
    // 只在提交工作区相关字段时校验；否则一个不完整的旧配置会卡住技能/模型等无关设置
    const workspaceTouched =
      input.workspace !== undefined ||
      input.workspaceEnv !== undefined ||
      input.workspaceConnectionId !== undefined;
    if (workspaceTouched && nextWorkspaceEnv === "remote" && !profile.workspaceConnectionId) {
      throw new HttpError(422, "CONNECTION_REQUIRED", "远端工作区需要先选择一个远端连接");
    }

    let workspaceChanged = false;
    if (input.workspace !== undefined || environmentChanged) {
      let nextWorkspace: string;
      try {
        nextWorkspace = await resolveWorkspace(input.workspace ?? profile.workspace, nextWorkspaceEnv);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_WORKSPACE",
          error instanceof Error ? error.message : "invalid workspace",
        );
      }
      workspaceChanged = nextWorkspace !== profile.workspace;
      if (workspaceChanged && state.record.turns.some((turn) => turn.status === "running")) {
        throw new HttpError(409, "TURN_BUSY", "cannot change workspace while a turn is running");
      }
      profile.workspace = nextWorkspace;
    }

    // 挂了执行手的 workspace 一律由 git 管理；不是仓库就自动 init，不再要求用户手动处理。
    // WSL / remote 目录由各自环境侧的工具管理，宿主侧无法直接 git init，跳过。
    if (
      profile.codeAgent &&
      nextWorkspaceEnv !== "wsl" &&
      nextWorkspaceEnv !== "remote" &&
      !(await ensureGitRepo(profile.workspace))
    ) {
      throw new HttpError(
        422,
        "GIT_INIT_FAILED",
        `无法在 workspace 初始化 git：${profile.workspace}`,
      );
    }

    const nameChanged = profile.name !== state.profile.name;
    if (nameChanged) {
      // 委派 / @提及按 registry 的名字解析；设置改名必须写回，否则只能用 id 命中
      await this.registry.upsert({ id: botId, name: profile.name });
      await (this as unknown as { refreshBotProfiles?: () => Promise<void> }).refreshBotProfiles?.();
    }
    const modelChanged = profile.model !== state.profile.model;
    state.profile = profile;
    // 预算变化只改当前 runtime 的上限，不换实例，避免打断正在进行的 Turn。
    // 模型、步数、工具、技能、MCP、连接器、执行手等走 replaceRuntime：
    // 本 Bot 自己的 Turn 还在跑时只登记待重建（影子 Turn 不算），
    // 等该 Turn 结束后用实际跑完的消息换上。
    if (contextChanged) state.runtime.setContextChars(profile.contextChars);
    if (workspaceChanged || environmentChanged || connectionChanged || soulChanged || limitsChanged || toolsChanged || skillsChanged || mcpChanged || connectorsChanged || modelChanged || codeAgentChanged || codeAgentCapabilitiesChanged) {
      const env = profile.workspaceEnv ?? "windows";
      // 切换远端连接后，注册表必须按新 connectionId 重建（含按需扫描），
      // 否则 skillRegistries.remote 仍指向旧连接，bot 看到的技能不会变。
      if (env === "remote" && connectionChanged) {
        skillRegistries.remote = await this.prepareBotSkillRegistry(profile, "remote");
      }
      this.replaceRuntime(state, {
        botId,
        workspace: profile.workspace,
        model: profile.model,
        maxSteps: profile.maxSteps,
        maxToolCalls: profile.maxToolCalls,
        enabledTools: profile.enabledTools,
        reasoningEffort: this.reasoningEffortFor(profile),
        adaptiveReasoning: profile.reasoningEffort === "adaptive",
        contextChars: profile.contextChars,
        enabledSkills: this.enabledSkillsFor(profile, env, botId),
        enabledMcpServers: this.enabledMcpServersFor(profile),
        enabledMcpTools: this.enabledMcpToolsFor(profile),
        enabledConnectors: this.enabledConnectorsFor(profile),
        codeAgent: profile.codeAgent,
        codeAgentCapabilities: this.codeAgentCapabilitiesFor(profile, env),
        workspaceEnv: profile.workspaceEnv,
        workspaceConnectionId: profile.workspaceConnectionId,
        skillRegistry: skillRegistries[env],
      });
    }
    await state.botSettings.save(profile);

    if (nameChanged) {
      this.broadcast(state, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(state),
        activeTurn:
          state.record.turns.find((turn) => turn.status === "running" && !turn.silent) ?? null,
        lastSeq: state.seq,
        epoch: this.epoch,
        seq,
      }));
    }
    this.broadcastHost({ type: "bot.changed", id: botId, action: "updated" });
    return this.botSettingsView(botId);
  },
};

export type SettingsApi = {
  [K in keyof typeof settingsApi]: (...args: Parameters<(typeof settingsApi)[K]>) => ReturnType<(typeof settingsApi)[K]>;
};
