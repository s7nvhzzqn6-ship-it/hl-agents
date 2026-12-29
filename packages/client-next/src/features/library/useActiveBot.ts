import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import type { BotSummary } from "@hl/contracts";
import { api } from "../../core/index.ts";

export interface ActiveBotState {
  bots: BotSummary[];
  activeBot: BotSummary | null;
  activeBotId: string | null;
  botsQuery: ReturnType<typeof useQuery<BotSummary[], Error>>;
  setActiveBot: (id: string) => void;
}

/**
 * 当前页面的活动 Bot：
 * 1. 优先使用 URL `?bot=` 指定的 Bot（且必须存在于 Bot 列表）；
 * 2. 否则取第一个 status === "active" 的 Bot；
 * 3. 再否则退回列表第一个 Bot。
 */
export function useActiveBot(): ActiveBotState {
  const location = useLocation();
  const navigate = useNavigate();
  const botsQuery = useQuery<BotSummary[], Error>({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
  });
  const bots = useMemo(() => botsQuery.data ?? [], [botsQuery.data]);
  const fromUrl = new URLSearchParams(location.search).get("bot");

  const activeBot = useMemo(() => {
    if (fromUrl) {
      const matched = bots.find((bot) => bot.id === fromUrl);
      if (matched) return matched;
    }
    return bots.find((bot) => bot.status === "active") ?? bots[0] ?? null;
  }, [bots, fromUrl]);

  const setActiveBot = useCallback(
    (id: string) => {
      const params = new URLSearchParams(location.search);
      params.set("bot", id);
      void navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: true });
    },
    [location.pathname, location.search, navigate],
  );

  return {
    bots,
    activeBot,
    activeBotId: activeBot?.id ?? null,
    botsQuery,
    setActiveBot,
  };
}
