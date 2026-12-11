import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarStyle,
  type CodeAgentCapabilitySettings,
  type CodeAgentProvider,
  type CodeAgentSettings,
  type ModelProvider,
  type ReasoningEffortSetting,
  type UiFontSize,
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
  /**
   * 是否把图片作为多模态输入发给模型。
   * 省略时按供应商与模型判断（OpenAI / Claude / Google，以及 DeepSeek 的 flash / vision 模型开启）；
   * 自建网关或其它支持视觉的模型可在这里显式覆盖。
   */
  supportsImages?: boolean;
  /** 每百万 token 单价；用于用量页估算费用，币种与填写值一致 */
  pricing?: { inputPerMillion: number; outputPerMillion: number };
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
  hostName: string;
  fallbackModel: string;
  uiFontSize: UiFontSize;
  uiTheme: UiTheme;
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

/** 运行环境只接受 windows / wsl；非 Windows 宿主没有 WSL，一律归到本机环境 */
export function normalizeWorkspaceEnv(
  value: unknown,
  fallback: WorkspaceEnvironment = "windows",
): WorkspaceEnvironment {
  if (process.platform !== "win32") return "windows";
  return value === "wsl" || value === "windows" ? value : fallback;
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
  const normalized =
    platform !== "win32"
      ? "windows"
      : value === "wsl" || value === "windows"
        ? value
        : fallback;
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
      uiFontSize: "md",
      uiTheme: "light",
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
        uiFontSize: normalizeFontSize(raw.uiFontSize),
        uiTheme: normalizeTheme(raw.uiTheme),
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
export function normalizeModelPricing(
  value: unknown,
): { inputPerMillion: number; outputPerMillion: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const read = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isFinite(input) && input >= 0 && input <= 1_000_000
      ? input
      : undefined;
  const inputPerMillion = read(raw.inputPerMillion);
  const outputPerMillion = read(raw.outputPerMillion);
  if (inputPerMillion === undefined || outputPerMillion === undefined) return undefined;
  if (inputPerMillion === 0 && outputPerMillion === 0) return undefined;
  return { inputPerMillion, outputPerMillion };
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
    const supportsImages =
      typeof raw.supportsImages === "boolean" ? raw.supportsImages : undefined;
    const pricing = normalizeModelPricing(raw.pricing);
    out.push({
      name,
      provider,
      model,
      baseUrl,
      apiKey,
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
