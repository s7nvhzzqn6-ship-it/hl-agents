import type {
  MemoryCategoryView,
  MemoryTimelineItem,
  MemoryTimelineView,
} from "@hl/contracts";
import { categoryForFactKey, UNCATEGORIZED_ID } from "./categories.ts";
import { isDailyEpisode, journalDateOf, localDateString, splitJournalBody, type EpisodeRecord } from "./episodes.ts";
import type { FactRecord } from "./facts.ts";

export interface TimelineOptions {
  kind?: "all" | "fact" | "episode" | "journal";
  categoryId?: string;
  query?: string;
  limit?: number;
  cursor?: string;
}

function clip(text: string, max: number): string {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function dateOnly(value: string | undefined): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

function factDay(fact: FactRecord): string {
  return dateOnly(fact.validFrom) || localDateString(new Date(fact.observedAt));
}

export function factTimelineItem(fact: FactRecord): MemoryTimelineItem {
  const day = factDay(fact);
  return {
    id: fact.id,
    kind: "fact",
    day,
    occurredAt: fact.observedAt,
    title: clip(fact.body, 36),
    summary: fact.body,
    categoryId: fact.categoryId ?? categoryForFactKey(fact.key),
    locked: fact.locked ?? fact.source === "user_explicit",
    sources: (fact as FactRecord & { sources?: MemoryTimelineItem["sources"] }).sources ?? [],
    fact,
  };
}

export function episodeTimelineItem(episode: EpisodeRecord): MemoryTimelineItem {
  const journal = isDailyEpisode(episode);
  const day = journal ? journalDateOf(episode) : localDateString(new Date(episode.occurredAt));
  const parsed = journal ? splitJournalBody(episode) : null;
  const body = parsed?.text || episode.body;
  const title = (journal ? parsed?.title || episode.title : episode.title) || episode.topic || clip(body, 30);
  return {
    id: episode.id,
    kind: journal ? "journal" : "episode",
    day,
    occurredAt: episode.occurredAt,
    title: clip(title, 60) || "记忆",
    summary: episode.summary || clip(body, 160),
    categoryId: episode.categoryId || UNCATEGORIZED_ID,
    locked: episode.locked ?? journal,
    sources: (episode as EpisodeRecord & { sources?: MemoryTimelineItem["sources"] }).sources ?? [],
    episode,
  };
}

function textOf(item: MemoryTimelineItem, categoryName: string): string {
  return [
    item.title,
    item.summary,
    item.episode?.body ?? "",
    item.episode?.topic ?? "",
    item.fact?.key ?? "",
    categoryName,
  ]
    .join(" ")
    .toLowerCase();
}

/** 把生效事实、情景、每日记录合并为统一时间线；纯函数，便于单测与服务端复用 */
export function buildMemoryTimeline(
  input: {
    facts: readonly FactRecord[];
    episodes: readonly EpisodeRecord[];
    categories: readonly MemoryCategoryView[];
    now?: Date;
  },
  options: TimelineOptions = {},
): MemoryTimelineView {
  const categoryNames = new Map(input.categories.map((category) => [category.id, category.name]));
  const all = [
    ...input.facts.filter((fact) => fact.status === "active").map(factTimelineItem),
    ...input.episodes
      .filter((episode) => (episode.status ?? "active") === "active")
      .map(episodeTimelineItem),
  ].sort((a, b) => {
    if (a.day !== b.day) return b.day.localeCompare(a.day);
    const aTime = a.kind === "fact" ? a.fact?.createdAt ?? a.occurredAt : a.occurredAt;
    const bTime = b.kind === "fact" ? b.fact?.createdAt ?? b.occurredAt : b.occurredAt;
    if ((a.kind === "fact") !== (b.kind === "fact")) return a.kind === "fact" ? 1 : -1;
    return bTime.localeCompare(aTime) || b.id.localeCompare(a.id);
  });

  const query = (options.query ?? "").trim().toLowerCase();
  const filtered = all.filter((item) => {
    if (options.kind && options.kind !== "all" && item.kind !== options.kind) return false;
    if (options.categoryId && item.categoryId !== options.categoryId) return false;
    if (query && !textOf(item, categoryNames.get(item.categoryId ?? "") ?? "").includes(query)) {
      return false;
    }
    return true;
  });

  const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 30) || 30, 100));
  const start = decodeCursor(options.cursor);
  const items = filtered.slice(start, start + limit);
  const end = start + items.length;
  return {
    items,
    nextCursor: end < filtered.length ? encodeCursor(end) : null,
    total: filtered.length,
  };
}

function encodeCursor(offset: number): string {
  return Buffer.from("o:" + offset, "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const match = /^o:(\d+)$/.exec(raw);
    return match ? Math.max(0, Number(match[1])) : 0;
  } catch {
    return 0;
  }
}
