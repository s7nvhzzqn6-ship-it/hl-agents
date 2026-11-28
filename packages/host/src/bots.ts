import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MemoryScope, SpecialistProfile, ToolGrant } from "@hl/protocol";

export interface BotDefinition {
  schemaVersion: 1;
  id: string;
  name: string;
  alias?: string;
  kind: "main" | "sub";
  parentId?: string;
  roleId: string;
  purpose?: string;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  status: "active" | "paused" | "retired";
  /** 专助手档案；仅 kind=sub 保存，通信边界恒为禁止 */
  specialist?: SpecialistProfile;
}

export const DEFAULT_BOT_ID = "main";

const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_NAME = 40;
const MAX_PURPOSE = 200;
const MAX_GROUP = 40;
const MAX_SOUL_CHARS = 16_000;
const MAX_DOMAIN = 64;
const MAX_CAPABILITIES = 50;
const MAX_CAPABILITY = 100;
const MAX_TOOLS = 50;
const MAX_SCOPE_KEYS = 100;
const SCOPE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function defaultSoul(bot: { name: string; purpose?: string }): string {
  return [
    "# " + bot.name,
    "",
    bot.purpose ?? "Personal assistant",
    "",
    "## 表达",
    "- 先说结论，再给出细节",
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

function normalizeStringList(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item || out.includes(item)) continue;
    out.push(item.slice(0, maxLength));
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeToolGrants(value: unknown): ToolGrant[] {
  if (!Array.isArray(value)) return [];
  const out: ToolGrant[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const grant = raw as Partial<ToolGrant>;
    if (typeof grant.name !== "string" || !grant.name.trim()) continue;
    if (out.some((item) => item.name === grant.name!.trim())) continue;
    const sideEffects =
      grant.sideEffects === "none" ||
      grant.sideEffects === "read" ||
      grant.sideEffects === "write" ||
      grant.sideEffects === "external"
        ? grant.sideEffects
        : "read";
    out.push({
      name: grant.name.trim().slice(0, 64),
      purpose: typeof grant.purpose === "string" ? grant.purpose.trim().slice(0, 300) : "",
      sideEffects,
    });
    if (out.length >= MAX_TOOLS) break;
  }
  return out;
}

function normalizeGroup(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const group = value.trim().slice(0, MAX_GROUP);
  return group || undefined;
}

function normalizeMemoryScope(raw: Partial<MemoryScope> | undefined): MemoryScope {
  const keys = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const key = item.trim();
      if (!SCOPE_KEY.test(key) || key.length > 128 || out.includes(key)) continue;
      out.push(key);
      if (out.length >= MAX_SCOPE_KEYS) break;
    }
    return out;
  };
  const readKeys = keys(raw?.readKeys);
  const writeKeys = keys(raw?.writeKeys).filter((key) => readKeys.includes(key));
  return { readKeys, writeKeys, privateNotes: raw?.privateNotes !== false };
}

function normalizeSpecialist(
  raw: unknown,
  kind: "main" | "sub",
): SpecialistProfile | undefined {
  if (kind !== "sub") return undefined;
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<SpecialistProfile>;
  const domain =
    typeof input.domain === "string" && input.domain.trim()
      ? input.domain.trim().slice(0, MAX_DOMAIN)
      : "general";
  return {
    domain,
    capabilities: normalizeStringList(input.capabilities, MAX_CAPABILITIES, MAX_CAPABILITY),
    tools: normalizeToolGrants(input.tools),
    memoryScope: normalizeMemoryScope(input.memoryScope),
    mayWriteSharedFacts: input.mayWriteSharedFacts === true,
    mayContactUser: false,
    mayContactSpecialists: false,
  };
}

function normalizeDefinition(raw: unknown, id: string): BotDefinition | null {
  const bot = raw as Partial<BotDefinition> | undefined;
  if (!bot || typeof bot !== "object") return null;
  const kind = bot.kind === "sub" ? "sub" : "main";
  const status =
    bot.status === "paused" || bot.status === "retired" ? bot.status : "active";
  const name = typeof bot.name === "string" && bot.name.trim() ? bot.name.trim().slice(0, MAX_NAME) : id;
  return {
    schemaVersion: 1,
    id,
    name,
    alias: typeof bot.alias === "string" ? bot.alias.slice(0, 64) : undefined,
    kind,
    parentId: kind === "sub" && typeof bot.parentId === "string" ? bot.parentId : undefined,
    roleId: typeof bot.roleId === "string" ? bot.roleId.slice(0, 64) : "principal",
    purpose:
      typeof bot.purpose === "string" && bot.purpose.trim()
        ? bot.purpose.trim().slice(0, MAX_PURPOSE)
        : undefined,
    group: normalizeGroup(bot.group),
    status,
    specialist: normalizeSpecialist(bot.specialist, kind),
  };
}

/**
 * Bot 注册表（W2a）：定义来自 ~/.hl/bots/<id>/bot.json（与 BOTS.md 的
 * ~/.hl/bots/<id>/bot.yaml 约定同目录；W4 接 harness BotRegistry 时可平滑迁移）。
 * main Bot 是用户可直接对话的对等实体；sub 只在 Work/Activity 中 inspect（W4）。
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
        purpose: "Personal assistant",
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

  /** 创建或更新 Bot 定义（W2a 仅 main；创建 sub 与角色编辑在 W4） */
  async upsert(input: {
    id: string;
    name: string;
    alias?: string;
    purpose?: string;
    kind?: "main" | "sub";
    parentId?: string;
    specialist?: Partial<SpecialistProfile>;
    group?: string;
  }): Promise<BotDefinition> {
    assertSafeId(input.id);
    const existing = await this.get(input.id);
    const kind = input.kind ?? existing?.kind ?? "main";
    const purpose =
      input.purpose?.trim().slice(0, MAX_PURPOSE) ??
      existing?.purpose ??
      "Personal assistant";
    const bot: BotDefinition = {
      schemaVersion: 1,
      id: input.id,
      name: input.name.trim().slice(0, MAX_NAME) || input.id,
      alias: input.alias?.slice(0, 64) ?? existing?.alias,
      kind,
      parentId: kind === "sub" ? input.parentId ?? existing?.parentId : undefined,
      roleId: existing?.roleId ?? "principal",
      purpose,
      group: normalizeGroup(input.group ?? existing?.group),
      status: existing?.status ?? "active",
      specialist: normalizeSpecialist(input.specialist ?? existing?.specialist, kind),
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
      kind: existing.kind,
      parentId: existing.parentId,
      specialist: existing.specialist,
      group: group ?? "",
    });
  }
}
