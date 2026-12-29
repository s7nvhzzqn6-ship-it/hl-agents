import type { ReactNode } from "react";
import { Badge, cn, type BadgeProps } from "../../ui/kit/index.ts";
import type { BotStatus, BotSummary } from "@hl/contracts";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "未知错误";
}

export function botStatusLabel(status: BotStatus | string): string {
  if (status === "paused") return "已暂停";
  if (status === "retired") return "已归档";
  return "活跃";
}

export function botPhaseLabel(phase: string | undefined): string {
  if (phase === "thinking") return "思考中";
  if (phase === "working") return "正在处理";
  if (phase === "waiting") return "等待确认";
  return "待命";
}

export function botStatusText(bot: BotSummary): string {
  if (bot.status === "retired") return "已归档";
  if (bot.status === "paused") return "已暂停";
  return botPhaseLabel(bot.phase);
}

export function botStatusTone(bot: BotSummary): NonNullable<BadgeProps["tone"]> {
  if (bot.status === "retired") return "neutral";
  if (bot.status === "paused") return "warning";
  if (bot.phase === "thinking" || bot.phase === "working") return "info";
  if (bot.phase === "waiting") return "warning";
  return "neutral";
}

export function BotStatusBadge({ bot, className }: { bot: BotSummary; className?: string }) {
  return (
    <Badge tone={botStatusTone(bot)} className={className}>
      <span
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          bot.status === "retired"
            ? "bg-[var(--text-3)]"
            : bot.status === "paused"
              ? "bg-[var(--warning)]"
              : bot.phase === "thinking" || bot.phase === "working"
                ? "bg-[var(--accent)]"
                : bot.phase === "waiting"
                  ? "bg-[var(--warning)]"
                  : "bg-[var(--success)]",
        )}
      />
      {botStatusText(bot)}
    </Badge>
  );
}

export function workspaceEnvLabel(env: string | undefined, platform?: string): string {
  if (env === "remote") return "远端目录 · SSH";
  if (env === "wsl") return "WSL · Linux";
  if (platform === "darwin") return "macOS · 本机";
  if (platform === "linux") return "Linux · 本机";
  if (platform === "win32") return "Windows · 本机";
  return "本机";
}

export function formatRelativeTime(value: string | number | undefined): string {
  if (value === undefined || value === "") return "—";
  const ts = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return "—";
  const diff = Date.now() - ts;
  if (diff < 0) return "刚刚";
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  try {
    return new Date(ts).toLocaleDateString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return "—";
  }
}

export function DetailItem({
  label,
  children,
  mono = false,
  className,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-[11.5px] font-medium text-[var(--text-3)]">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 break-words text-[12.5px] leading-5 text-[var(--text-1)]",
          mono && "font-mono text-[12px]",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
