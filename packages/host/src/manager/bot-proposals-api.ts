/** Bot 创建提案门面：主助理提议 → 用户确认 → 创建助理。 */
import { HttpError } from "@hl/contracts";
import type { BotSummary, HostEvent } from "@hl/contracts";
import type { BotRegistry, ConversationState } from "@hl/domain-bots";
import type { BotProposalRecord, BotProposalStore, BotProposalView } from "../bot-proposals.ts";

interface BotProposalCtx {
  botProposals: BotProposalStore;
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  broadcastHost(event: HostEvent): void;
  createBot(input: {
    name?: unknown;
    purpose?: unknown;
    capability?: unknown;
    ownerUserId?: unknown;
  }): Promise<BotSummary>;
}

export const botProposalsApi = {
  async botProposalViews(
    this: BotProposalCtx,
    filter: { status?: BotProposalRecord["status"]; allowedBotIds?: string[] } = {},
  ): Promise<BotProposalView[]> {
    const allowed = filter.allowedBotIds ? new Set(filter.allowedBotIds) : null;
    const defs = await this.registry.list().catch(() => []);
    const names = new Map<string, string>();
    for (const def of defs) names.set(def.id, def.name);
    for (const [botId, state] of this.states) names.set(botId, state.profile.name);
    return this.botProposals
      .list({ ...(filter.status ? { status: filter.status } : {}), limit: 50 })
      .filter((proposal) => !allowed || allowed.has(proposal.proposerBotId))
      .map((proposal) => ({
        ...proposal,
        ...(names.get(proposal.proposerBotId) ? { proposerName: names.get(proposal.proposerBotId) } : {}),
      }));
  },

  async proposeBot(
    this: BotProposalCtx,
    proposerBotId: string,
    input: {
      name?: unknown;
      purpose?: unknown;
      reason?: unknown;
      examples?: unknown;
      notFor?: unknown;
      autonomy?: unknown;
      proactive?: { lookAround?: unknown; followUps?: unknown };
    },
  ): Promise<BotProposalView> {
    const proposer = await this.registry.get(proposerBotId).catch(() => null);
    if (!proposer) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    const record = await this.botProposals.create({
      proposerBotId,
      ...(proposer.ownerUserId ? { ownerUserId: proposer.ownerUserId } : {}),
      name: String(input.name ?? ""),
      purpose: String(input.purpose ?? ""),
      ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
      examples: input.examples,
      notFor: input.notFor,
      autonomy: input.autonomy,
      ...(input.proactive ? { proactive: input.proactive } : {}),
    });
    this.broadcastHost({ type: "bot.proposal.changed", id: record.id, action: "created" });
    return { ...record };
  },

  async acceptBotProposal(
    this: BotProposalCtx,
    id: string,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<{ proposal: BotProposalView; bot: BotSummary }> {
    const proposal = this.botProposals.get(id);
    if (!proposal) throw new HttpError(404, "PROPOSAL_NOT_FOUND", "创建建议不存在");
    if (options.allowedBotIds && !options.allowedBotIds.includes(proposal.proposerBotId)) {
      throw new HttpError(404, "PROPOSAL_NOT_FOUND", "创建建议不存在");
    }
    if (proposal.status === "accepted" && proposal.createdBotId) {
      const existing = this.states.get(proposal.createdBotId);
      const def = await this.registry.get(proposal.createdBotId).catch(() => null);
      if (def) {
        const bot: BotSummary = {
          id: def.id,
          name: existing?.profile.name ?? def.name,
          status: def.status,
          runtime: "sleeping",
          phase: "idle",
          unread: 0,
          lastActiveAt: new Date().toISOString(),
        };
        return { proposal, bot };
      }
    }
    if (proposal.status !== "pending") throw new HttpError(409, "PROPOSAL_RESOLVED", "该创建建议已处理");
    const bot = await this.createBot({
      name: proposal.name,
      purpose: proposal.purpose,
      capability: {
        examples: proposal.examples,
        notFor: proposal.notFor,
        autonomy: proposal.autonomy,
        proactive: proposal.proactive,
      },
      ...(proposal.ownerUserId ? { ownerUserId: proposal.ownerUserId } : {}),
    });
    const decided = await this.botProposals.decide(id, "accepted", bot.id);
    this.broadcastHost({ type: "bot.proposal.changed", id, action: "accepted" });
    return { proposal: decided, bot };
  },

  async declineBotProposal(
    this: BotProposalCtx,
    id: string,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<BotProposalView> {
    const proposal = this.botProposals.get(id);
    if (!proposal) throw new HttpError(404, "PROPOSAL_NOT_FOUND", "创建建议不存在");
    if (options.allowedBotIds && !options.allowedBotIds.includes(proposal.proposerBotId)) {
      throw new HttpError(404, "PROPOSAL_NOT_FOUND", "创建建议不存在");
    }
    const decided = await this.botProposals.decide(id, "declined");
    this.broadcastHost({ type: "bot.proposal.changed", id, action: "declined" });
    return decided;
  },
};

export type BotProposalsApi = {
  [K in keyof typeof botProposalsApi]: (...args: Parameters<(typeof botProposalsApi)[K]>) => ReturnType<(typeof botProposalsApi)[K]>;
};
