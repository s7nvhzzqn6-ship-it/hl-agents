import { randomUUID } from "node:crypto";
import type {
  HostEvent,
  ProactiveConfigView,
  ProactiveSuggestionView,
  ProactiveView,
} from "@hl/contracts";
import type { InboxStore } from "@hl/domain-bots";
import type { ProactiveConfig, ProactiveStore } from "./proactive.ts";
import type { ConversationState } from "@hl/domain-bots";
import { HttpError } from "@hl/contracts";

interface Ctx {
  states: Map<string, ConversationState>;
  proactive: ProactiveStore;
  inbox: InboxStore;
  broadcastHost(event: HostEvent): void;
  recomputeUnread(): Promise<void>;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: { forceNew?: boolean },
  ): Promise<{ turnId?: string }>;
  logger?: (event: Record<string, unknown>) => void;
}

function viewOf(suggestion: {
  id: string;
  botId: string;
  title: string;
  detail: string;
  reason: string;
  confidence: "high" | "medium" | "low";
  source: "session" | "learning" | "knowledge" | "skill" | "bot" | "self";
  status: "pending" | "accepted" | "dismissed";
  prompt?: string;
  createdAt: number;
  updatedAt: number;
}): ProactiveSuggestionView {
  return {
    id: suggestion.id,
    botId: suggestion.botId,
    title: suggestion.title,
    detail: suggestion.detail,
    reason: suggestion.reason,
    confidence: suggestion.confidence,
    source: suggestion.source,
    status: suggestion.status,
    ...(suggestion.prompt ? { prompt: suggestion.prompt } : {}),
    createdAt: suggestion.createdAt,
    updatedAt: suggestion.updatedAt,
  };
}

/** 主动建议的读/写/采纳入口；所有视图按 Bot 隔离。 */
export const proactiveApi = {
  async proactiveView(this: Ctx, botId: string): Promise<ProactiveView> {
    const [config, budget, suggestions] = await Promise.all([
      this.proactive.readConfig(botId),
      this.proactive.readBudget(botId),
      this.states.has(botId) ? this.proactive.list(botId, 60) : Promise.resolve([]),
    ]);
    const visible: ProactiveConfigView = config;
    return {
      config: visible,
      budget: {
        date: budget.date,
        calls: budget.calls,
        tokens: budget.tokens,
        callLimit: config.maxPerDay,
      },
      suggestions: suggestions.map(viewOf),
    };
  },

  async updateProactiveConfig(
    this: Ctx,
    botId: string,
    patch: Partial<ProactiveConfig>,
  ): Promise<ProactiveConfigView> {
    const config = await this.proactive.writeConfig(botId, patch);
    this.broadcastHost({ type: "proactive.changed", id: botId, action: "config" });
    return config;
  },

  async acceptProactiveSuggestion(
    this: Ctx,
    botId: string,
    id: string,
  ): Promise<ProactiveSuggestionView> {
    const suggestions = await this.proactive.list(botId, 200);
    const suggestion = suggestions.find((entry) => entry.id === id);
    if (!suggestion) throw new HttpError(404, "PROACTIVE_NOT_FOUND", "suggestion not found");
    if (suggestion.status !== "pending") {
      throw new HttpError(409, "PROACTIVE_RESOLVED", "suggestion already resolved");
    }
    const prompt = suggestion.prompt?.trim();
    if (prompt) {
      await this.startTurn(botId, prompt, "proactive-" + randomUUID(), { forceNew: true });
    }
    const updated = await this.proactive.setStatus(botId, id, "accepted");
    await this.inbox.markRead("proactive-" + id).catch(() => undefined);
    await this.recomputeUnread().catch(() => undefined);
    this.broadcastHost({ type: "proactive.changed", id: botId, action: "accepted" });
    this.broadcastHost({ type: "inbox.changed", id: botId, action: "read" });
    this.logger?.({ event: "web.proactive.accepted", botId, id });
    return viewOf(updated ?? suggestion);
  },

  async dismissProactiveSuggestion(
    this: Ctx,
    botId: string,
    id: string,
  ): Promise<ProactiveSuggestionView> {
    const updated = await this.proactive.setStatus(botId, id, "dismissed");
    if (!updated) {
      throw new HttpError(404, "PROACTIVE_NOT_FOUND", "suggestion not found or already resolved");
    }
    await this.inbox.markRead("proactive-" + id).catch(() => undefined);
    await this.recomputeUnread().catch(() => undefined);
    this.broadcastHost({ type: "proactive.changed", id: botId, action: "dismissed" });
    this.broadcastHost({ type: "inbox.changed", id: botId, action: "read" });
    this.logger?.({ event: "web.proactive.dismissed", botId, id });
    return viewOf(updated);
  },
};

export type ProactiveApi = {
  [K in keyof typeof proactiveApi]: (
    ...args: Parameters<(typeof proactiveApi)[K]>
  ) => ReturnType<(typeof proactiveApi)[K]>;
};
