import type { ReactNode } from "react";
import type { BotSummary } from "@hl/contracts";
import { BotAvatar } from "../../bot-avatar.tsx";
import { Card } from "../ui/controls.tsx";
import { displayPhaseOf, statusLabel } from "../helpers.ts";

/** 当前 Bot 上下文条：让能力/资源/例行等全局页面明确作用对象。 */
export function CurrentBotBanner({
  bot,
  hint,
  onOpen,
}: {
  bot: BotSummary;
  hint: string;
  onOpen?: () => void;
}) {
  const phase = displayPhaseOf(bot);
  return (
    <div className="mb-5 flex items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
      <BotAvatar name={bot.name} seed={bot.id} avatar={bot.avatar} phase={phase} size={32} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">{bot.name}</span>
          <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-2)]">
            {bot.primary || bot.id === "main" ? "主 Bot" : bot.group?.trim() || "未分组"}
          </span>
          <span className="shrink-0 text-[11px] text-[var(--text-3)]">{statusLabel(phase)}</span>
        </div>
        <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-3)]">{hint}</div>
      </div>
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="shrink-0 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5 text-[12px] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
        >
          Agent 概览
        </button>
      ) : null}
    </div>
  );
}

/** 分区总览里的跳转卡片。 */
export function HubCard({
  icon,
  title,
  description,
  meta,
  onClick,
  accent,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  meta?: ReactNode;
  onClick: () => void;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "group flex w-full items-start gap-3 rounded-[var(--radius-lg)] border p-4 text-left transition-colors " +
        (accent
          ? "border-[color-mix(in_srgb,var(--accent)_30%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))] hover:bg-[color-mix(in_srgb,var(--accent)_11%,var(--surface-1))]"
          : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
      }
    >
      <span
        className={
          "flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] transition-colors " +
          (accent
            ? "bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]"
            : "bg-[var(--surface-2)] text-[var(--text-2)] group-hover:text-[var(--text-1)]")
        }
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">{title}</span>
          {meta ? <span className="shrink-0 text-[11px] text-[var(--text-3)]">{meta}</span> : null}
        </span>
        <span className="mt-1 block text-[12px] leading-5 text-[var(--text-3)]">{description}</span>
      </span>
    </button>
  );
}

export function StatTile({
  label,
  value,
  hint,
  mono = false,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  mono?: boolean;
}) {
  return (
    <Card className="px-3.5 py-3">
      <div className="text-[11px] font-medium text-[var(--text-3)]">{label}</div>
      <div
        className={
          "mt-1 truncate text-[14px] font-semibold text-[var(--text-1)] " + (mono ? "font-mono text-[13px]" : "")
        }
        title={typeof value === "string" ? value : undefined}
      >
        {value}
      </div>
      {hint ? <div className="mt-0.5 truncate text-[11px] text-[var(--text-3)]">{hint}</div> : null}
    </Card>
  );
}
