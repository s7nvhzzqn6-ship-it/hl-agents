/**
 * Bot 模板存储（按 ownerUserId 隔离）。
 * - 落盘 dataDir/bot-templates.json，复用 atomicWriteJson
 * - 模板只能由 save-template / 导入产生，管理接口只改名称/说明
 * - config 字段做白名单校验；不保存 skillDirs* 等本机绝对路径
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BotTemplate, BotTemplateConfig } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";

const FILE = "bot-templates.json";
const NAME_MAX = 40;
const DESC_MAX = 200;
const SOUL_MAX = 20_000;
const LIST_MAX = 256;
const STRING_MAX = 2_048;

/** config 白名单：模板只含这些字段；其它字段（含 skillDirs* / 身份 / 目录）一律忽略 */
const CONFIG_KEYS = [
  "model", "reasoningEffort", "maxSteps", "maxToolCalls", "contextChars",
  "enabledTools", "enabledSkills", "enabledSkillsWsl", "enabledSkillsRemote",
  "enabledMcpServers", "enabledMcpTools", "enabledConnectors",
  "codeAgent", "codeAgentCapabilities", "codeAgentCapabilitiesWsl", "codeAgentCapabilitiesRemote",
  "soul", "ui",
] as const;
const LIST_KEYS = new Set<string>([
  "enabledTools", "enabledSkills", "enabledSkillsWsl", "enabledSkillsRemote",
  "enabledMcpServers", "enabledMcpTools", "enabledConnectors",
]);
const NUMBER_KEYS = new Set<string>(["maxSteps", "maxToolCalls", "contextChars"]);

export function normalizeBotTemplateConfig(raw: unknown): BotTemplateConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of CONFIG_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (LIST_KEYS.has(key)) {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length > STRING_MAX)) {
        throw new HttpError(422, "INVALID_INPUT", key + " must be a string array");
      }
      out[key] = Array.from(new Set(value as string[])).slice(0, LIST_MAX);
    } else if (NUMBER_KEYS.has(key)) {
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
      // 非法/缺省数值直接忽略，避免 save-template 因单个字段失败
      if (!Number.isInteger(n) || n < 0 || n > 100000) continue;
      out[key] = n;
    } else if (key === "soul") {
      if (typeof value !== "string" || value.length > SOUL_MAX) throw new HttpError(422, "INVALID_INPUT", "soul must be a string within limit");
      out[key] = value;
    } else if (key === "ui") {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(422, "INVALID_INPUT", "ui must be an object");
      const ui = value as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      if (typeof ui.kind === "string" && ui.kind.length <= 64) next.kind = ui.kind;
      if (Array.isArray(ui.settingsTabs) && ui.settingsTabs.every((t) => typeof t === "string" && t.length <= 64)) {
        next.settingsTabs = Array.from(new Set(ui.settingsTabs as string[])).slice(0, 32);
      }
      out[key] = next;
    } else if (typeof value === "string" && value.length <= STRING_MAX) {
      out[key] = value;
    } else if (value === null) {
      // codeAgent: null 表示不挂载执行手
      out[key] = null;
    } else if (typeof value === "object" && !Array.isArray(value)) {
      // codeAgent / codeAgentCapabilities*：结构由 updateBotSettings 应用时校验，这里只做体积限制
      const text = JSON.stringify(value);
      if (text.length > 20_000) throw new HttpError(422, "INVALID_INPUT", key + " is too large");
      out[key] = value;
    } else {
      // 其它非法值忽略，避免单个字段导致整包失败
      continue;
    }
  }
  return out as BotTemplateConfig;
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

export class BotTemplateStore {
  private readonly file: string;
  private templates: BotTemplate[] = [];

  constructor(dataDir: string) {
    this.file = path.join(dataDir, FILE);
  }

