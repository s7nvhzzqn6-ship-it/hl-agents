import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface WebSettings {
  schemaVersion: 1;
  model: string;
  workspace: string;
}

export function normalizeModel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const model = value.trim();
  if (!model || model.length > 120) return fallback;
  return model;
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

export class SettingsStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "settings.json");
  }

  async load(fallbackModel: string, fallbackWorkspace: string): Promise<WebSettings> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<WebSettings>;
      return {
        schemaVersion: 1,
        model: normalizeModel(parsed.model, fallbackModel),
        workspace: await loadWorkspace(parsed.workspace, fallbackWorkspace),
      };
    } catch {
      return { schemaVersion: 1, model: fallbackModel, workspace: fallbackWorkspace };
    }
  }

  async save(settings: WebSettings): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + process.pid + "." + randomUUID() + ".tmp";
    await writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    await rename(temp, this.file);
  }
}
