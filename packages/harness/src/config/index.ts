import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import type { ProviderKind } from "@hl/ai";

const PROVIDER_DEFAULTS: Record<
  ProviderKind,
  { label: string; baseUrl: string; model: string; keyEnv: string }
> = {
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", keyEnv: "DEEPSEEK_API_KEY" },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5.6", keyEnv: "OPENAI_API_KEY" },
  "opencode-go": { label: "OpenCode Go", baseUrl: "https://opencode.ai/inference/go/openai/v1", model: "deepseek-v4.1-flash", keyEnv: "OPENCODE_API_KEY" },
  qwen: { label: "千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen4-max", keyEnv: "QWEN_API_KEY" },
  kimi: { label: "Kimi", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3.1-pro", keyEnv: "KIMI_API_KEY" },
  mimo: { label: "MiMo", baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-v2.6-pro", keyEnv: "MIMO_API_KEY" },
  claude: { label: "Claude", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", keyEnv: "ANTHROPIC_API_KEY" },
  google: { label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-4-argon", keyEnv: "GOOGLE_API_KEY" },
  ollama: { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3", keyEnv: "OLLAMA_API_KEY" },
};

export interface McpServerConfig {
  name: string;
  /** stdio：本地子进程；http：Streamable HTTP 远端；缺省 stdio */
  transport?: "stdio" | "http";
  /** stdio 可执行命令 */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** http：MCP endpoint URL */
  url?: string;
  /** http：附加请求头；不要放明文密钥，密钥走 vault 引用 */
  headers?: Record<string, string>;
  timeoutMs?: number;
  allowTools?: string[];
  denyTools?: string[];
  /** false 时不注册 destructive 工具；省略保持注册（兼容既有配置） */
  allowDestructive?: boolean;
  /** http transport 额外放行 RFC1918 字面 IP；loopback 始终允许 */
  allowPrivate?: boolean;
}

export interface AppConfig {
  /** loadConfig 总是填充；手工构造的配置可省略，按 deepseek 兼容 */
  provider?: ProviderKind;
  apiKey: string;
  baseUrl: string;
  model: string;
  workspace: string;
  maxSteps: number;
  maxToolCalls: number;
  maxContextChars?: number;
  configPath: string | null;
  /** 配置与数据根目录，默认 ~/.hl；loadConfig 总是填充，手工构造可省略 */
  home?: string;
  /** 桌面端是否监听局域网（远程连接）；默认 false，仅绑 loopback */
  lan?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** MCP client 配置；未配置时不连接任何 server */
  mcp?: {
    servers: McpServerConfig[];
    /** stdio 重连策略；省略用默认 500ms 起、15s 上限、5 次 */
    reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
    /** 周期 tools/list 刷新间隔；默认 10 分钟，0 关闭 */
    refreshIntervalMs?: number;
  };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

interface LoadOptions {
  path?: string;
  cwd?: string;
  globalPath?: string;
  projectPath?: string;
  /** 桌面端首启允许暂不配置 API Key，后续在全局设置里补上 */
  allowMissingApiKey?: boolean;
}

interface Layer {
  raw: Record<string, unknown>;
  path: string;
}

export async function loadConfig(options: LoadOptions = {}): Promise<AppConfig> {
  const cwd = options.cwd ?? process.cwd();
  const layers: Layer[] = [];
  const explicit = options.path ?? process.env.HL_CONFIG;

  if (explicit) {
    const resolved = path.resolve(cwd, explicit);
    if (!existsSync(resolved)) {
      throw new ConfigError(`config file not found: ${resolved}`);
    }
    layers.push(await readLayer(resolved));
  } else {
    const globalPath =
      options.globalPath ??
      firstExisting([
        path.join(os.homedir(), ".hl", "config.yaml"),
        path.join(os.homedir(), ".hl", "config.yml"),
      ]);
    const projectPath =
      options.projectPath ??
      firstExisting([
        path.join(cwd, ".hl", "config.yaml"),
        path.join(cwd, ".hl", "config.yml"),
      ]);

    if (globalPath) layers.push(await readLayer(path.resolve(cwd, globalPath)));
    if (projectPath) layers.push(await readLayer(path.resolve(cwd, projectPath)));
  }

  let raw: Record<string, unknown> = {};
  for (const layer of layers) {
    raw = mergeRaw(raw, layer.raw);
  }

  const configPath = layers.length > 0 ? layers[layers.length - 1].path : null;
  const configReal = configPath
    ? await realpath(configPath).catch(() => configPath)
    : null;

  let keySourceReal: string | null = null;
  for (const layer of layers) {
    const layerProvider = pickProvider(layer.raw);
    if (stringValue(layerProvider?.api_key)) {
      keySourceReal = await realpath(layer.path).catch(() => layer.path);
    }
  }

  const provider = pickProvider(raw);
  const defaults = isRecord(raw.defaults) ? raw.defaults : undefined;
  const defaultModel = isRecord(defaults?.model) ? defaults.model : undefined;

  const kind = stringValue(provider?.kind) ?? "deepseek";
  if (!(kind in PROVIDER_DEFAULTS)) {
    throw new ConfigError(`unsupported provider kind: ${kind}`);
  }
  const providerKind = kind as ProviderKind;
  const providerDefaults = PROVIDER_DEFAULTS[providerKind];

  const envName = stringValue(provider?.api_key_env) ?? providerDefaults.keyEnv;
  const keyFromConfig = stringValue(provider?.api_key);
  const apiKey = keyFromConfig ?? process.env[envName];
  if (!apiKey && providerKind !== "ollama" && !options.allowMissingApiKey) {
    throw new ConfigError(
      `missing ${providerDefaults.label} API key: set ${envName} or provider.api_key`,
    );
  }

  const home = resolveHome(raw, cwd);
  const resolvedWorkspace = path.resolve(cwd, stringValue(raw.workspace) ?? ".");
  const workspace = await realpath(resolvedWorkspace).catch(() => resolvedWorkspace);
  guardWorkspace(workspace);

  if (keyFromConfig && keySourceReal && isInside(workspace, keySourceReal)) {
    throw new ConfigError(
      "provider.api_key must live outside the workspace; use api_key_env or move the config",
    );
  }

  const model =
    stringValue(provider?.model) ??
    stringValue(defaultModel?.name) ??
    providerDefaults.model;

  const mcpConfig = parseMcp(raw.mcp);

  return {
    provider: providerKind,
    apiKey: apiKey ?? "",
    baseUrl:
      stringValue(provider?.base_url) ??
      stringValue(provider?.baseUrl) ??
      providerDefaults.baseUrl,
    model,
    workspace,
    home,
    lan: raw.lan === true ? true : undefined,
    maxSteps: numberValue(raw.max_steps) ?? 16,
    maxToolCalls: numberValue(raw.max_tool_calls) ?? 32,
    maxContextChars: numberValue(raw.max_context_chars) ?? 200_000,
    configPath: configReal,
    temperature: numberValue(provider?.temperature),
    maxOutputTokens:
      numberValue(provider?.max_tokens) ??
      numberValue(provider?.max_output_tokens),
    timeoutMs: numberValue(provider?.timeout_ms),
    ...(mcpConfig ? { mcp: mcpConfig } : {}),
  };
}

function parseMcp(value: unknown): NonNullable<AppConfig["mcp"]> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new ConfigError("mcp must be a mapping");
  const rawServers = value.servers;
  if (rawServers === undefined || rawServers === null) return undefined;
  if (!isRecord(rawServers)) throw new ConfigError("mcp.servers must be a mapping");
  const servers: McpServerConfig[] = [];
  for (const [name, entry] of Object.entries(rawServers)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name)) {
      throw new ConfigError("invalid mcp server name: " + name);
    }
    if (!isRecord(entry)) throw new ConfigError("mcp server must be a mapping: " + name);
    const transport = stringValue(entry.transport) ?? "stdio";
    if (transport !== "stdio" && transport !== "http") {
      throw new ConfigError("unsupported mcp transport for " + name + ": " + transport);
    }
    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === "string")
      : [];
    const env = isRecord(entry.env)
      ? Object.fromEntries(
          Object.entries(entry.env).filter(
            (pair): pair is [string, string] => typeof pair[1] === "string",
          ),
        )
      : undefined;
    const headers = isRecord(entry.headers)
      ? Object.fromEntries(
          Object.entries(entry.headers).filter(
            (pair): pair is [string, string] => typeof pair[1] === "string",
          ),
        )
      : undefined;
    const url = stringValue(entry.url);
    if (transport === "stdio") {
      if (!stringValue(entry.command)) {
        throw new ConfigError("mcp server command is required: " + name);
      }
      if (url) throw new ConfigError("stdio mcp server must not set url: " + name);
    } else {
      if (!url) throw new ConfigError("http mcp server requires url: " + name);
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error("protocol");
        }
      } catch {
        throw new ConfigError("mcp server url must be a valid http(s) URL: " + name);
      }
      if (stringValue(entry.command)) {
        throw new ConfigError("http mcp server must not set command: " + name);
      }
    }
    const allowTools = Array.isArray(entry.allow_tools)
      ? entry.allow_tools.filter((item): item is string => typeof item === "string")
      : undefined;
    const denyTools = Array.isArray(entry.deny_tools)
      ? entry.deny_tools.filter((item): item is string => typeof item === "string")
      : undefined;
    servers.push({
      name,
      transport,
      ...(transport === "stdio"
        ? { command: stringValue(entry.command)!, args }
        : {}),
      ...(env ? { env } : {}),
      ...(stringValue(entry.cwd) ? { cwd: stringValue(entry.cwd)! } : {}),
      ...(transport === "http" && url ? { url } : {}),
      ...(headers ? { headers } : {}),
      ...(numberValue(entry.timeout_ms) ? { timeoutMs: numberValue(entry.timeout_ms)! } : {}),
      ...(allowTools ? { allowTools } : {}),
      ...(denyTools ? { denyTools } : {}),
      ...(entry.allow_destructive === false ? { allowDestructive: false } : {}),
      ...(entry.allow_private === true ? { allowPrivate: true } : {}),
    });
  }
  const reconnectRaw = isRecord(value.reconnect) ? value.reconnect : undefined;
  const reconnect: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number } = {};
  if (reconnectRaw) {
    const base = numberValue(reconnectRaw.base_delay_ms);
    const max = numberValue(reconnectRaw.max_delay_ms);
    const attempts = numberValue(reconnectRaw.max_attempts);
    if (base !== undefined) reconnect.baseDelayMs = base;
    if (max !== undefined) reconnect.maxDelayMs = max;
    if (attempts !== undefined) reconnect.maxAttempts = attempts;
  }
  const refreshIntervalMs = numberValue(value.refresh_interval_ms);
  return {
    servers,
    ...(Object.keys(reconnect).length > 0 ? { reconnect } : {}),
    ...(refreshIntervalMs !== undefined ? { refreshIntervalMs } : {}),
  };
}

