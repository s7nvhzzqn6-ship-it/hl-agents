import type { BotSummary } from "@hl/contracts";
import { Avatar } from "./Avatar.tsx";
import { cn } from "./utils.ts";

function statusLabel(status: BotSummary["status"]): string {
  if (status === "active") return "";
  if (status === "paused") return "（暂停）";
  return "（已归档）";
}

/**
 * 统一 Bot 选择器：聊天页记住的当前 Bot 为默认值；
 * 可选 `includeAll` 用于允许汇总查看全部 Bot 的页面（例行任务）。
 */
export function BotSwitcher({
  bots,
  activeBotId,
  onChange,
  includeAll = false,
  className,
}: {
  bots: BotSummary[];
  activeBotId: string | null;
  onChange: (value: string) => void;
  includeAll?: boolean;
  className?: string;
}) {
  if (bots.length === 0) return null;
  const active = bots.find((bot) => bot.id === activeBotId) ?? null;
  const value = active?.id ?? (includeAll ? "all" : (bots[0]?.id ?? ""));
  const displayName = active?.name ?? (includeAll ? "全部 Bot" : (bots[0]?.name ?? "Bot"));
  return (
    <span
      className={cn(
        "relative inline-flex h-8 min-w-0 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] pl-1.5 pr-1 text-[12px] transition hover:border-[var(--hairline-strong)] focus-within:border-[var(--focus)] pointer-coarse:h-10",
        className,
      )}
    >
      <Avatar name={displayName} seed={active?.id ?? "all"} size={18} />
      <select
        aria-label="切换当前 Bot"
        title={`当前 Bot：${displayName}`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-full min-w-0 max-w-[150px] cursor-pointer appearance-none truncate bg-transparent pr-4 text-[12px] font-medium text-[var(--text-1)] focus:outline-none pointer-coarse:text-[13px]"
      >
        {includeAll ? <option value="all">全部 Bot</option> : null}
        {bots.map((bot) => (
          <option key={bot.id} value={bot.id}>
            {bot.name}
            {statusLabel(bot.status)}
          </option>
        ))}
      </select>
      <svg
        viewBox="0 0 12 12"
        className="pointer-events-none absolute right-2 h-3 w-3 text-[var(--text-3)]"
        aria-hidden="true"
      >
        <path
          d="M2.5 4.5 6 8l3.5-3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
