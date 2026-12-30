import { useLocation, useNavigate } from "react-router-dom";
import { useActiveBot as useSharedActiveBot } from "../../core/index.ts";

/**
 * 例行任务页的当前 Bot：默认跟随聊天页当前打开的 Bot；
 * 额外支持显式 `?bot=all` 汇总查看全部 Bot。
 */
export function useActiveBot() {
  const shared = useSharedActiveBot();
  const location = useLocation();
  const navigate = useNavigate();
  const fromUrl = new URLSearchParams(location.search).get("bot");
  const isAllBots = fromUrl === "all";
  const scopeBotId = isAllBots ? null : shared.activeBotId;

  const setScopeBotId = (botId: string | null): void => {
    if (botId) {
      shared.setActiveBot(botId);
      return;
    }
    const next = new URLSearchParams(location.search);
    next.set("bot", "all");
    void navigate(
      { pathname: location.pathname, search: `?${next.toString()}` },
      { replace: true },
    );
  };

  return {
    ...shared,
    scopeBotId,
    setScopeBotId,
    isAllBots,
    scopeQuerySuffix: isAllBots ? "?bot=all" : "",
  };
}
