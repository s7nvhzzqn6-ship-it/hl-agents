import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  BotAutonomyLevel,
  BotCapabilityPack,
  BotDeployment,
  BotStatus,
  BotUiDescriptor,
} from "@hl/contracts";

export interface BotDefinition {
  schemaVersion: 1;
  id: string;
  name: string;
  alias?: string;
  purpose?: string;
  /** 专长标签（最多 8 个，每个不超过 24 字符） */
  specialties?: string[];
  /** 能力包：典型求助、边界、自主级别与主动性（旧 Bot 可缺省） */
  capability?: Partial<BotCapabilityPack>;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  /** 部署归属（为后续远端部署预留；缺省表示本机，旧数据兼容） */
  deployment?: BotDeployment;
  /** UI 描述符（身份/配置形态）；缺省按 general Bot 处理 */
  ui?: BotUiDescriptor;
  /** 归属用户（多用户隔离；缺省归 owner，旧数据兼容） */
  ownerUserId?: string;
  status: "active" | "paused" | "retired";
}

export const DEFAULT_BOT_ID = "main";

const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_NAME = 40;
const MAX_PURPOSE = 200;
const MAX_GROUP = 40;
const MAX_SOUL_CHARS = 16_000;
const MAX_SPECIALTIES = 8;
const MAX_SPECIALTY_CHARS = 24;
const MAX_CAPABILITY_EXAMPLES = 5;
const MAX_CAPABILITY_NOT_FOR = 5;
const MAX_CAPABILITY_LINE = 80;

function normalizeCapabilityLines(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim().replace(/\s+/g, " ").slice(0, MAX_CAPABILITY_LINE);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeCapabilityPack(
  value: unknown,
  fallback: Partial<BotCapabilityPack> = {},
): BotCapabilityPack {
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Partial<BotCapabilityPack>)
    : {};
  const examples = raw.examples !== undefined
    ? normalizeCapabilityLines(raw.examples, MAX_CAPABILITY_EXAMPLES)
    : normalizeCapabilityLines(fallback.examples, MAX_CAPABILITY_EXAMPLES);
  const notFor = raw.notFor !== undefined
    ? normalizeCapabilityLines(raw.notFor, MAX_CAPABILITY_NOT_FOR)
    : normalizeCapabilityLines(fallback.notFor, MAX_CAPABILITY_NOT_FOR);
  const autonomy: BotAutonomyLevel =
    raw.autonomy === "cautious" || raw.autonomy === "standard"
      ? raw.autonomy
      : fallback.autonomy === "cautious"
        ? "cautious"
        : "standard";
  const proactiveRaw: Partial<BotCapabilityPack["proactive"]> =
    raw.proactive && typeof raw.proactive === "object" ? raw.proactive : {};
  const fallbackProactive: Partial<BotCapabilityPack["proactive"]> = fallback.proactive ?? {};
  const lookAround =
    typeof proactiveRaw.lookAround === "boolean"
      ? proactiveRaw.lookAround
      : fallbackProactive.lookAround !== false;
  const followUps =
    typeof proactiveRaw.followUps === "boolean"
      ? proactiveRaw.followUps
      : fallbackProactive.followUps !== false;
  const profileAccess =
    raw.profileAccess === "full" || raw.profileAccess === "basic"
      ? raw.profileAccess
      : fallback.profileAccess === "full"
        ? "full"
        : "basic";
  return {
    examples,
    notFor,
    autonomy,
    proactive: { lookAround, followUps },
    profileAccess,
  };
}

export function effectiveCapabilityPack(value: unknown): BotCapabilityPack {
  return normalizeCapabilityPack(value);
}

export function normalizeSpecialties(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("specialties must be an array of strings");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim().replace(/\s+/g, " ").slice(0, MAX_SPECIALTY_CHARS);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= MAX_SPECIALTIES) break;
  }
  return out.length > 0 ? out : undefined;
}

