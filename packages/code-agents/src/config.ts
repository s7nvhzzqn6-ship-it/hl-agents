import path from "node:path";
import type {
  CodeAgentConfigView,
  CodeAgentProvider,
  CodeAgentProviderConfig,
} from "@hl/contracts";
import { atomicWrite } from "@hl/harness";
import { adapterFor } from "./adapters.ts";

const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const AUTH_METHODS = new Set(["iOA", "external", "internal", "selfhosted", "api-key"]);
const ENVIRONMENTS = new Set(["internal", "ioa"]);
const MAX_TEXT = 300;

/** 执行手没有单独配置模型时，DeepSeek 家的默认模型 */
export const DEFAULT_PI_MODEL = "deepseek-flash";

/**
 * 把宿主侧的模型名映射成执行手自己的模型 id。
 *
 * 宿主配置用的是 DeepSeek API 模型名（deepseek-v4-flash），pi 自己的模型目录里
 * Flash 的 id 则是 deepseek-flash。直接把宿主名字传给 pi 会导致 set_config_option
 * 失败并被静默忽略，续聊时继续沿用旧 session 里更贵的模型（例如 pro）。
 */
export function resolvePiModelId(model: string): string {
  const value = model.trim();
  const lower = value.toLowerCase();
  if (
    lower === "deepseek-v4-flash" ||
    lower === "deepseek-v4.1-flash" ||
    lower === "deepseek-flash"
  ) {
    return "deepseek-flash";
  }
  return value;
}

/**
 * 执行手未显式配置模型时的兜底。
 *
 * 不直接跟随宿主主模型：主对话换成 pro 时执行手不该跟着变贵。
 * DeepSeek 家（或未指定）固定用 flash；其它 provider 仍跟随宿主模型，
 * 避免把跨家的模型名发给 pi。需要更强模型时在「执行手设置」里显式指定。
 */
export function piFallbackModel(hostModel: string | undefined): string {
  const value = hostModel?.trim() ?? "";
  if (!value || value.toLowerCase().startsWith("deepseek")) return DEFAULT_PI_MODEL;
  return value;
}

/**
 * 执行手实际使用的模型。
 *
 * 优先级：
 * 1. Bot 端显式配置的执行手模型（codeAgent.model）；
 * 2. 该 Bot 配置的模型（仅 pi；非 pi 的模型名不一定和执行手兼容）；
 * 3. 执行手全局默认。
 * 都为空时保持 undefined，交给执行手自己的默认值；pi 跟随 Bot 模型时会先做 id 映射。
 */
export function resolveExecutorModel(
  provider: CodeAgentProvider,
  options: {
    configured?: string;
    globalDefault?: string;
    botModel?: string;
  },
): string | undefined {
  const configured = options.configured?.trim();
  if (configured) return provider === "pi" ? resolvePiModelId(configured) : configured;
  if (provider === "pi") {
    const botModel = options.botModel?.trim();
    if (botModel) return resolvePiModelId(botModel);
  }
  const globalDefault = options.globalDefault?.trim();
  if (globalDefault) {
    return provider === "pi" ? resolvePiModelId(globalDefault) : globalDefault;
  }
  return undefined;
}

