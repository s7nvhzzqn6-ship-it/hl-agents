import type { MemoryScope } from "@hl/protocol";
import type { ConversationLogEntry, ConversationStore } from "./store.ts";
import type { EpisodeRecord, EpisodeStore } from "./episodes.ts";
import { filterEpisodesByScope } from "./memory-scope.ts";

export type HistoryHitKind = "episode" | "conversation";

export interface HistoryHit {
  kind: HistoryHitKind;
  at: string;
  text: string;
  evidenceId?: string;
  score: number;
}

export interface HistoryQuery {
  query: string;
  from?: string;
  to?: string;
  limit?: number;
}

/** 专助手任务检索的访问边界：只回本任务 Turn，情景按 memoryScope 过滤 */
export interface HistoryFilter {
  taskId?: string;
  memoryScope?: MemoryScope;
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const MAX_TERMS = 32;

/**
 * 先用时间 + 关键词检索：情景事件提供时间线，完整历史提供原话细节。
 * 当前回合尚未写入 turn.end，因此不会被自己的问题命中。
 */
export async function searchHistory(
  store: ConversationStore,
  episodes: EpisodeStore,
  botId: string,
  query: HistoryQuery,
  filter?: HistoryFilter,
): Promise<HistoryHit[]> {
  const [episodeRecords, log] = await Promise.all([
    episodes.list(botId),
    store.readLog(botId),
  ]);
  return rankHistory(episodeRecords, log, query, filter);
}

export function rankHistory(
  episodes: readonly EpisodeRecord[],
  log: readonly ConversationLogEntry[],
  query: HistoryQuery,
  filter?: HistoryFilter,
): HistoryHit[] {
  const terms = queryTerms(query.query);
  if (terms.terms.length === 0) return [];
  const from = parseTime(query.from);
  const to = parseTime(query.to);
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

  const hits: HistoryHit[] = [];
  const scopedEpisodes = filter?.memoryScope
    ? filterEpisodesByScope(episodes, filter.memoryScope)
    : episodes;
  for (const episode of scopedEpisodes) {
    if (!inRange(episode.occurredAt, from, to)) continue;
    const text = [episode.topic, episode.body].filter(Boolean).join(" ");
    const match = scoreText(text, terms.terms, terms.whole);
    if (!match) continue;
    hits.push({
      kind: "episode",
      at: episode.occurredAt,
      text: snippet(text, terms.terms),
      evidenceId: episode.evidenceIds[0],
      score: match.score,
    });
  }

  for (const entry of log) {
    if (entry.type !== "turn.end") continue;
    const turn = entry.turn;
    if (filter?.taskId && turn.taskId !== filter.taskId) continue;
    const at = new Date(turn.user.createdAt ?? entry.at).toISOString();
    if (!inRange(at, from, to)) continue;
    const text = [turn.user.content, turn.assistant?.content]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join("\n");
    const match = scoreText(text, terms.terms, terms.whole);
    if (!match) continue;
    hits.push({
      kind: "conversation",
      at,
      text: snippet(text, terms.terms),
      evidenceId: turn.user.id,
      score: match.score + 1,
    });
  }

  const deduped = new Map<string, HistoryHit>();
  for (const hit of hits.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at))) {
    const key = hit.evidenceId ? "id:" + hit.evidenceId : hit.kind + ":" + hit.at;
    const existing = deduped.get(key);
    if (!existing || hit.score > existing.score) deduped.set(key, hit);
  }
  return [...deduped.values()].slice(0, limit);
}

/** 问题里的整词与中文二元词；整词命中优先，避免「多少」这类词造成误召回 */
function queryTerms(query: string): { terms: string[]; whole: Set<string> } {
  const terms = new Set<string>();
  const whole = new Set<string>();
  for (const token of query.toLowerCase().split(/[\s,，。？?！!、;；:：]+/)) {
    if (token.length < 2) continue;
    terms.add(token);
    whole.add(token);
    const cjk = [...token].filter((char) => /[\u4e00-\u9fff]/.test(char)).join("");
    if (cjk.length >= 2) {
      for (let index = 0; index < cjk.length - 1; index += 1) {
        terms.add(cjk.slice(index, index + 2));
      }
    }
    if (terms.size >= MAX_TERMS) break;
  }
  return { terms: [...terms].slice(0, MAX_TERMS), whole };
}

function scoreText(
  text: string,
  terms: readonly string[],
  whole: ReadonlySet<string>,
): { score: number; strong: boolean } | null {
  const lower = text.toLowerCase();
  let score = 0;
  let matchedTerms = 0;
  let strong = false;
  for (const term of terms) {
    if (!lower.includes(term)) continue;
    matchedTerms += 1;
    score += /[\u4e00-\u9fff]/.test(term) ? (term.length >= 3 ? 2 : 1) : 2;
    if (whole.has(term) || (term.length >= 2 && !isBigramOnly(term))) strong = true;
  }
  // 只命中一个泛化二元词时不召回，降低把无关历史当答案的概率
  if (matchedTerms === 0 || (!strong && matchedTerms < 2)) return null;
  return { score, strong };
}

function isBigramOnly(term: string): boolean {
  return /^[\u4e00-\u9fff]{2}$/.test(term);
}

function snippet(text: string, terms: readonly string[]): string {
  const compact = text.replace(/\s+/g, " ").trim();
  const lower = compact.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  if (index < 0) return compact.slice(0, 300);
  const start = Math.max(0, index - 120);
  const end = Math.min(compact.length, index + 240);
  return (
    (start > 0 ? "…" : "") +
    compact.slice(start, end).trim() +
    (end < compact.length ? "…" : "")
  );
}

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function inRange(at: string, from: number | null, to: number | null): boolean {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  if (from !== null && time < from) return false;
  if (to !== null && time > to) return false;
  return true;
}
