import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  DEFAULT_COMPUTER_SETTINGS,
  type BotAvatarStyle,
  type CodeAgentCapabilitySettings,
  type CodeAgentProvider,
  type CodeAgentSettings,
  type ComputerToolMode,
  type ComputerUseMode,
  type ComputerUseSettingsView,
  type ModelProvider,
  type ReasoningEffortSetting,
  type RemoteConnection,
  type UiFontSize,
  type UsagePricing,
  type UsagePriceTier,
  type UiTheme,
  type WorkspaceEnvironment,
} from "@hl/protocol";
import {
  isWslUncPath,
  wslDirectoryExistsAsync,
  wslDistroAsync,
  wslHome,
  wslHomeAsync,
  wslUncToLinux,
} from "@hl/harness";

/** 模型条目：一个可调用的模型（支持多供应商） */
export interface ModelEntry {
  /** 唯一名字，Bot 通过它选用模型 */
  name: string;
  /** 供应商类型；统一走 OpenAI 兼容的 chat/completions 协议 */
  provider: ModelProvider;
  /** 实际模型 ID，如 deepseek-v4-flash / gpt-4.1 */
  model: string;
  /** 接口地址，如 https://api.deepseek.com */
  baseUrl: string;
  /** 可选；为空时 deepseek 复用全局配置里的 key */
  apiKey?: string;
  /** 备用 key 的 vault 引用（vault://<id>）；主 key 鉴权失败(401)时自动切换。明文不落盘 */
  fallbackApiKeyRef?: string;
  /**
   * 是否把图片作为多模态输入发给模型。
   * 省略时按供应商与模型判断（OpenAI / Claude / Google，以及 DeepSeek 的 flash / vision 模型开启）；
   * 自建网关或其它支持视觉的模型可在这里显式覆盖。
   */
  supportsImages?: boolean;
  /** 每百万 token 单价（含缓存命中价与可选高峰档）；用于用量页估算费用 */
  pricing?: UsagePricing;
}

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
}

const COMPUTER_MODES: ComputerUseMode[] = ["disabled", "readonly", "dry-run", "guide", "background", "manual", "auto"];
const COMPUTER_TOOL_MODES: ComputerToolMode[] = ["all", "lite"];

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
  const mode =
    typeof raw.mode === "string" && (COMPUTER_MODES as string[]).includes(raw.mode)
      ? (raw.mode as ComputerUseMode)
      : fallback.mode;
  const toolMode =
    typeof raw.toolMode === "string" && (COMPUTER_TOOL_MODES as string[]).includes(raw.toolMode)
      ? (raw.toolMode as ComputerToolMode)
      : fallback.toolMode;
  const hotkeyRaw = typeof raw.stopHotkey === "string" ? raw.stopHotkey.trim().toLowerCase() : "";
  const messageRaw =
    typeof raw.takeoverMessage === "string" ? raw.takeoverMessage.trim().slice(0, 120) : "";
  return {
    mode,
    aiCanChangeMode:
      typeof raw.aiCanChangeMode === "boolean" ? raw.aiCanChangeMode : fallback.aiCanChangeMode,
    defaultScale: numberIn(raw.defaultScale, fallback.defaultScale, 0.1, 1),
    typingIntervalMs: Math.round(numberIn(raw.typingIntervalMs, fallback.typingIntervalMs, 0, 500)),
    inputSpeed: Math.round(numberIn(raw.inputSpeed, fallback.inputSpeed, 0.5, 5) * 100) / 100,
    scrollUnits: Math.round(numberIn(raw.scrollUnits, fallback.scrollUnits, 1, 20)),
    stopHotkey:
      hotkeyRaw && hotkeyRaw.length <= 40 ? hotkeyRaw : (fallback.stopHotkey || DEFAULT_COMPUTER_SETTINGS.stopHotkey),
    takeoverMinutes: Math.round(numberIn(raw.takeoverMinutes, fallback.takeoverMinutes, 0, 24 * 60)),
    takeoverMessage: messageRaw || DEFAULT_COMPUTER_SETTINGS.takeoverMessage,
    approveObserve:
      typeof raw.approveObserve === "boolean" ? raw.approveObserve : fallback.approveObserve,
    showTakeoverBanner:
      typeof raw.showTakeoverBanner === "boolean"
        ? raw.showTakeoverBanner
        : fallback.showTakeoverBanner,
    cdpPort: Math.round(numberIn(raw.cdpPort, fallback.cdpPort, 0, 65535)),
    toolMode,
  };
}