export const DEFAULT_BOT_PURPOSE = "你的个人主助理";
const LEGACY_DEFAULT_PURPOSE = "Personal assistant";

function defaultSoul(bot: { name: string; purpose?: string }): string {
  return [
    "# " + bot.name,
    "",
    bot.purpose ?? DEFAULT_BOT_PURPOSE,
    "",
    "## 表达",
    "- 默认极简：先说结论，1–3 句话能说清就不展开",
    "- 不复述问题、不写铺垫/过程流水账，不复述已知信息",
    "- 不确定就直说不确定",
    "",
    "## 工作原则",
    "- 动手前先确认目标；完成后报告结果与依据",
  ].join("\n");
}

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id) || id.length > 64) {
    throw new Error("invalid bot id: " + id);
  }
}

function normalizeDeployment(value: unknown): BotDeployment | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<BotDeployment>;
  const out: BotDeployment = {};
  if (typeof raw.ownerNodeId === "string" && raw.ownerNodeId.trim()) out.ownerNodeId = raw.ownerNodeId.trim();
  if (raw.env === "windows" || raw.env === "wsl" || raw.env === "remote") out.env = raw.env;
  if (typeof raw.connectionId === "string" && raw.connectionId.trim()) out.connectionId = raw.connectionId.trim();
  if (typeof raw.workspace === "string" && raw.workspace.trim()) out.workspace = raw.workspace.trim();
  if (typeof raw.deployTemplateId === "string" && raw.deployTemplateId.trim()) out.deployTemplateId = raw.deployTemplateId.trim();
  if (typeof raw.deployTemplateName === "string" && raw.deployTemplateName.trim()) out.deployTemplateName = raw.deployTemplateName.trim();
  if (Array.isArray(raw.deployTemplateCapabilities)) out.deployTemplateCapabilities = raw.deployTemplateCapabilities.filter((c): c is string => typeof c === "string");
  if (typeof raw.deployTemplateVersion === "number" && raw.deployTemplateVersion > 0) out.deployTemplateVersion = Math.floor(raw.deployTemplateVersion);
  return Object.keys(out).length ? out : undefined;
}