  async load(): Promise<void> {
    let raw: unknown;
    try { raw = JSON.parse(await readFile(this.file, "utf8")); } catch { raw = null; }
    const out: BotTemplate[] = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const t = item as Partial<BotTemplate>;
        if (typeof t.id !== "string" || !t.id || typeof t.name !== "string") continue;
        out.push({
          id: t.id,
          name: t.name,
          ...(typeof t.description === "string" ? { description: t.description } : {}),
          ...(typeof t.ownerUserId === "string" ? { ownerUserId: t.ownerUserId } : {}),
          config: normalizeBotTemplateConfig(t.config),
          createdAt: typeof t.createdAt === "number" ? t.createdAt : Date.now(),
          updatedAt: typeof t.updatedAt === "number" ? t.updatedAt : Date.now(),
        });
      }
    }
    this.templates = out;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.templates);
  }

  /** 可见范围：未归属旧模板所有人可见；否则仅本人 */
  list(ownerUserId?: string): BotTemplate[] {
    return this.templates
      .filter((t) => !t.ownerUserId || !ownerUserId || t.ownerUserId === ownerUserId)
      .map((t) => ({ ...t, config: { ...t.config } }));
  }

  get(id: string, ownerUserId?: string): BotTemplate | undefined {
    const t = this.templates.find((entry) => entry.id === id);
    if (!t) return undefined;
    if (t.ownerUserId && ownerUserId && t.ownerUserId !== ownerUserId) return undefined;
    return { ...t, config: { ...t.config } };
  }

  private slug(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "bot-template";
    let id = base;
    let n = 2;
    while (this.templates.some((t) => t.id === id)) id = base + "-" + n++;
    return id;
  }

  async save(input: { id?: string; name: unknown; description?: unknown; config: unknown; ownerUserId?: string }): Promise<BotTemplate> {
    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description);
    const config = normalizeBotTemplateConfig(input.config);
    const existing = typeof input.id === "string" ? this.templates.find((t) => t.id === input.id) : undefined;
    if (existing && existing.ownerUserId && input.ownerUserId && existing.ownerUserId !== input.ownerUserId) {
      throw new HttpError(403, "FORBIDDEN", "无权修改该模板");
    }
    const now = Date.now();
    const next: BotTemplate = {
      id: existing?.id ?? this.slug(name),
      name,
      ...(description ? { description } : {}),
      ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      config,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existing) this.templates[this.templates.indexOf(existing)] = next;
    else this.templates.push(next);
    await this.persist();
    return { ...next, config: { ...next.config } };
  }

  /** 只允许改名称/说明 */
  async rename(id: string, input: { name: unknown; description?: unknown }, ownerUserId?: string): Promise<BotTemplate> {
    const t = this.templates.find((entry) => entry.id === id);
    if (!t) throw new HttpError(404, "TEMPLATE_NOT_FOUND", "模板不存在");
    if (t.ownerUserId && ownerUserId && t.ownerUserId !== ownerUserId) throw new HttpError(403, "FORBIDDEN", "无权修改该模板");
    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description);
    const next: BotTemplate = {
      ...t, name,
      ...(description !== undefined ? { description } : {}),
      updatedAt: Date.now(),
    };
    this.templates[this.templates.indexOf(t)] = next;
    await this.persist();
    return { ...next, config: { ...next.config } };
  }

  /** 把旧本地账号名下的模板迁移到 Gateway 账号（按用户名匹配后的数据归一） */
  async migrateOwner(fromUserId: string, toUserId: string): Promise<number> {
    if (!fromUserId || !toUserId || fromUserId === toUserId) return 0;
    let changed = 0;
    for (let i = 0; i < this.templates.length; i++) {
      const template = this.templates[i]!;
      if (template.ownerUserId !== fromUserId) continue;
      this.templates[i] = { ...template, ownerUserId: toUserId, updatedAt: Date.now() };
      changed += 1;
    }
    if (changed > 0) await this.persist();
    return changed;
  }

  async remove(id: string, ownerUserId?: string): Promise<boolean> {
    const t = this.templates.find((entry) => entry.id === id);
    if (!t) return false;
    if (t.ownerUserId && ownerUserId && t.ownerUserId !== ownerUserId) throw new HttpError(403, "FORBIDDEN", "无权删除该模板");
    this.templates.splice(this.templates.indexOf(t), 1);
    await this.persist();
    return true;
  }
}
