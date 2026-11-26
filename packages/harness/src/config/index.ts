import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";

export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  workspace: string;
  maxSteps: number;
  maxToolCalls: number;
  maxContextChars?: number;
  configPath: string | null;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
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
  if (kind !== "deepseek") {
    throw new ConfigError(`unsupported provider kind: ${kind}`);
  }

  const envName = stringValue(provider?.api_key_env) ?? "DEEPSEEK_API_KEY";
  const keyFromConfig = stringValue(provider?.api_key);
  const apiKey = keyFromConfig ?? process.env[envName];
  if (!apiKey) {
    throw new ConfigError(
      `missing DeepSeek API key: set ${envName} or provider.api_key`,
    );
  }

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
    "deepseek-v4-flash";

  return {
    apiKey,
    baseUrl:
      stringValue(provider?.base_url) ??
      stringValue(provider?.baseUrl) ??
      "https://api.deepseek.com",
    model,
    workspace,
    maxSteps: numberValue(raw.max_steps) ?? 16,
    maxToolCalls: numberValue(raw.max_tool_calls) ?? 32,
    maxContextChars: numberValue(raw.max_context_chars) ?? 200_000,
    configPath: configReal,
    temperature: numberValue(provider?.temperature),
    maxOutputTokens:
      numberValue(provider?.max_tokens) ??
      numberValue(provider?.max_output_tokens),
    timeoutMs: numberValue(provider?.timeout_ms),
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