async function readLayer(filePath: string): Promise<Layer> {
  const text = await readFile(filePath, "utf8");
  const parsed: unknown = parse(text);
  if (!isRecord(parsed)) {
    throw new ConfigError(`config must be a mapping: ${filePath}`);
  }
  return { raw: parsed, path: filePath };
}

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function mergeRaw(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base, ...override };

  const baseProvider = isRecord(base.provider) ? base.provider : undefined;
  const overrideProvider = isRecord(override.provider) ? override.provider : undefined;
  if (baseProvider || overrideProvider) {
    result.provider = { ...(baseProvider ?? {}), ...(overrideProvider ?? {}) };
  }

  const baseProviders = isRecord(base.providers) ? base.providers : undefined;
  const overrideProviders = isRecord(override.providers) ? override.providers : undefined;
  if (baseProviders || overrideProviders) {
    result.providers = { ...(baseProviders ?? {}), ...(overrideProviders ?? {}) };
  }

  const baseDefaults = isRecord(base.defaults) ? base.defaults : undefined;
  const overrideDefaults = isRecord(override.defaults) ? override.defaults : undefined;
  if (baseDefaults || overrideDefaults) {
    const merged = { ...(baseDefaults ?? {}), ...(overrideDefaults ?? {}) };
    const baseModel = isRecord(baseDefaults?.model) ? baseDefaults.model : undefined;
    const overrideModel = isRecord(overrideDefaults?.model) ? overrideDefaults.model : undefined;
    if (baseModel || overrideModel) {
      merged.model = { ...(baseModel ?? {}), ...(overrideModel ?? {}) };
    }
    result.defaults = merged;
  }

  return result;
}

