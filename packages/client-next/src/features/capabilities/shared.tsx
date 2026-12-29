import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import type { BotSummary } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Avatar, Badge, Select } from "../../ui/kit/index.ts";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

export function formatTime(value?: string | number): string {
  if (value === undefined || value === null || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function copyText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}

/** 当前 Bot：优先 URL `?bot=`，否则第一个 active Bot，再退化为第一个 Bot。 */
export function useActiveBot() {
  const [searchParams, setSearchParams] = useSearchParams();
  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
  });
  const bots = botsQuery.data ?? [];
  const requested = searchParams.get("bot");
  const bot = useMemo(
    () =>
      bots.find((item) => item.id === requested) ??
      bots.find((item) => item.status === "active") ??
      bots[0],
    [bots, requested],
  );
  const botId = bot?.id;
  const setBotId = (id: string): void => {
    const next = new URLSearchParams(searchParams);
    next.set("bot", id);
    setSearchParams(next, { replace: true });
  };
  const querySuffix = searchParams.toString() ? `?${searchParams.toString()}` : "";
  return {
    bots,
    bot,
    botId,
    setBotId,
    querySuffix,
    isLoading: botsQuery.isLoading,
    error: botsQuery.error,
  };
}

function statusLabel(status: BotSummary["status"]): string {
  if (status === "active") return "活跃";
  if (status === "paused") return "暂停";
  return "已归档";
}

export function ActiveBotBanner({
  bot,
  bots,
  onSelect,
  hint,
}: {
  bot?: BotSummary;
  bots?: BotSummary[];
  onSelect?: (id: string) => void;
  hint?: string;
}) {
  if (!bot) return null;
  const badgeLabel = bot.primary || bot.id === "main" ? "主 Bot" : bot.group?.trim() || "未分组";
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3.5 py-3">
      <Avatar name={bot.name} seed={bot.id} size={32} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">{bot.name}</span>
          <Badge tone="neutral">{badgeLabel}</Badge>
          <Badge tone={bot.status === "active" ? "success" : "neutral"}>{statusLabel(bot.status)}</Badge>
        </div>
        {hint ? <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{hint}</div> : null}
      </div>
      {onSelect && bots && bots.length > 1 ? (
        <Select
          value={bot.id}
          aria-label="切换当前 Bot"
          onChange={(event) => onSelect(event.target.value)}
          className="h-8 w-full max-w-full text-[12px] sm:w-auto sm:max-w-[180px]"
        >
          {bots.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      ) : null}
    </div>
  );
}
