import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** 全局配置（左下角设置）：模型池 + 当前默认模型 */
export interface GlobalSettings {
  schemaVersion: 1;
  models: string[];
  model: string;
}

/** 每 Bot 配置（右键 Bot 卡片）：名字、工作目录、选用模型、运行限制 */
export interface BotSettings {
  schemaVersion: 1;
  name: string;
  workspace: string;
  model: string;
  /** 单轮最多模型/工具往返次数 */
  maxSteps: number;
  /** 单轮最多工具调用次数 */
  maxToolCalls: number;
  /** 启用的工具名；undefined 表示全部启用 */
  enabledTools?: string[];
}

export const MAX_STEPS_LIMIT = 50;
export const MAX_TOOL_CALLS_LIMIT = 200;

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

export function normalizeModel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const model = value.trim();
  if (!model || model.length > 120) return fallback;
  return model;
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

export async function resolveWorkspace(value: unknown): Promise<string> {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("workspace is required");
  }
  const expanded = expandHome(value.trim());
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

async function loadWorkspace(value: unknown, fallback: string): Promise<string> {
  try {
    return await resolveWorkspace(value);
  } catch {
    return fallback;
  }
}

async function atomicWriteJson(file: string, data: unknown): Promise<void> {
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

  async load(fallbackModel: string): Promise<GlobalSettings> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<GlobalSettings>;
      const model = normalizeModel(parsed.model, fallbackModel);
      const models = normalizeModelList(parsed.models, [model]);
      return {
        schemaVersion: 1,
        model,
        models: models.includes(model) ? models : [model, ...models],
      };
    } catch {
      return { schemaVersion: 1, models: [fallbackModel], model: fallbackModel };
    }
  }

  async save(settings: GlobalSettings): Promise<void> {
    await atomicWriteJson(this.file, settings);
  }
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
      return {
        schemaVersion: 1,
        name: normalizeName(parsed.name, fallback.name),
        workspace: await loadWorkspace(parsed.workspace, fallback.workspace),
        model: normalizeModel(parsed.model, fallback.model),
        maxSteps: normalizeLimit(parsed.maxSteps, fallback.maxSteps, 1, MAX_STEPS_LIMIT),
        maxToolCalls: normalizeLimit(
          parsed.maxToolCalls,
          fallback.maxToolCalls,
          0,
          MAX_TOOL_CALLS_LIMIT,
        ),
        enabledTools: normalizeToolList(parsed.enabledTools) ?? fallback.enabledTools,
      };
    } catch {
      return { ...fallback, schemaVersion: 1 };
    }
  }

  async save(settings: BotSettings): Promise<void> {
    await atomicWriteJson(this.file, settings);
  }
}