/** 解析配置/数据根目录：全局配置 home > 环境变量 HL_HOME > ~/.hl，支持 ~ 开头 */
function resolveHome(raw: Record<string, unknown>, cwd: string): string {
  const configured = stringValue(raw.home) ?? process.env.HL_HOME;
  const home = configured
    ? path.resolve(cwd, expandHome(configured))
    : path.join(os.homedir(), ".hl");
  if (home === path.parse(home).root) {
    throw new ConfigError("home must not be the filesystem root");
  }
  return home;
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function guardWorkspace(workspace: string): void {
  if (workspace === path.parse(workspace).root || workspace === os.homedir()) {
    throw new ConfigError("workspace must not be / or $HOME; use a dedicated directory");
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pickProvider(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(raw.provider)) return raw.provider;

  const providers = isRecord(raw.providers) ? raw.providers : undefined;
  if (!providers) return undefined;
  const defaults = isRecord(raw.defaults) ? raw.defaults : undefined;
  const model = isRecord(defaults?.model) ? defaults.model : undefined;
  const id = stringValue(model?.provider) ?? Object.keys(providers)[0];
  if (!id) return undefined;
  const selected = providers[id];
  if (!isRecord(selected)) return undefined;
  if (!selected.model && stringValue(model?.name)) {
    return { ...selected, model: model?.name };
  }
  return selected;
}