/** 每 Bot 配置（右键 Bot 卡片）：名字、工作目录、选用模型、运行限制 */
export interface BotSettings {
  schemaVersion: 1;
  name: string;
  /** 自定义头像；缺省时前端按 Bot id 生成稳定身份 */
  avatar?: BotAvatarStyle;
  workspace: string;
  /** 工作目录运行环境；缺省按 windows 处理 */
  workspaceEnv?: WorkspaceEnvironment;
  model: string;
  /** computer_task 电脑操作子代理单独使用的模型条目名；缺省沿用主模型 */
  computerModel?: string;
  /** 单轮最多模型/工具往返次数 */
  maxSteps: number;
  /** 单轮最多工具调用次数 */
  maxToolCalls: number;
  /** 上下文预算（字符）：到达 70% 触发自动摘要 */
  contextChars: number;
  /** 启用的工具名；undefined 表示全部启用 */
  enabledTools?: string[];
  /** 启用的技能名；undefined 表示全部启用，空数组表示全部关闭（Windows 环境） */
  enabledSkills?: string[];
  /** 启用的技能名（WSL 环境）；与 Windows 各存一份 */
  enabledSkillsWsl?: string[];
  /** 该 Bot 专属 skills 扫描目录（Windows 环境，绝对路径） */
  skillDirs?: string[];
  /** 该 Bot 专属 skills 扫描目录（WSL 环境，Linux 绝对路径） */
  skillDirsWsl?: string[];
  /** 启用的连接器 id；undefined 表示全部启用，空数组表示全部关闭 */
  enabledConnectors?: string[];
  /** 启用的 MCP server 名；undefined 表示全部启用，空数组表示全部关闭 */
  enabledMcpServers?: string[];
  /** 启用的 MCP 工具名；undefined 表示所选 server 的全部工具 */
  enabledMcpTools?: string[];
  /** auto 使用模型默认；off/low/medium/high 控制思考强度 */
  reasoningEffort: ReasoningEffortSetting;
  /** 挂载的编码执行手；缺省表示不挂、自己干 */
  codeAgent?: CodeAgentSettings;
  /** 每个执行手各自的能力白名单；按 provider 分开存，切换执行手不丢配置（Windows 环境） */
  codeAgentCapabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** WSL 环境下每个执行手的能力白名单 */
  codeAgentCapabilitiesWsl?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** remote 环境使用的远端连接 id */
  workspaceConnectionId?: string;
  /** 启用的技能名（remote 环境） */
  enabledSkillsRemote?: string[];
  /** 该 Bot 专属 skills 扫描目录（remote 环境，远端绝对路径） */
  skillDirsRemote?: string[];
  /** remote 环境下每个执行手的能力白名单 */
  codeAgentCapabilitiesRemote?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** 调用 computer_* 工具时是否在前端自动弹出远程桌面画面（只读观看，不接管） */
  autoOpenRemoteDesktop?: boolean;
}

export const MAX_STEPS_LIMIT = 999;
export const MAX_TOOL_CALLS_LIMIT = 200;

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

export function normalizeModelList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const model = item.trim();
    if (!model || model.length > 120 || out.includes(model)) continue;
    out.push(model);
  }
  return out.length ? out : fallback;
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
function normalizeRemoteConnections(value: unknown[]): import("@hl/protocol").RemoteConnection[] {
  const out: import("@hl/protocol").RemoteConnection[] = [];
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

export async function atomicWriteJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(temp, file);
}

export class SettingsStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "settings.json");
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
      fallbackModel: "",
      fastModel: "",
      uiFontSize: "md",
      uiTheme: "dark",
      computer: { ...DEFAULT_COMPUTER_SETTINGS },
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
          typeof raw.fallbackModel === "string" ? raw.fallbackModel.trim().slice(0, 80) : "",
        fastModel:
          typeof raw.fastModel === "string" ? raw.fastModel.trim().slice(0, 80) : "",
        uiFontSize: normalizeFontSize(raw.uiFontSize),
        uiTheme: normalizeTheme(raw.uiTheme),
        computer: normalizeComputerSettings(raw.computer, base.computer),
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
    const pricing = normalizeModelPricing(raw.pricing);
    out.push({
      name,
      provider,
      model,
      baseUrl,
      apiKey,
      ...(fallbackApiKeyRef ? { fallbackApiKeyRef } : {}),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(pricing ? { pricing } : {}),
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
