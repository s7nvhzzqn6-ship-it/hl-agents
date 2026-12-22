import type { UsageView } from "@hl/contracts";
import { DEFAULT_BOT_ID, type BotRegistry } from "@hl/domain-bots";
import type { ModelEntry } from "@hl/domain-bots";
import type { UsagePricing, UsageStore } from "./usage.ts";

interface Ctx {
  usage: UsageStore;
  models: ModelEntry[];
  registry: BotRegistry;
}

/** 全局用量：按日期、模型与 Bot 聚合；费用只统计填写了单价的模型。 */
export const usageApi = {
  async usageView(this: Ctx, days = 30, botId?: string, botIds?: string[]): Promise<UsageView> {
    const prices: Record<string, UsagePricing> = {};
    for (const model of this.models) {
      if (model.pricing) prices[model.name] = model.pricing;
    }
    const view = await this.usage.summary({
      days,
      ...(botId ? { botId } : {}),
      ...(botIds ? { botIds } : {}),
      prices,
    });
    const names = new Map<string, string>();
    for (const definition of await this.registry.list().catch(() => [])) {
      names.set(definition.id, definition.name);
    }
    const label = (id: string): string =>
      names.get(id) ?? (id === DEFAULT_BOT_ID ? "主 Bot" : id);
    return {
      ...view,
      byBot: view.byBot.map((entry) => ({ ...entry, label: label(entry.key) })),
    };
  },
};

export type UsageApi = {
  usageView(days?: number, botId?: string, botIds?: string[]): Promise<UsageView>;
};