function text(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** 能力白名单：null 表示清除（回到执行手默认），数组表示严格限定 */
function nameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!name || name.length > 120 || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * 把外部输入规整成可落盘的配置。
 * 只接受已知字段，密钥本身永远不接受——只接受 Vault 引用。
 */
export function normalizeProviderConfig(
  provider: CodeAgentProvider,
  input: unknown,
  previous?: CodeAgentProviderConfig,
  touch = true,
): CodeAgentProviderConfig {
  const adapter = adapterFor(provider);
  const base: CodeAgentProviderConfig = previous ?? { provider };
  if (!input || typeof input !== "object") return base;
  const raw = input as Record<string, unknown>;
  const next: CodeAgentProviderConfig = { ...base, provider };

  // 传空字符串 = 清除该字段；传 undefined = 保持原值
  const setText = (key: keyof CodeAgentProviderConfig, max?: number) => {
    if (!(key in raw)) return;
    const value = text(raw[key], max);
    if (value) next[key] = value as never;
    else delete next[key];
  };

  setText("apiKeyRef", 500);
  setText("modelProvider", 120);
  setText("baseUrl", 500);
  setText("defaultModel", 120);
  setText("fallbackModel", 120);
  setText("thinking", 40);
  setText("authMethod", 40);
  setText("internetEnvironment", 40);

  // 超时按秒存，落盘前夹到合理区间；0/空/non-number 表示清除，回到执行手默认
  const setSeconds = (key: "taskTimeoutSeconds" | "idleTimeoutSeconds", min: number, max: number) => {
    if (!(key in raw)) return;
    const value = Number(raw[key]);
    if (!Number.isFinite(value) || value <= 0) delete next[key];
    else next[key] = Math.min(max, Math.max(min, Math.round(value)));
  };
  setSeconds("taskTimeoutSeconds", 30, 7200);
  setSeconds("idleTimeoutSeconds", 30, 1800);

  if (next.thinking && !THINKING_LEVELS.has(next.thinking)) delete next.thinking;
  if (next.authMethod && !AUTH_METHODS.has(next.authMethod)) delete next.authMethod;
  if (next.internetEnvironment && !ENVIRONMENTS.has(next.internetEnvironment)) {
    delete next.internetEnvironment;
  }

  if ("sandbox" in raw) {
    if (typeof raw.sandbox === "boolean") next.sandbox = raw.sandbox;
    else delete next.sandbox;
  }

  // 能力白名单：null 清除；数组按该 provider 真实支持的范围过滤
  if ("tools" in raw) {
    if (raw.tools === null || !adapter || adapter.tools.length === 0) delete next.tools;
    else if (Array.isArray(raw.tools)) {
      next.tools = nameList(raw.tools).filter((name) => adapter.tools.includes(name));
    }
  }
  if ("mcpServers" in raw) {
    if (raw.mcpServers === null || !adapter?.supportsMcp) delete next.mcpServers;
    else if (Array.isArray(raw.mcpServers)) next.mcpServers = nameList(raw.mcpServers);
  }
  if ("skills" in raw) {
    if (raw.skills === null || !adapter?.supportsSkills) delete next.skills;
    else if (Array.isArray(raw.skills)) next.skills = nameList(raw.skills);
  }

  if ("extraEnv" in raw) {
    if (raw.extraEnv && typeof raw.extraEnv === "object" && !Array.isArray(raw.extraEnv)) {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw.extraEnv as Record<string, unknown>)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        if (typeof value === "string" && value.trim()) env[key] = value.trim().slice(0, 500);
      }
      next.extraEnv = env;
    } else {
      delete next.extraEnv;
    }
  }

  // 不是这家 provider 的专属字段就清掉，避免 pi 的 thinking 混进 codebuddy
  if (adapter?.provider === "pi") {
    delete next.fallbackModel;
    delete next.authMethod;
    delete next.internetEnvironment;
    delete next.sandbox;
  } else if (adapter?.provider === "codebuddy") {
    delete next.modelProvider;
    delete next.thinking;
  }

  // 读取时保留落盘时间戳，否则 effective 比对永远不相等
  next.updatedAt = touch ? Date.now() : previous?.updatedAt ?? (typeof input === "object" && input && "updatedAt" in input ? Number((input as { updatedAt?: unknown }).updatedAt) || undefined : undefined);
  return next;
}

/**
 * 执行手全局配置存储：一个 provider 一个 json，落在 <dataDir>/code-agents/configs/。
 * 目录权限 0700、文件 0600，与 Vault 同级别。
 */
export class CodeAgentConfigStore {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "code-agents", "configs");
  }

  private file(provider: CodeAgentProvider): string {
    return path.join(this.root, `${provider}.json`);
  }

  async read(provider: CodeAgentProvider): Promise<CodeAgentProviderConfig | null> {
    try {
      const raw = await import("node:fs/promises").then((fs) =>
        fs.readFile(this.file(provider), "utf8"),
      );
      const parsed = JSON.parse(raw) as CodeAgentProviderConfig;
      if (!parsed || parsed.provider !== provider) return null;
      return normalizeProviderConfig(provider, parsed, undefined, false);
    } catch {
      return null;
    }
  }

  async write(provider: CodeAgentProvider, config: CodeAgentProviderConfig): Promise<void> {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await atomicWrite(this.file(provider), `${JSON.stringify(config, null, 2)}\n`, 0o600);
  }

  async remove(provider: CodeAgentProvider): Promise<void> {
    const { unlink } = await import("node:fs/promises");
    try {
      await unlink(this.file(provider));
    } catch {
      // 不存在也算成功
    }
  }
}

/** 组装给前端的视图；敏感字段只留布尔与标签，绝不回显明文 */
export function configView(
  config: CodeAgentProviderConfig | null,
  provider: CodeAgentProvider,
  options: { hasApiKey?: boolean; apiKeyLabel?: string; effective?: boolean } = {},
): CodeAgentConfigView {
  const merged = config ?? { provider };
  return {
    ...merged,
    hasApiKey: Boolean(merged.apiKeyRef && options.hasApiKey),
    apiKeyLabel: options.apiKeyLabel,
    effective: options.effective ?? Boolean(config),
  };
}

/** 把全局配置转成拉起子进程用的环境变量（不含密钥；密钥由宿主从 Vault 注入） */
export function configEnv(config: CodeAgentProviderConfig | null): Record<string, string> {
  if (!config) return {};
  const out: Record<string, string> = { ...(config.extraEnv ?? {}) };
  if (config.internetEnvironment) out.CODEBUDDY_INTERNET_ENVIRONMENT = config.internetEnvironment;
  if (config.authMethod && config.authMethod !== "api-key") {
    // 登录方式只是界面提示，交给用户在终端完成，这里不强行改 env
  }
  return out;
}
