import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import type { BotSummary } from "@hl/contracts";
import { api } from "@hl/client/core";

const CURRENT_BOT_STORAGE_KEY = "hl.currentBotId";

let cachedCurrentBotId: string | null | undefined;
const listeners = new Set<() => void>();

function readCurrentBotId(): string | null {
  if (cachedCurrentBotId !== undefined) return cachedCurrentBotId;
  try {
    cachedCurrentBotId =
      typeof window !== "undefined" ? window.localStorage.getItem(CURRENT_BOT_STORAGE_KEY) : null;
  } catch {
    cachedCurrentBotId = null;
  }
  return cachedCurrentBotId;
}

/** 记住当前 Bot；聊天页、能力、资源库与例行任务共用同一个当前 Bot。 */
export function rememberCurrentBotId(botId: string | null): void {
  if (readCurrentBotId() === botId) return;
  cachedCurrentBotId = botId;
  try {
    if (typeof window !== "undefined") {
      if (botId) window.localStorage.setItem(CURRENT_BOT_STORAGE_KEY, botId);
      else window.localStorage.removeItem(CURRENT_BOT_STORAGE_KEY);
    }
  } catch {
    // 隐私模式/存储不可用时仍保留内存态
  }
  for (const listener of listeners) listener();
}

function subscribeCurrentBot(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCurrentBotId(): string | null {
  return useSyncExternalStore(subscribeCurrentBot, readCurrentBotId, () => null);
}

export interface ActiveBotState {
  bots: BotSummary[];
  activeBot: BotSummary | null;
  activeBotId: string | null;
  bot: BotSummary | null;
  botId: string | null;
  botsQuery: ReturnType<typeof useQuery<BotSummary[], Error>>;
  setActiveBot: (id: string) => void;
  setBotId: (id: string) => void;
  querySuffix: string;
  isLoading: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

/**
 * 全局当前 Bot：
 * 1. URL `?bot=<id>` 指定的 Bot（兼容深链与测试）；
 * 2. 否则使用最近打开/选择的 Bot（localStorage，聊天页与各资源页共享）；
 * 3. 再否则取第一个 active Bot，最后退回列表第一个。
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
  const rememberedBotId = useCurrentBotId();

  const activeBot = useMemo(() => {
    if (fromUrl && fromUrl !== "all") {
      const matched = bots.find((bot) => bot.id === fromUrl);
      if (matched) return matched;
    }
    if (rememberedBotId) {
      const matched = bots.find((bot) => bot.id === rememberedBotId);
      if (matched) return matched;
    }
    return bots.find((bot) => bot.status === "active") ?? bots[0] ?? null;
  }, [bots, fromUrl, rememberedBotId]);
  const activeBotId = activeBot?.id ?? null;

  useEffect(() => {
    if (activeBotId) rememberCurrentBotId(activeBotId);
  }, [activeBotId]);

  const setActiveBot = useCallback(
    (id: string) => {
      if (!id) return;
      rememberCurrentBotId(id);
      const params = new URLSearchParams(location.search);
      params.set("bot", id);
      void navigate(
        { pathname: location.pathname, search: `?${params.toString()}` },
        { replace: true },
      );
    },
    [location.pathname, location.search, navigate],
  );

  return {
    bots,
    activeBot,
    activeBotId,
    bot: activeBot,
    botId: activeBotId,
    botsQuery,
    setActiveBot,
    setBotId: setActiveBot,
    querySuffix: location.search,
    isLoading: botsQuery.isLoading,
    error: botsQuery.error,
    refetch: async () => {
      await botsQuery.refetch();
    },
  };
}
