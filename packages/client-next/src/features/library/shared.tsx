import type { ChangeEvent } from "react";
import type { BotSummary } from "@hl/contracts";
import { Badge, Select } from "../../ui/kit/index.ts";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function formatDateTime(value?: string | number): string {
  if (value === undefined || value === null || value === "") return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatRelative(value?: string | number): string {
  if (value === undefined || value === null || value === "") return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const elapsed = Date.now() - date.getTime();
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  if (elapsed < 7 * 86_400_000) return `${Math.floor(elapsed / 86_400_000)} 天前`;
  return date.toLocaleDateString("zh-CN");
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

export function splitTags(value: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of value.split(/[,，\n]/)) {
    const tag = part.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

export function slugify(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return ascii || `doc-${Date.now().toString(36)}`;
}

export function BotSwitcher({
  bots,
  activeBotId,
  onChange,
}: {
  bots: BotSummary[];
  activeBotId: string | null;
  onChange: (id: string) => void;
}) {
  const active = bots.find((bot) => bot.id === activeBotId) ?? null;
  if (!active) return null;
  if (bots.length <= 1) {
    return (
      <Badge
        tone="outline"
        className="h-8 max-w-[108px] truncate rounded-lg px-2.5 text-[12px] sm:max-w-[200px]"
        title={`${active.name} · ${active.id}`}
      >
        {active.name}
      </Badge>
    );
  }
  return (
    <Select
      value={active.id}
      onChange={(event: ChangeEvent<HTMLSelectElement>) => onChange(event.target.value)}
      aria-label="切换 Bot"
      title={`当前 Bot：${active.name}`}
      className="h-8 w-auto max-w-[108px] text-[12px] sm:max-w-[200px]"
    >
      {bots.map((bot) => (
        <option key={bot.id} value={bot.id}>
          {bot.name}
          {bot.status === "active" ? "" : `（${bot.status}）`}
        </option>
      ))}
    </Select>
  );
}

export const FIELD_CLASS =
  "w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] placeholder:text-[var(--text-3)] transition focus:border-[var(--focus)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--focus)_18%,transparent)] disabled:cursor-not-allowed disabled:opacity-55";

export const CARD_CLASS =
  "rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] shadow-[var(--shadow-1)]";
