import { useQuery } from "@tanstack/react-query";
import type { BotSummary } from "@hl/contracts";
import { useSearchParams } from "react-router-dom";
import { api } from "../../core/index.ts";

export interface ActiveBotState {
  bots: BotSummary[];
  activeBot: BotSummary | null;
  activeBotId: string | null;
  isLoading: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

/**
 * Resolves the current bot from `?bot=` (when it exists) or falls back to the
 * first active bot returned by `/api/bots`. Shared by all routines pages.
 */
export function useActiveBot(): ActiveBotState {
  const [searchParams] = useSearchParams();
  const requestedBotId = searchParams.get("bot");
  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    retry: false,
    staleTime: 10_000,
  });
  const bots = botsQuery.data ?? [];
  const activeBot =
    (requestedBotId ? bots.find((bot) => bot.id === requestedBotId) : undefined) ??
    bots.find((bot) => bot.status === "active") ??
    bots[0] ??
    null;

  return {
    bots,
    activeBot,
    activeBotId: activeBot?.id ?? null,
    isLoading: botsQuery.isLoading,
    error: botsQuery.error,
    refetch: async () => {
      await botsQuery.refetch();
    },
  };
}
