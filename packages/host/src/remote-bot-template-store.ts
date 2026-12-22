/**
 * 远端 Bot 部署模板存储（owner/admin 全局）。
 * 落盘 dataDir/remote-bot-templates.json，复用 atomicWriteJson。
 * 内置 full/coding/minimal 三套只读模板；capabilities 固定枚举并去重。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RemoteBotCapability, RemoteBotTemplate } from "@hl/contracts";
import { REMOTE_BOT_CAPABILITIES, HttpError } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";

const FILE = "remote-bot-templates.json";
const HISTORY_FILE = "remote-bot-template-versions.json";
const NAME_MAX = 40;
const DESC_MAX = 200;

function caps(input: RemoteBotCapability[]): RemoteBotCapability[] {
  return Array.from(new Set(input.filter((c) => REMOTE_BOT_CAPABILITIES.includes(c))));
}

function builtins(now: number): RemoteBotTemplate[] {
  return [
    { id: "full", name: "全功能", description: "启用全部远端能力（当前仅工具开关即时生效）", capabilities: [...REMOTE_BOT_CAPABILITIES], version: 1, builtin: true, createdAt: now, updatedAt: now },
    { id: "coding", name: "编码强化", description: "工具 / Skills / MCP / 编码助手 / 电脑操作", capabilities: caps(["tools", "skills", "mcp", "codeAgent", "computer"]), version: 1, builtin: true, createdAt: now, updatedAt: now },
    { id: "minimal", name: "极简", description: "仅保留工具（命令执行）能力", capabilities: caps(["tools"]), version: 1, builtin: true, createdAt: now, updatedAt: now },
  ];
}

function normalizeName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > NAME_MAX) throw new HttpError(422, "INVALID_INPUT", "name must be 1.." + NAME_MAX + " characters");
  return name;
}
function normalizeDescription(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > DESC_MAX) throw new HttpError(422, "INVALID_INPUT", "description must be at most " + DESC_MAX + " characters");
  return value.trim();
}
function normalizeCaps(value: unknown): RemoteBotCapability[] {
  if (!Array.isArray(value) || value.some((c) => typeof c !== "string" || !REMOTE_BOT_CAPABILITIES.includes(c as RemoteBotCapability))) {
    throw new HttpError(422, "INVALID_INPUT", "capabilities 只能包含已知能力枚举");
  }
  const list = caps(value as RemoteBotCapability[]);
  if (list.length === 0) throw new HttpError(422, "INVALID_INPUT", "capabilities 不能为空");
  return list;
}

export class RemoteBotTemplateStore {
  private readonly file: string;
  private readonly historyFile: string;
  private templates: RemoteBotTemplate[] = [];
  private history: Record<string, RemoteBotTemplate[]> = {};

  constructor(dataDir: string) {
    this.file = path.join(dataDir, FILE);
    this.historyFile = path.join(dataDir, HISTORY_FILE);
  }

  async load(): Promise<void> {
    let raw: unknown;
    try { raw = JSON.parse(await readFile(this.file, "utf8")); } catch { raw = null; }
    const now = Date.now();
    const seeds = builtins(now);
    if (!Array.isArray(raw)) {
      this.templates = seeds;
      await this.persist();
      return;
    }
    const parsed: RemoteBotTemplate[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const t = item as Partial<RemoteBotTemplate>;
      if (typeof t.id !== "string" || !t.id || typeof t.name !== "string") continue;
      parsed.push({
        id: t.id, name: t.name,
        ...(typeof t.description === "string" ? { description: t.description } : {}),
        capabilities: Array.isArray(t.capabilities) ? caps(t.capabilities) : [],
        version: typeof t.version === "number" && t.version > 0 ? Math.floor(t.version) : 1,
        ...(t.builtin ? { builtin: true } : {}),
        createdAt: typeof t.createdAt === "number" ? t.createdAt : now,
        updatedAt: typeof t.updatedAt === "number" ? t.updatedAt : now,
      });
    }
    for (const seed of seeds) if (!parsed.some((t) => t.id === seed.id)) parsed.push(seed);
    this.templates = parsed;
    try {
      this.history = JSON.parse(await readFile(this.historyFile, "utf8")) as Record<string, RemoteBotTemplate[]>;
    } catch { this.history = {}; }
    for (const template of this.templates) {
      if (!this.history[template.id]) this.history[template.id] = [template];
    }
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.templates);
    await atomicWriteJson(this.historyFile, this.history);
  }

  versionHistory(id: string): RemoteBotTemplate[] {
    return (this.history[id] ?? []).map((t) => ({ ...t, capabilities: [...t.capabilities] }));
  }

  /** 回滚到历史版本：生成新版本号（保留审计轨迹），返回新模板。 */
  async rollback(id: string, version: number): Promise<RemoteBotTemplate | undefined> {
    const target = (this.history[id] ?? []).find((t) => t.version === version);
    if (!target) return undefined;
    return await this.upsert({ id, name: target.name, description: target.description, capabilities: target.capabilities });
  }

  list(): RemoteBotTemplate[] {
    return this.templates.map((t) => ({ ...t, capabilities: [...t.capabilities] }));
  }

  get(id: string): RemoteBotTemplate | undefined {
    const t = this.templates.find((entry) => entry.id === id);
    return t ? { ...t, capabilities: [...t.capabilities] } : undefined;
  }

  private slug(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "template";
    let id = base;
    let n = 2;
    while (this.templates.some((t) => t.id === id)) id = base + "-" + n++;
    return id;
  }

  async upsert(input: { id?: unknown; name: unknown; description?: unknown; capabilities: unknown }): Promise<RemoteBotTemplate> {
    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description);
    const capabilities = normalizeCaps(input.capabilities);
    const id = typeof input.id === "string" && input.id.trim() ? input.id.trim() : this.slug(name);
    const existing = this.templates.find((t) => t.id === id);
    if (existing?.builtin) throw new HttpError(403, "FORBIDDEN", "内置模板不可修改");
    const now = Date.now();
    const next: RemoteBotTemplate = {
      id, name, ...(description ? { description } : {}), capabilities,
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    if (existing) this.templates[this.templates.indexOf(existing)] = next;
    else this.templates.push(next);
    this.history[id] = [...(this.history[id] ?? []), next].slice(-50);
    await this.persist();
    return { ...next, capabilities: [...next.capabilities] };
  }

  async import(input: { id?: string; name: string; description?: string; capabilities: RemoteBotCapability[] }): Promise<RemoteBotTemplate> {
    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description);
    const capabilities = normalizeCaps(input.capabilities);
    const base = input.id && /^[a-z0-9][a-z0-9._-]*$/.test(input.id) ? input.id : this.slug(name);
    let id = base;
    let n = 2;
    while (this.templates.some((t) => t.id === id)) {
      id = base + "-" + n++;
    }
    const now = Date.now();
    const next: RemoteBotTemplate = {
      id, name, ...(description ? { description } : {}), capabilities, version: 1, createdAt: now, updatedAt: now,
    };
    this.templates.push(next);
    await this.persist();
    return { ...next, capabilities: [...next.capabilities] };
  }

  async remove(id: string): Promise<boolean> {
    const t = this.templates.find((entry) => entry.id === id);
    if (!t) return false;
    if (t.builtin) throw new HttpError(403, "FORBIDDEN", "内置模板不可删除");
    this.templates.splice(this.templates.indexOf(t), 1);
    await this.persist();
    return true;
  }
}
