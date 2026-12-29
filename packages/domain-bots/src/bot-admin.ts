import { createHash } from "node:crypto";
import type { BotSummary, HostEvent } from "@hl/contracts";
import type { BotRegistry } from "./bots.ts";
import { normalizeCapabilityPack, normalizeSpecialties } from "./bots.ts";
import type { ConversationState } from "@hl/domain-bots";
import { normalizeAvatar } from "./settings.ts";
import { HttpError } from "@hl/contracts";

/** Bot 创建需要的 BotManager 能力。 */
interface Ctx {
  registry: BotRegistry;
  ensureState(botId: string): Promise<ConversationState>;
  broadcastHost(event: HostEvent): void;
  botSummaries(): BotSummary[];
  noteBotOwner?(botId: string, ownerUserId?: string): void;
  refreshBotProfiles?(): Promise<void>;
  /** 出场绑定：巡视与记忆维护两个默认自动化 */
  bindBotAutomations?(botId: string): Promise<void>;
}

export const botAdmin = {
  /** 列出已归档 Bot；供前端提供恢复入口，不参与常规对话列表 */
  async archivedBots(this: Ctx): Promise<BotSummary[]> {
    const definitions = await this.registry.list();
    return definitions
      .filter((definition) => definition.status === "retired")
      .map((definition) => ({
        id: definition.id,
        name: definition.name,
        ...(definition.alias ? { alias: definition.alias } : {}),
        status: "retired" as const,
        runtime: "sleeping" as const,
        phase: "idle" as const,
        unread: 0,
        lastActiveAt: new Date(0).toISOString(),
      }));
  },

  /**
   * 创建 Bot。内部 id 规则（统一约定）：
   * 1. 显式传 id 时优先使用，必须匹配 /^[a-z0-9][a-z0-9._-]*$/，重复直接 409；
   * 2. 名字含 ASCII 时取 ASCII slug（Researcher → researcher）；
   * 3. 纯中文名不再塌缩成 "bot"，改为 bot-<名字 sha256 前 8 位>，稳定且可区分；
   * 4. 委派时用 id、中文名或 alias 都能命中（见 findDelegateTarget）。
   */
  async createBot(
    this: Ctx,
    input: {
      name?: unknown;
      alias?: unknown;
      purpose?: unknown;
      specialties?: unknown;
      capability?: unknown;
      avatar?: unknown;
      id?: unknown;
      group?: unknown;
      ownerUserId?: unknown;
    },
  ): Promise<BotSummary> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 40) {
      throw new HttpError(422, "INVALID_INPUT", "name must be 1..40 characters");
    }
    const capability = input.capability !== undefined ? normalizeCapabilityPack(input.capability) : undefined;
    let group: string | undefined;
    if (input.group !== undefined) {
      if (typeof input.group !== "string" || input.group.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "group must be at most 40 characters");
      }
      group = input.group.trim() || undefined;
    }
    let specialties: string[] | undefined;
    if (input.specialties !== undefined) {
      if (
        !Array.isArray(input.specialties) ||
        input.specialties.some((item) => typeof item !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "specialties must be an array of strings");
      }
      specialties = normalizeSpecialties(input.specialties);
    }
    const explicit = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
    if (explicit && !/^[a-z0-9][a-z0-9._-]*$/.test(explicit)) {
      throw new HttpError(422, "INVALID_INPUT", "id 只能用小写字母、数字、点、下划线和连字符，且以字母或数字开头");
    }
    let base = explicit;
    if (!base) {
      base = name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
      if (!base || !/^[a-z0-9]/.test(base)) {
        base = "bot-" + createHash("sha256").update(name).digest("hex").slice(0, 8);
      }
    }
    if (explicit && (await this.registry.get(base))) {
      throw new HttpError(409, "BOT_ID_EXISTS", `bot id 已被占用：${base}`);
    }
    let id = base;
    let n = 2;
    while (await this.registry.get(id)) {
      id = base + "-" + n;
      n += 1;
      if (n > 100) throw new HttpError(409, "INVALID_INPUT", "cannot derive unique bot id");
    }
    const bot = await this.registry.upsert({
      id,
      name,
      alias:
        typeof input.alias === "string" && input.alias.trim()
          ? input.alias.trim()
          : /[^\x00-\x7f]/.test(name)
            ? name
            : undefined,
      purpose:
        typeof input.purpose === "string" && input.purpose.trim()
          ? input.purpose.trim()
          : undefined,
      specialties,
      ...(capability ? { capability } : {}),
      group,
      ownerUserId: typeof input.ownerUserId === "string" && input.ownerUserId.trim() ? input.ownerUserId.trim() : undefined,
    });
    this.noteBotOwner?.(bot.id, bot.ownerUserId);
    await this.refreshBotProfiles?.();
    const state = await this.ensureState(bot.id);
    const avatar = normalizeAvatar(input.avatar);
    if (avatar) {
      state.profile = { ...state.profile, avatar };
      await state.botSettings.save(state.profile);
    }
    // Bot 出场即绑定两个默认自动化：巡视与记忆维护
    await this.bindBotAutomations?.(bot.id).catch(() => undefined);
    this.broadcastHost({ type: "bot.changed", id: bot.id, action: "created" });
    return this.botSummaries().find((entry) => entry.id === bot.id)!;
  },

  /** 把旧的无主 Bot 归属到指定账号（账号模式下迁移单用户时期的 main） */
  async assignBotOwner(this: Ctx, botId: string, ownerUserId: string): Promise<void> {
    const def = await this.registry.get(botId);
    if (!def) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (def.ownerUserId === ownerUserId) return;
    await this.registry.upsert({ id: def.id, name: def.name, ownerUserId });
    this.noteBotOwner?.(botId, ownerUserId);
    this.broadcastHost({ type: "bot.changed", id: botId, action: "updated" });
  },
};

export type BotAdmin = {
  [K in keyof typeof botAdmin]: (
    ...args: Parameters<(typeof botAdmin)[K]>
  ) => ReturnType<(typeof botAdmin)[K]>;
};
