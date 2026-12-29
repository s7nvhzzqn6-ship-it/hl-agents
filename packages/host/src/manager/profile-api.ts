/** 共享个人档案门面与 Agent 工具（profile_read / profile_propose / profile_update）。 */
import type { Tool, ToolResult } from "@hl/agent-core";
import { HttpError } from "@hl/contracts";
import type {
  BotCapabilityPack,
  ProfileProposalView,
  ProfileSectionView,
  ProfileView,
} from "@hl/contracts";
import type { BotRegistry, ConversationState } from "@hl/domain-bots";
import type { ProfileStore } from "../profiles.ts";
import { matterScopeKey } from "../matters.ts";

interface ProfileCtx {
  profileStore: ProfileStore;
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  botProfileOf?(botId: string): { capability?: BotCapabilityPack } | undefined;
  isPrimaryBot(botId: string): boolean;
  broadcastHost(event: { type: "profile.changed"; botId?: string }): void;
  profileOwnerKeyForBot(botId: string): Promise<string>;
}

const ok = (content: string): ToolResult => ({ ok: true, content });
const fail = (error: unknown): ToolResult => {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    content: message,
    error: { code: error instanceof HttpError ? error.code : "PROFILE_ERROR", message, retryable: false },
  };
};

export const profileApi = {
  async profileOwnerKeyForBot(this: ProfileCtx, botId: string): Promise<string> {
    const def = await this.registry.get(botId);
    return matterScopeKey(def?.ownerUserId);
  },

  async profileView(this: ProfileCtx, ownerUserId?: string): Promise<ProfileView> {
    await this.profileStore.load();
    const view = this.profileStore.get(matterScopeKey(ownerUserId));
    return {
      sections: view.sections,
      proposals: view.proposals.filter((proposal) => proposal.status === "pending"),
    };
  },

  async profileSectionUpsert(
    this: ProfileCtx,
    ownerUserId: string | undefined,
    input: { id?: string; title: string; category?: string; sensitivity?: unknown; content: string },
    updatedBy = "user",
  ): Promise<ProfileSectionView> {
    await this.profileStore.load();
    const section = await this.profileStore.upsertSection(matterScopeKey(ownerUserId), input, updatedBy);
    this.broadcastHost({ type: "profile.changed" });
    return section;
  },

  async profileSectionDelete(this: ProfileCtx, ownerUserId: string | undefined, id: string): Promise<boolean> {
    await this.profileStore.load();
    const removed = await this.profileStore.deleteSection(matterScopeKey(ownerUserId), id);
    if (removed) this.broadcastHost({ type: "profile.changed" });
    return removed;
  },

  async profileDecision(
    this: ProfileCtx,
    ownerUserId: string | undefined,
    id: string,
    accept: boolean,
  ): Promise<ProfileProposalView> {
    await this.profileStore.load();
    const decided = await this.profileStore.decideProposal(matterScopeKey(ownerUserId), id, accept, "owner");
    this.broadcastHost({ type: "profile.changed" });
    return decided;
  },

  /** 今天页/待你决定用的档案建议视图：按可见 Bot 过滤。 */
  async profileProposalViews(this: ProfileCtx, allowedBotIds?: string[]): Promise<ProfileProposalView[]> {
    await this.profileStore.load();
    const allowed = allowedBotIds ? new Set(allowedBotIds) : null;
    const defs = await this.registry.list();
    const keys = new Set<string>();
    for (const def of defs) keys.add(matterScopeKey(def.ownerUserId));
    if (keys.size === 0) keys.add("local");
    const names = new Map(defs.map((def) => [def.id, def.name]));
    const out: ProfileProposalView[] = [];
    for (const key of keys) {
      for (const proposal of this.profileStore.get(key).proposals) {
        if (proposal.status !== "pending") continue;
        if (allowed && !allowed.has(proposal.botId)) continue;
        out.push({ ...proposal, ...(names.get(proposal.botId) ? { botName: names.get(proposal.botId) } : {}) });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  },

  async profileProposeFromBot(
    this: ProfileCtx,
    botId: string,
    input: { title: string; category?: string; sensitivity?: unknown; content: string; reason?: string },
  ): Promise<ProfileProposalView> {
    const def = await this.registry.get(botId);
    if (!def) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    await this.profileStore.load();
    const proposal = await this.profileStore.createProposal(matterScopeKey(def.ownerUserId), {
      botId,
      ...(def.name ? { botName: def.name } : {}),
      title: input.title,
      ...(input.category ? { category: input.category } : {}),
      ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
      content: input.content,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    this.broadcastHost({ type: "profile.changed", botId });
    return proposal;
  },

  /** 助理可读取的档案分区：主助理全部；专长助理默认仅 basic，profileAccess=full 时可读敏感分区。 */
  async profileReadableForBot(this: ProfileCtx, botId: string): Promise<ProfileSectionView[]> {
    const key = await this.profileOwnerKeyForBot(botId);
    await this.profileStore.load();
    const sections = this.profileStore.get(key).sections;
    if (this.isPrimaryBot(botId)) return sections;
    const full = this.botProfileOf?.(botId)?.capability?.profileAccess === "full";
    return sections.filter((section) => section.sensitivity === "basic" || full);
  },

  buildProfileTools(this: ProfileCtx, botId: string): Tool[] {
    const api = this as unknown as ProfileCtx & typeof profileApi;
    const tools: Tool[] = [
      {
        name: "profile_read",
        description: "读取用户允许你查看的个人档案分区（称呼、偏好、长期目标等；敏感分区默认仅主助理可读）。需要了解用户偏好或背景时先看这里。",
        risk: "read",
        idempotent: true,
        parallelSafe: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            const sections = await api.profileReadableForBot(botId);
            return ok(JSON.stringify({ sections }));
          } catch (error) {
            return fail(error);
          }
        },
      },
      {
        name: "profile_propose",
        description: "如果你发现值得跨对话记住的用户长期信息（偏好/目标/重要的人等），提交一条个人档案建议；用户确认后才会写入共享档案，不会立刻生效。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "简短标题，如“作息习惯”“对旅行的偏好”" },
            category: { type: "string", description: "分类：偏好/目标/重要的人/作息/健康/财务等" },
            sensitivity: { type: "string", enum: ["basic", "sensitive"], description: "健康/财务/关系等请标 sensitive" },
            content: { type: "string", description: "要记住的具体内容" },
            reason: { type: "string", description: "为什么值得长期记住" },
          },
          required: ["title", "content"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const title = typeof input.title === "string" ? input.title.trim() : "";
            const content = typeof input.content === "string" ? input.content.trim() : "";
            if (!title || !content) return fail(new Error("title 和 content 不能为空"));
            const proposal = await api.profileProposeFromBot(botId, {
              title,
              content,
              ...(typeof input.category === "string" ? { category: input.category } : {}),
              sensitivity: input.sensitivity === "sensitive" ? "sensitive" : "basic",
              ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
            });
            void ctx;
            return ok(JSON.stringify({ ok: true, proposal, note: "已提交个人档案建议，等用户确认后才会写入。" }));
          } catch (error) {
            return fail(error);
          }
        },
      },
    ];
    if (this.isPrimaryBot(botId)) {
      tools.push({
        name: "profile_update",
        description: "主助理直接更新共享个人档案分区（用户明确表达的长期偏好、重要的人、目标等）；同名分区会被覆盖，可重复调用更新。用户没有明确要求时优先用 profile_propose。",
        risk: "write",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            category: { type: "string" },
            sensitivity: { type: "string", enum: ["basic", "sensitive"] },
            content: { type: "string" },
          },
          required: ["title", "content"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const title = typeof input.title === "string" ? input.title.trim() : "";
            const content = typeof input.content === "string" ? input.content.trim() : "";
            if (!title || !content) return fail(new Error("title 和 content 不能为空"));
            const key = await api.profileOwnerKeyForBot(botId);
            // 直接用 ownerKey 写入，避免从 botId 反推 owner 丢失。
            await api.profileStore.load();
            const section = await api.profileStore.upsertSection(key, {
              title,
              content,
              ...(typeof input.category === "string" ? { category: input.category } : {}),
              sensitivity: input.sensitivity === "sensitive" ? "sensitive" : "basic",
            }, botId);
            api.broadcastHost({ type: "profile.changed", botId });
            return ok(JSON.stringify({ ok: true, section }));
          } catch (error) {
            return fail(error);
          }
        },
      });
    }
    return tools;
  },
};

export type ProfileApi = {
  [K in keyof typeof profileApi]: (...args: Parameters<(typeof profileApi)[K]>) => ReturnType<(typeof profileApi)[K]>;
};
