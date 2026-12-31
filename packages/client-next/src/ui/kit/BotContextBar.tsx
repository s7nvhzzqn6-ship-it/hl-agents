import type { ReactNode } from "react";
import type { BotSummary } from "@hl/contracts";
import { Avatar } from "./Avatar.tsx";

/** 入口页当前 Bot 信息条：与页头 Bot 选择器配套，避免页面里各写一套。 */
export function BotContextBar({
  bot,
  title,
  subtitle,
  badges,
  leading,
  action,
}: {
  bot?: BotSummary | null;
  title?: string;
  subtitle?: ReactNode;
  badges?: ReactNode;
  leading?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5 mobile:mb-3 mobile:gap-2 mobile:px-3 mobile:py-2">
      {bot ? (
        <Avatar name={bot.name} seed={bot.id} size={28} />
      ) : leading ? (
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-2)]">
          {leading}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 max-w-full truncate text-[12.5px] font-semibold text-[var(--text-1)] mobile:text-[13.5px]">
            {bot?.name ?? title ?? "当前 Bot"}
          </span>
          {badges}
        </div>
        {subtitle ? (
          <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)] mobile:text-[12px] mobile:leading-5">{subtitle}</div>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
