import type {
  EpisodeView,
  FactView,
  MemoryCategoryView,
  MemoryTimelineItem,
  MemoryTidySummaryView,
} from "@hl/contracts";

export const UNCATEGORIZED = "uncategorized";
export const CATEGORY_COLORS = [
  "var(--accent)",
  "var(--link)",
  "var(--success)",
  "var(--warning)",
  "var(--danger)",
];

export const ACTOR_LABEL: Record<string, string> = {
  user: "我",
  tidy: "自动整理",
  undo: "撤销",
  system: "系统",
};

export const KIND_LABEL: Record<string, string> = {
  fact: "事实",
  episode: "经历",
  journal: "每日记录",
};

export type TimelineKind = "all" | "fact" | "episode" | "journal";

export function todayLocal(): string {
  return new Date().toLocaleDateString("sv-SE");
}

export function shortDateTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function dayLabel(day: string): string {
  const today = todayLocal();
  const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString("sv-SE");
  if (day === today) return "今天";
  if (day === yesterday) return "昨天";
  const date = new Date(day + "T12:00:00");
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString("zh-CN", {
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

export function groupByDay<T extends { day: string }>(items: readonly T[]): Array<[string, T[]]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const list = map.get(item.day);
    if (list) list.push(item);
    else map.set(item.day, [item]);
  }
  return [...map.entries()];
}

export function splitJournalBody(body: string, title?: string): { title: string; text: string } {
  const trimmed = body.trim();
  const match = /^\*\*([^\n]+?)\*\*\s*\n+([\s\S]+)$/.exec(trimmed);
  if (match) return { title: title || match[1]!.trim(), text: match[2]!.trim() };
  return { title: title || "", text: trimmed };
}

export function categoryOf(
  categories: readonly MemoryCategoryView[],
  id: string | undefined,
): MemoryCategoryView | undefined {
  return (
    categories.find((category) => category.id === id) ??
    categories.find((category) => category.id === UNCATEGORIZED)
  );
}

export function factToItem(
  fact: FactView,
  categories: readonly MemoryCategoryView[],
): MemoryTimelineItem {
  const day = (fact.validFrom ?? fact.observedAt ?? "").slice(0, 10) || todayLocal();
  return {
    id: fact.id,
    kind: "fact",
    day,
    occurredAt: fact.observedAt,
    title: fact.body.slice(0, 36),
    summary: fact.body,
    categoryId: fact.categoryId ?? categoryOf(categories, undefined)?.id ?? UNCATEGORIZED,
    locked: fact.locked ?? fact.source === "user_explicit",
    sources: fact.sources ?? [],
    fact,
  };
}

export function episodeToItem(episode: EpisodeView): MemoryTimelineItem {
  const journal = episode.kind === "journal" || episode.topic.startsWith("daily:");
  const day = journal
    ? episode.date || episode.topic.replace(/^daily:/, "") || (episode.occurredAt ?? "").slice(0, 10)
    : (episode.occurredAt ?? "").slice(0, 10) || todayLocal();
  const parsed = journal ? splitJournalBody(episode.body, episode.title) : null;
  const text = parsed?.text ?? episode.body;
  return {
    id: episode.id,
    kind: journal ? "journal" : "episode",
    day,
    occurredAt: episode.occurredAt,
    title: (journal ? parsed?.title : episode.title) || episode.topic || text.slice(0, 30) || "记忆",
    summary: episode.summary || text.slice(0, 160),
    categoryId: episode.categoryId ?? (journal ? "events" : UNCATEGORIZED),
    locked: episode.locked ?? journal,
    sources: episode.sources ?? [],
    episode,
  };
}

export function summaryText(summary: MemoryTidySummaryView | undefined): string {
  if (!summary) return "";
  const parts: string[] = [];
  if (summary.learned) parts.push("新增 " + summary.learned);
  if (summary.updated) parts.push("归纳 " + summary.updated);
  if (summary.merged) parts.push("合并 " + summary.merged);
  if (summary.archived) parts.push("归档 " + summary.archived);
  if (summary.classified) parts.push("改分类 " + summary.classified);
  if (summary.skipped) parts.push("跳过 " + summary.skipped);
  return parts.join("，") || "没有需要变更的内容";
}