function normalizeUi(value: unknown): BotUiDescriptor | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<BotUiDescriptor>;
  const out: BotUiDescriptor = {};
  if (typeof raw.kind === "string" && raw.kind.trim()) out.kind = raw.kind.trim().slice(0, 32);
  if (typeof raw.icon === "string" && raw.icon.trim()) out.icon = raw.icon.trim().slice(0, 32);
  if (typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)) out.color = raw.color;
  if (Array.isArray(raw.settingsTabs)) {
    const tabs = raw.settingsTabs.filter((t): t is string => typeof t === "string").slice(0, 16);
    if (tabs.length) out.settingsTabs = tabs;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeGroup(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const group = value.trim().slice(0, MAX_GROUP);
  return group || undefined;
}

function normalizeDefinition(raw: unknown, id: string): BotDefinition | null {
  const bot = raw as Partial<BotDefinition> | undefined;
  if (!bot || typeof bot !== "object") return null;
  const status =
    bot.status === "paused" || bot.status === "retired" ? bot.status : "active";
  const name = typeof bot.name === "string" && bot.name.trim() ? bot.name.trim().slice(0, MAX_NAME) : id;
  return {
    schemaVersion: 1,
    id,
    name,
    alias: typeof bot.alias === "string" ? bot.alias.slice(0, 64) : undefined,
    purpose:
      typeof bot.purpose === "string" && bot.purpose.trim()
        ? (bot.purpose.trim() === LEGACY_DEFAULT_PURPOSE ? DEFAULT_BOT_PURPOSE : bot.purpose.trim().slice(0, MAX_PURPOSE))
        : undefined,
    specialties: (() => {
      try {
        return normalizeSpecialties(bot.specialties);
      } catch {
        return undefined;
      }
    })(),
    ...(bot.capability && typeof bot.capability === "object"
      ? { capability: normalizeCapabilityPack(bot.capability) }
      : {}),
    group: normalizeGroup(bot.group),
    deployment: normalizeDeployment(bot.deployment),
    ui: normalizeUi(bot.ui),
    ownerUserId: typeof bot.ownerUserId === "string" && bot.ownerUserId.trim() ? bot.ownerUserId.trim() : undefined,
    status,
  };
}

/**
 * Bot 注册表：定义来自 ~/.hl/bots/<id>/bot.json。
 * 所有 Bot 都是用户可直接对话的对等实体，分组只做侧栏展示。
 */
export class BotRegistry {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private botFile(id: string): string {
    assertSafeId(id);
    return path.join(this.root, id, "bot.json");
  }

  private botDir(id: string): string {
    assertSafeId(id);
    return path.join(this.root, id);
  }

  /** 人格文件；不存在时按定义生成默认模板 */
  async readSoul(id: string, fallback: { name: string; purpose?: string }): Promise<string> {
    try {
      const content = await readFile(path.join(this.botDir(id), "SOUL.md"), "utf8");
      if (content.trim()) return content;
    } catch {
      // 不存在则生成默认
    }
    const soul = defaultSoul(fallback);
    await this.writeSoul(id, soul).catch(() => undefined);
    return soul;
  }

  async writeSoul(id: string, content: string): Promise<void> {
    if (!content.trim() || content.length > MAX_SOUL_CHARS) {
      throw new Error("soul must be 1.." + MAX_SOUL_CHARS + " characters");
    }
    await mkdir(this.botDir(id), { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.botDir(id), "SOUL.md"), content, { mode: 0o600 });
  }

  /** 记忆目录（Git Memory 仓库根，含 MEMORY.md） */
  memoryDir(id: string): string {
    return path.join(this.botDir(id), "memory");
  }

  /** 写回 MEMORY.md（宿主维护事实投影时使用；手写内容由投影函数保留） */
  async writeMemory(id: string, content: string): Promise<void> {
    assertSafeId(id);
    await mkdir(this.memoryDir(id), { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.memoryDir(id), "MEMORY.md"), content, { mode: 0o600 });
  }

  async readMemory(id: string): Promise<string> {
    try {
      return await readFile(path.join(this.memoryDir(id), "MEMORY.md"), "utf8");
    } catch {
      return "";
    }
  }

  /** 读取全部 Bot 定义；目录为空时确保默认 main Bot 存在 */
  async list(): Promise<BotDefinition[]> {
    const bots: BotDefinition[] = [];
    let ids: string[] = [];
    try {
      ids = (await readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      ids = [];
    }
    for (const id of ids) {
      try {
        const raw = JSON.parse(await readFile(this.botFile(id), "utf8")) as unknown;
        const bot = normalizeDefinition(raw, id);
        if (bot) bots.push(bot);
      } catch {
        // 跳过损坏的 bot 定义
      }
    }
    if (bots.length === 0) {
      const main = await this.upsert({
        id: DEFAULT_BOT_ID,
        name: "hl",
        purpose: DEFAULT_BOT_PURPOSE,
      });
      bots.push(main);
    }
    bots.sort((a, b) => a.id.localeCompare(b.id));
    return bots;
  }

  async get(id: string): Promise<BotDefinition | null> {
    assertSafeId(id);
    try {
      const raw = JSON.parse(await readFile(this.botFile(id), "utf8")) as unknown;
      return normalizeDefinition(raw, id);
    } catch {
      return null;
    }
  }

  /** 创建或更新 Bot 定义 */
  async upsert(input: {
    id: string;
    name: string;
    alias?: string;
    purpose?: string;
    specialties?: string[];
    capability?: Partial<BotCapabilityPack>;
    group?: string;
    status?: BotStatus;
    deployment?: BotDeployment;
    ui?: BotUiDescriptor;
    ownerUserId?: string;
  }): Promise<BotDefinition> {
    assertSafeId(input.id);
    const existing = await this.get(input.id);
    const purpose =
      input.purpose?.trim().slice(0, MAX_PURPOSE) ??
      existing?.purpose ??
      DEFAULT_BOT_PURPOSE;
    const specialties = normalizeSpecialties(
      "specialties" in input ? input.specialties : existing?.specialties,
    );
    const capability =
      input.capability !== undefined
        ? normalizeCapabilityPack(input.capability, existing?.capability)
        : existing?.capability;
    const bot: BotDefinition = {
      schemaVersion: 1,
      id: input.id,
      name: input.name.trim().slice(0, MAX_NAME) || input.id,
      alias: input.alias?.slice(0, 64) ?? existing?.alias,
      purpose,
      ...(specialties ? { specialties } : {}),
      ...(capability ? { capability } : {}),
      group: normalizeGroup(input.group ?? existing?.group),
      deployment: normalizeDeployment(input.deployment ?? existing?.deployment),
      ui: input.ui ?? existing?.ui,
      ownerUserId: input.ownerUserId ?? existing?.ownerUserId,
      status: input.status ?? existing?.status ?? "active",
    };
    await mkdir(path.dirname(this.botFile(input.id)), { recursive: true, mode: 0o700 });
    await writeFile(
      this.botFile(input.id),
      JSON.stringify(bot, null, 2) + "\n",
      { mode: 0o600 },
    );
    // 首次创建时生成默认人格
    await this.readSoul(input.id, { name: bot.name, purpose: bot.purpose }).catch(
      () => undefined,
    );
    return bot;
  }

  /** 只更新侧栏分组；传空字符串表示移出分组 */
  async setGroup(id: string, group?: string): Promise<BotDefinition> {
    const existing = await this.get(id);
    if (!existing) throw new Error("bot not found: " + id);
    return await this.upsert({
      id,
      name: existing.name,
      alias: existing.alias,
      purpose: existing.purpose,
      group: group ?? "",
    });
  }

  /** 更新能力包；upsert 会保留其余字段 */
  async setCapability(id: string, capability: Partial<BotCapabilityPack>): Promise<BotDefinition> {
    const existing = await this.get(id);
    if (!existing) throw new Error("bot not found: " + id);
    return await this.upsert({
      id,
      name: existing.name,
      alias: existing.alias,
      purpose: existing.purpose,
      specialties: existing.specialties,
      capability: normalizeCapabilityPack(capability, existing.capability),
      group: existing.group,
    });
  }

  /** 更新专长标签；upsert 会保留其余字段 */
  async setSpecialties(id: string, specialties: string[]): Promise<BotDefinition> {
    const existing = await this.get(id);
    if (!existing) throw new Error("bot not found: " + id);
    let normalized: string[] | undefined;
    try {
      normalized = normalizeSpecialties(specialties);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    return await this.upsert({
      id,
      name: existing.name,
      alias: existing.alias,
      purpose: existing.purpose,
      specialties: normalized,
      group: existing.group,
    });
  }

  /** 只更新生命周期状态（active / paused / retired），其余字段原样保留 */
  async setStatus(id: string, status: BotStatus): Promise<BotDefinition> {
    const existing = await this.get(id);
    if (!existing) throw new Error("bot not found: " + id);
    return await this.upsert({
      id,
      name: existing.name,
      alias: existing.alias,
      purpose: existing.purpose,
      group: existing.group,
      status,
    });
  }

  /** 彻底删除 Bot 元数据目录（含 SOUL / 记忆 / 知识库 / 笔记）。不涉及用户工作区。 */
  async remove(id: string): Promise<boolean> {
    const dir = this.botDir(id); // 内含 assertSafeId
    const existed = await this.get(id);
    if (!existed) return false;
    await rm(dir, { recursive: true, force: true });
    return true;
  }
}