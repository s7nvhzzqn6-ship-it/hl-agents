import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  EpisodeView,
  FactView,
  MemoryCategoryView,
  MemoryHistoryRowView,
  MemoryTimelineItem,
  MemoryTimelineView,
  MemoryTidySummaryView,
  MemoryTidyView,
} from "@hl/contracts";
import { api, openHostStream } from "../core/index.ts";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";
import { PageHeader } from "./app/primitives.tsx";
import { DialogShell } from "./dialog-shell.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CopyIcon,
  LockIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
  SparkleIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

type MemoryTab = "timeline" | "library" | "md" | "history";
type TimelineFilters = { kind: "all" | "fact" | "episode" | "journal"; categoryId: string; q: string };

const TABS: Array<{ key: MemoryTab; label: string }> = [
  { key: "timeline", label: "时间线" },
  { key: "library", label: "记忆库" },
  { key: "md", label: "MEMORY.md" },
  { key: "history", label: "变更记录" },
];
const CATEGORY_COLORS = ["#6366f1", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#64748b"];
const UNCATEGORIZED = "uncategorized";
const DEFAULT_FILTERS: TimelineFilters = { kind: "all", categoryId: "", q: "" };

type MemoryCacheView = {
  facts: FactView[];
  episodes: EpisodeView[];
  categories: MemoryCategoryView[];
  content: string;
  tidy: MemoryTidyView | null;
  history: MemoryHistoryRowView[];
  historyCursor: string | null;
  timeline: MemoryTimelineView;
};

function todayLocal(): string {
  return new Date().toLocaleDateString("sv-SE");
}

function shortDateTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function dayLabel(day: string): string {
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

function splitJournalBody(body: string, title?: string): { title: string; text: string } {
  const trimmed = body.trim();
  const match = /^\*\*([^\n]+?)\*\*\s*\n+([\s\S]+)$/.exec(trimmed);
  if (match) return { title: title || match[1]!.trim(), text: match[2]!.trim() };
  return { title: title || "", text: trimmed };
}

function categoryOf(categories: readonly MemoryCategoryView[], id: string | undefined): MemoryCategoryView | undefined {
  return categories.find((category) => category.id === id) ?? categories.find((category) => category.id === UNCATEGORIZED);
}

function categoryDot(color: string | undefined): ReactNode {
  return <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color ?? "#94a3b8" }} />;
}

function factToItem(fact: FactView, categories: readonly MemoryCategoryView[]): MemoryTimelineItem {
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

function episodeToItem(episode: EpisodeView): MemoryTimelineItem {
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

function groupByDay<T extends { day: string }>(items: readonly T[]): Array<[string, T[]]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const list = map.get(item.day);
    if (list) list.push(item);
    else map.set(item.day, [item]);
  }
  return [...map.entries()];
}

function groupRowsByDay(rows: readonly MemoryHistoryRowView[]): Array<[string, MemoryHistoryRowView[]]> {
  const map = new Map<string, MemoryHistoryRowView[]>();
  for (const row of rows) {
    const date = new Date(row.at);
    const day = Number.isNaN(date.getTime()) ? row.at.slice(0, 10) : date.toLocaleDateString("sv-SE");
    const list = map.get(day);
    if (list) list.push(row);
    else map.set(day, [row]);
  }
  return [...map.entries()];
}

const ACTOR_LABEL: Record<string, string> = { user: "我", tidy: "自动整理", undo: "撤销", system: "系统" };
const KIND_LABEL: Record<string, string> = { fact: "事实", episode: "经历", journal: "每日记录" };

function summaryText(summary: MemoryTidySummaryView | undefined): string {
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

export function MemoryPage({
  botId,
  botName,
  active,
  tab,
  focusId,
  onTabChange,
  onFocusClose,
  onOpenTurn,
  onClose,
  onError,
}: {
  botId: string;
  botName: string;
  active: boolean;
  tab: MemoryTab;
  focusId: string | null;
  onTabChange: (tab: MemoryTab) => void;
  onFocusClose: () => void;
  onOpenTurn: (turnId: string) => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const cached = readViewCache<MemoryCacheView>("memory2:" + botId);
  const [section, setSection] = useState<MemoryTab>(tab);
  const [facts, setFacts] = useState<FactView[]>(cached?.facts ?? []);
  const [episodes, setEpisodes] = useState<EpisodeView[]>(cached?.episodes ?? []);
  const [categories, setCategories] = useState<MemoryCategoryView[]>(cached?.categories ?? []);
  const [content, setContent] = useState(cached?.content ?? "");
  const [tidy, setTidy] = useState<MemoryTidyView | null>(cached?.tidy ?? null);
  const [history, setHistory] = useState<MemoryHistoryRowView[]>(cached?.history ?? []);
  const [historyCursor, setHistoryCursor] = useState<string | null>(cached?.historyCursor ?? null);
  const [timeline, setTimeline] = useState<MemoryTimelineView>(
    cached?.timeline ?? { items: [], nextCursor: null, total: 0 },
  );
  const [loading, setLoading] = useState(cached === null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filters, setFilters] = useState<TimelineFilters>(DEFAULT_FILTERS);
  const [debouncedQ, setDebouncedQ] = useState("");
  const [historyActor, setHistoryActor] = useState<"all" | "user" | "tidy" | "undo">("all");
  const [expandedHistory, setExpandedHistory] = useState<string | null>(null);
  const [factQuery, setFactQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [newFactText, setNewFactText] = useState("");
  const [newFactCategory, setNewFactCategory] = useState("");
  const [bulkCategory, setBulkCategory] = useState("");
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [factDraft, setFactDraft] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [detail, setDetail] = useState<MemoryTimelineItem | null>(null);
  const [detailHistory, setDetailHistory] = useState<MemoryHistoryRowView[]>([]);
  const [categoryModal, setCategoryModal] = useState(false);
  const [tidyModal, setTidyModal] = useState(false);
  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);
  const [memoryWarning, setMemoryWarning] = useState<string | null>(null);
  const prevBot = useRef(botId);
  const loadAllRef = useRef<(options?: { silent?: boolean }) => Promise<void>>(async () => {});

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  useEffect(() => {
    const next = tab;
    if (next !== section && (next === "timeline" || next === "library" || next === "md" || next === "history")) {
      setSection(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(filters.q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [filters.q]);

  useEffect(() => {
    if (categories.length === 0) return;
    const fallback = categories.find((c) => c.id !== UNCATEGORIZED)?.id ?? categories[0]!.id;
    if (!newFactCategory || !categories.some((c) => c.id === newFactCategory)) setNewFactCategory(fallback);
    if (!bulkCategory || !categories.some((c) => c.id === bulkCategory)) setBulkCategory(fallback);
  }, [categories, newFactCategory, bulkCategory]);

  const loadAll = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (!options.silent) setLoading(true);
      try {
        const [factsView, episodesView, cats, tidyView, memoryContent, historyView, timelineView] =
          await Promise.all([
            api.botMemoryFacts(botId),
            api.botMemoryEpisodes(botId, 1000, true),
            api.memoryCategories(botId),
            api.memoryTidy(botId),
            api.botMemoryContent(botId),
            api.memoryHistory(botId, { limit: 100 }),
            api.memoryTimeline(botId, {
              kind: filters.kind,
              categoryId: filters.categoryId || undefined,
              q: debouncedQ || undefined,
              limit: 30,
            }),
          ]);
        setFacts(factsView.facts);
        setEpisodes(episodesView.episodes);
        setCategories(cats.categories);
        setTidy(tidyView);
        setContent(memoryContent.content);
        setHistory(historyView.rows);
        setHistoryCursor(historyView.nextCursor);
        setTimeline(timelineView);
        writeViewCache<MemoryCacheView>("memory2:" + botId, {
          facts: factsView.facts,
          episodes: episodesView.episodes,
          categories: cats.categories,
          content: memoryContent.content,
          tidy: tidyView,
          history: historyView.rows,
          historyCursor: historyView.nextCursor,
          timeline: timelineView,
        });
      } catch (error) {
        fail(error);
      } finally {
        if (!options.silent) setLoading(false);
      }
    },
    [botId, filters.kind, filters.categoryId, debouncedQ, fail],
  );
  loadAllRef.current = loadAll;

  useEffect(() => {
    const changed = prevBot.current !== botId;
    prevBot.current = botId;
    if (changed) {
      setSection("timeline");
      setFilters(DEFAULT_FILTERS);
      setDebouncedQ("");
      setSelected(new Set());
      setSelectMode(false);
      setDetail(null);
      setEditingMemory(false);
      setNotice(null);
    }
    void loadAll();
  }, [botId, loadAll]);

  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const close = openHostStream({
      onEvent: (event) => {
        if (event.type !== "memory.changed" || event.botId !== botId) return;
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => void loadAllRef.current({ silent: true }), 450);
      },
      onError: () => undefined,
    });
    return () => {
      if (timer) window.clearTimeout(timer);
      close();
    };
  }, [active, botId]);

  useEffect(() => {
    if (!active || !focusId) return;
    const item =
      timeline.items.find((entry) => entry.id === focusId) ??
      (() => {
        const fact = facts.find((entry) => entry.id === focusId);
        if (fact) return factToItem(fact, categories);
        const episode = episodes.find((entry) => entry.id === focusId);
        return episode ? episodeToItem(episode) : null;
      })();
    if (item) setDetail(item);
  }, [active, focusId, timeline.items, facts, episodes, categories]);

  useEffect(() => {
    if (!detail) {
      setDetailHistory([]);
      return;
    }
    let cancelled = false;
    void api
      .memoryHistory(botId, { entityId: detail.id, limit: 50 })
      .then((view) => {
        if (!cancelled) setDetailHistory(view.rows);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [botId, detail]);

  const activeFacts = useMemo(() => facts.filter((fact) => fact.status === "active"), [facts]);
  const restorableFacts = useMemo(() => {
    const activeKeys = new Set(activeFacts.map((fact) => fact.key));
    const seen = new Set<string>();
    return facts
      .filter((fact) => fact.status === "superseded" && !activeKeys.has(fact.key))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter((fact) => {
        if (seen.has(fact.key)) return false;
        seen.add(fact.key);
        return true;
      });
  }, [facts, activeFacts]);
  const archivedEpisodes = useMemo(
    () => episodes.filter((episode) => episode.status === "archived"),
    [episodes],
  );
  const archivedCount = restorableFacts.length + archivedEpisodes.length;
  const filteredHistory = useMemo(
    () => (historyActor === "all" ? history : history.filter((row) => row.actor === historyActor)),
    [history, historyActor],
  );
  const factGroups = useMemo(() => {
    const query = factQuery.trim().toLowerCase();
    const visible = activeFacts.filter(
      (fact) => !query || (fact.body + " " + fact.key).toLowerCase().includes(query),
    );
    return categories
      .map((category) => ({
        category,
        facts: visible.filter(
          (fact) => (fact.categoryId ?? UNCATEGORIZED) === category.id,
        ),
      }))
      .filter((group) => group.facts.length > 0);
  }, [activeFacts, categories, factQuery]);
  const ungroupedFacts = useMemo(() => {
    const ids = new Set(categories.map((category) => category.id));
    return activeFacts.filter((fact) => !ids.has(fact.categoryId ?? ""));
  }, [activeFacts, categories]);

  function changeTab(next: MemoryTab): void {
    if (section === "md" && editingMemory && memoryDraft !== content) {
      if (!window.confirm("MEMORY.md 有未保存的修改，放弃并切换？")) return;
      setEditingMemory(false);
    }
    setSection(next);
    setSelectMode(false);
    setSelected(new Set());
    setNotice(null);
    onTabChange(next);
  }

  function toggleSelected(id: string): void {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function openDetail(item: MemoryTimelineItem): void {
    setDetail(item);
  }

  function closeDetail(): void {
    setDetail(null);
    onFocusClose();
  }

  async function afterMutation(message?: string): Promise<void> {
    if (message) setNotice(message);
    closeDetail();
    await loadAll({ silent: true });
  }

  async function runGuarded(key: string, run: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(key);
    try {
      await run();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function runTidy(includeLegacy: boolean): Promise<void> {
    await runGuarded("tidy", async () => {
      setNotice("正在整理记忆…");
      const result = await api.runMemoryTidy(botId, includeLegacy);
      if (result.reason === "no_pending") setNotice("没有需要整理的内容");
      else if (result.reason === "budget") setNotice("今日整理预算已用完");
      else if (result.reason === "running") setNotice("已有整理任务在运行");
      else if (result.error) setNotice("整理失败：" + result.error);
      else setNotice("整理完成：" + summaryText(result.view.lastSummary));
      await loadAll({ silent: true });
    });
  }

  async function submitNewFact(): Promise<void> {
    const body = newFactText.trim();
    if (!body) return;
    await runGuarded("add-fact", async () => {
      await api.createBotFact(botId, { body, categoryId: newFactCategory || undefined });
      setNewFactText("");
      await loadAll({ silent: true });
      setNotice("已记住");
    });
  }

  async function saveFactEdit(factId: string, body: string): Promise<void> {
    if (!body.trim()) return;
    await runGuarded("fact:" + factId, async () => {
      await api.updateBotFactFields(botId, factId, { body: body.trim() });
      setEditingFactId(null);
      setFactDraft("");
      await loadAll({ silent: true });
      setNotice("已保存");
    });
  }

  async function changeFactCategory(factId: string, categoryId: string): Promise<void> {
    await runGuarded("fact:" + factId, async () => {
      await api.updateBotFactFields(botId, factId, { categoryId });
      await loadAll({ silent: true });
    });
  }

  async function toggleFactLock(fact: FactView): Promise<void> {
    await runGuarded("fact:" + fact.id, async () => {
      await api.updateBotFactFields(botId, fact.id, { locked: !(fact.locked ?? fact.source === "user_explicit") });
      await loadAll({ silent: true });
    });
  }

  async function forgetFact(factId: string): Promise<void> {
    if (!window.confirm("遗忘这条记忆？旧版本会保留在变更记录里，可撤销或恢复。")) return;
    await runGuarded("fact:" + factId, async () => {
      await api.forgetBotFact(botId, factId);
      setDetail(null);
      await loadAll({ silent: true });
      setNotice("已遗忘，可在「已遗忘 / 已归档」或变更记录中恢复");
    });
  }

  async function restoreFact(factId: string): Promise<void> {
    await runGuarded("restore:" + factId, async () => {
      await api.restoreBotFact(botId, factId);
      await loadAll({ silent: true });
      setNotice("已恢复");
    });
  }

  async function restoreEpisode(episodeId: string): Promise<void> {
    await runGuarded("restore:" + episodeId, async () => {
      await api.restoreBotEpisode(botId, episodeId);
      await loadAll({ silent: true });
      setNotice("已恢复");
    });
  }

  async function applyBatch(action: "classify" | "lock" | "unlock" | "archive" | "restore"): Promise<void> {
    const ids = [...selected];
    if (ids.length === 0) return;
    if (action === "archive" && !window.confirm(`归档选中的 ${ids.length} 条记忆？可在历史中撤销。`)) return;
    await runGuarded("batch", async () => {
      const result = await api.memoryBatch(botId, {
        action,
        ids,
        ...(action === "classify" ? { categoryId: bulkCategory } : {}),
      });
      setSelected(new Set());
      setSelectMode(false);
      await loadAll({ silent: true });
      setNotice(
        result.skipped.length > 0
          ? `已处理 ${result.updated} 条，跳过 ${result.skipped.length} 条`
          : `已处理 ${result.updated} 条`,
      );
    });
  }

  async function loadMoreTimeline(): Promise<void> {
    if (!timeline.nextCursor) return;
    await runGuarded("more-timeline", async () => {
      const next = await api.memoryTimeline(botId, {
        kind: filters.kind,
        categoryId: filters.categoryId || undefined,
        q: debouncedQ || undefined,
        limit: 30,
        cursor: timeline.nextCursor ?? undefined,
      });
      setTimeline((current) => ({
        items: [...current.items, ...next.items],
        nextCursor: next.nextCursor,
        total: current.total,
      }));
    });
  }

  async function loadMoreHistory(): Promise<void> {
    if (!historyCursor) return;
    await runGuarded("more-history", async () => {
      const next = await api.memoryHistory(botId, { limit: 100, cursor: historyCursor });
      setHistory((current) => [...current, ...next.rows]);
      setHistoryCursor(next.nextCursor);
    });
  }

  async function undoRow(rowId: string): Promise<void> {
    await runGuarded("undo:" + rowId, async () => {
      const result = await api.undoMemoryHistory(botId, rowId);
      await loadAll({ silent: true });
      setDetail(null);
      setNotice(
        result.skipped.length > 0
          ? `已撤销 ${result.undone} 项，跳过 ${result.skipped.length} 项：${result.skipped[0]}`
          : `已撤销 ${result.undone} 项，可再次撤销恢复`,
      );
    });
  }

  async function saveMemory(): Promise<void> {
    if (savingMemory) return;
    setSavingMemory(true);
    try {
      const next = await api.saveBotMemoryContent(botId, memoryDraft);
      setContent(next.content);
      setMemoryWarning(next.warning ?? null);
      setEditingMemory(false);
      setNotice("MEMORY.md 已保存");
    } catch (error) {
      fail(error);
    } finally {
      setSavingMemory(false);
    }
  }

  function handleClose(): void {
    if (section === "md" && editingMemory && memoryDraft !== content) {
      if (!window.confirm("MEMORY.md 有未保存的修改，放弃并关闭？")) return;
    }
    onClose();
  }

  const runningTidy = busy === "tidy" || tidy?.running === true;
  const selectedCount = selected.size;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-1)]" data-testid="memory-page">
      <PageHeader
        icon={<SparkleIcon size={16} />}
        title="长期记忆"
        subtitle="自动分类、归纳整理与时间线 · 与知识库独立"
        maxWidth="max-w-6xl"
        badges={
          <>
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-2)]">{botName}</span>
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-3)]">
              待整理 {tidy?.pendingCount ?? 0}
            </span>
          </>
        }
        actions={
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void runTidy(false)}
              disabled={runningTidy}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
              title={tidy?.lastRunAt ? "上次整理：" + shortDateTime(tidy.lastRunAt) : "尚未整理"}
            >
              <SparkleIcon size={12} />
              {runningTidy ? "整理中…" : "立即整理"}
            </button>
            <button
              type="button"
              onClick={() => setTidyModal(true)}
              aria-label="自学习夜间记忆维护"
              title="自学习夜间记忆维护"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] transition hover:bg-[var(--surface-2)]"
            >
              <SlidersIcon size={13} />
            </button>
            <button
              type="button"
              onClick={() => void loadAll({ silent: true })}
              disabled={loading}
              className="inline-flex h-8 items-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] disabled:opacity-40"
            >
              {loading ? "刷新中" : "刷新"}
            </button>
          </div>
        }
        tabs={TABS.map((item) => ({
          key: item.key,
          label: item.label,
          active: section === item.key,
          onClick: () => changeTab(item.key),
          role: "tab" as const,
        }))}
        onClose={handleClose}
      />

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">
          {notice ? (
            <div className="flex items-start gap-2 rounded-xl bg-zinc-900/[0.04] px-3 py-2 text-[12px] text-zinc-600" role="status">
              <span className="min-w-0 flex-1">{notice}</span>
              <button type="button" aria-label="关闭提示" onClick={() => setNotice(null)} className="shrink-0 text-zinc-400 hover:text-zinc-700">
                <XIcon size={11} />
              </button>
            </div>
          ) : null}

          {section === "timeline" ? (
            <>
              <TidyStrip tidy={tidy} />
              <div className="sticky top-0 z-10 -mx-1 flex flex-wrap items-center gap-2 rounded-xl bg-[var(--surface-1)]/95 px-1 py-2 backdrop-blur">
                <div className="relative min-w-[160px] flex-1">
                  <SearchIcon size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400" />
                  <input
                    value={filters.q}
                    onChange={(event) => setFilters((current) => ({ ...current, q: event.target.value }))}
                    placeholder="搜索记忆内容、分类…"
                    aria-label="搜索时间线"
                    className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2.5 text-[12px] focus:outline-none"
                  />
                </div>
                <select
                  value={filters.kind}
                  onChange={(event) => setFilters((current) => ({ ...current, kind: event.target.value as TimelineFilters["kind"] }))}
                  aria-label="类型筛选"
                  className="h-8 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-700 focus:outline-none"
                >
                  <option value="all">全部类型</option>
                  <option value="fact">事实</option>
                  <option value="episode">经历</option>
                  <option value="journal">每日记录</option>
                </select>
                <select
                  value={filters.categoryId}
                  onChange={(event) => setFilters((current) => ({ ...current, categoryId: event.target.value }))}
                  aria-label="分类筛选"
                  className="h-8 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-700 focus:outline-none"
                >
                  <option value="">全部分类</option>
                  {categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    setSelectMode((value) => !value);
                    setSelected(new Set());
                  }}
                  className={
                    "h-8 rounded-lg px-2.5 text-[12px] transition " +
                    (selectMode ? "bg-zinc-900 text-white" : "border border-black/[0.08] bg-white text-zinc-600 hover:bg-zinc-50")
                  }
                >
                  {selectMode ? "退出多选" : "多选"}
                </button>
                <span className="text-[11.5px] text-zinc-400">共 {timeline.total} 条</span>
              </div>

              {selectMode ? (
                <BulkBar
                  count={selectedCount}
                  categories={categories}
                  category={bulkCategory}
                  onCategory={setBulkCategory}
                  busy={busy !== null}
                  onAction={(action) => void applyBatch(action)}
                  onClear={() => {
                    setSelected(new Set());
                    setSelectMode(false);
                  }}
                />
              ) : null}

              {loading && timeline.items.length === 0 ? (
                <Empty text="正在加载记忆时间线…" />
              ) : timeline.items.length === 0 ? (
                <Empty
                  text={filters.q || filters.categoryId || filters.kind !== "all" ? "没有匹配的记忆" : "还没有记忆。对助手说「记住……」或在这里添加一条，自动整理会把对话归纳进时间线。"}
                />
              ) : (
                groupByDay(timeline.items).map(([day, items]) => (
                  <section key={day} className="space-y-2">
                    <div className="sticky top-[48px] z-[5] flex items-center gap-2 bg-[var(--surface-1)]/95 py-1 backdrop-blur">
                      <h3 className="text-[12.5px] font-semibold text-zinc-700">{dayLabel(day)}</h3>
                      <span className="text-[11px] text-zinc-400">{items.length} 条</span>
                    </div>
                    <ol className="ml-1 space-y-2 border-l border-black/[0.08] pl-3 sm:ml-2 sm:pl-4">
                      {items.map((item) => (
                        <TimelineCard
                          key={item.kind + ":" + item.id}
                          item={item}
                          categories={categories}
                          selectable={selectMode}
                          selected={selected.has(item.id)}
                          onSelect={() => toggleSelected(item.id)}
                          onOpen={() => openDetail(item)}
                        />
                      ))}
                    </ol>
                  </section>
                ))
              )}
              {timeline.nextCursor ? (
                <button
                  type="button"
                  onClick={() => void loadMoreTimeline()}
                  disabled={busy !== null}
                  className="mx-auto h-8 rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-40"
                >
                  加载更早的记忆
                </button>
              ) : null}
            </>
          ) : null}

          {section === "library" ? (
            <>
              <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={newFactText}
                    onChange={(event) => setNewFactText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) void submitNewFact();
                    }}
                    placeholder="快速添加：记住一条内容…"
                    aria-label="快速添加记忆"
                    className="h-9 min-w-[180px] flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[12.5px] focus:outline-none"
                  />
                  <select
                    value={newFactCategory}
                    onChange={(event) => setNewFactCategory(event.target.value)}
                    aria-label="新记忆分类"
                    className="h-9 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-700 focus:outline-none"
                  >
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => void submitNewFact()}
                    disabled={busy !== null || !newFactText.trim()}
                    className="flex h-9 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    <PlusIcon size={12} />
                    记住
                  </button>
                </div>
                <p className="mt-1.5 text-[11.5px] text-zinc-400">手动添加的内容默认锁定，不会自动改写或归档；可在卡片上解锁交给自动整理。</p>
              </section>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[160px] flex-1">
                  <SearchIcon size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400" />
                  <input
                    value={factQuery}
                    onChange={(event) => setFactQuery(event.target.value)}
                    placeholder="搜索事实内容…"
                    aria-label="搜索事实"
                    className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2.5 text-[12px] focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setCategoryModal(true)}
                  className="h-8 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-600 transition hover:bg-zinc-50"
                >
                  管理分类
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectMode((value) => !value);
                    setSelected(new Set());
                  }}
                  className={
                    "h-8 rounded-lg px-2.5 text-[12px] transition " +
                    (selectMode ? "bg-zinc-900 text-white" : "border border-black/[0.08] bg-white text-zinc-600 hover:bg-zinc-50")
                  }
                >
                  {selectMode ? "退出多选" : "多选"}
                </button>
                <span className="text-[11.5px] text-zinc-400">生效 {activeFacts.length} 条</span>
              </div>

              {selectMode ? (
                <BulkBar
                  count={selectedCount}
                  categories={categories}
                  category={bulkCategory}
                  onCategory={setBulkCategory}
                  busy={busy !== null}
                  onAction={(action) => void applyBatch(action)}
                  onClear={() => {
                    setSelected(new Set());
                    setSelectMode(false);
                  }}
                />
              ) : null}

              {activeFacts.length === 0 ? (
                <Empty text="还没有长期事实。在上方输入一条，或对助手说「记住……」。" />
              ) : factGroups.length === 0 ? (
                <Empty text="没有匹配的事实" />
              ) : (
                factGroups.map(({ category, facts: groupFacts }) => (
                  <section key={category.id} className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                    <div className="flex items-center gap-2">
                      {categoryDot(category.color)}
                      <h3 className="text-[13px] font-semibold text-zinc-900">{category.name}</h3>
                      <span className="rounded-full bg-white/70 px-1.5 py-px text-[11px] text-zinc-500">{groupFacts.length}</span>
                      {category.description ? <span className="truncate text-[11.5px] text-zinc-400">{category.description}</span> : null}
                    </div>
                    <div className="mt-2.5 grid gap-2 lg:grid-cols-2">
                      {groupFacts.map((fact) => (
                        <FactCard
                          key={fact.id}
                          fact={fact}
                          categories={categories}
                          locked={fact.locked ?? fact.source === "user_explicit"}
                          editing={editingFactId === fact.id}
                          draft={factDraft}
                          busy={busy !== null}
                          selectable={selectMode}
                          selected={selected.has(fact.id)}
                          onSelect={() => toggleSelected(fact.id)}
                          onDraft={setFactDraft}
                          onStartEdit={() => {
                            setEditingFactId(fact.id);
                            setFactDraft(fact.body);
                          }}
                          onCancelEdit={() => {
                            setEditingFactId(null);
                            setFactDraft("");
                          }}
                          onSaveEdit={() => void saveFactEdit(fact.id, factDraft)}
                          onCategory={(categoryId) => void changeFactCategory(fact.id, categoryId)}
                          onToggleLock={() => void toggleFactLock(fact)}
                          onForget={() => void forgetFact(fact.id)}
                          onOpen={() => openDetail(factToItem(fact, categories))}
                        />
                      ))}
                    </div>
                  </section>
                ))
              )}
              {ungroupedFacts.length > 0 ? (
                <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                  <h3 className="text-[13px] font-semibold text-zinc-900">其他</h3>
                  <div className="mt-2.5 grid gap-2 lg:grid-cols-2">
                    {ungroupedFacts.map((fact) => (
                      <FactCard
                        key={fact.id}
                        fact={fact}
                        categories={categories}
                        locked={fact.locked ?? fact.source === "user_explicit"}
                        editing={editingFactId === fact.id}
                        draft={factDraft}
                        busy={busy !== null}
                        selectable={selectMode}
                        selected={selected.has(fact.id)}
                        onSelect={() => toggleSelected(fact.id)}
                        onDraft={setFactDraft}
                        onStartEdit={() => {
                          setEditingFactId(fact.id);
                          setFactDraft(fact.body);
                        }}
                        onCancelEdit={() => {
                          setEditingFactId(null);
                          setFactDraft("");
                        }}
                        onSaveEdit={() => void saveFactEdit(fact.id, factDraft)}
                        onCategory={(categoryId) => void changeFactCategory(fact.id, categoryId)}
                        onToggleLock={() => void toggleFactLock(fact)}
                        onForget={() => void forgetFact(fact.id)}
                        onOpen={() => openDetail(factToItem(fact, categories))}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {archivedCount > 0 ? (
                <section className="rounded-2xl bg-black/[0.03] p-3 sm:p-4">
                  <button type="button" onClick={() => setShowArchived((value) => !value)} className="flex w-full items-center justify-between text-left">
                    <span className="text-[12.5px] font-medium text-zinc-700">已遗忘 / 已归档 {archivedCount} 条</span>
                    <span className="flex items-center gap-1 text-[12px] text-zinc-500">
                      {showArchived ? "收起" : "展开"}
                      <ChevronDownIcon size={12} className={showArchived ? "rotate-180 transition" : "transition"} />
                    </span>
                  </button>
                  {showArchived ? (
                    <div className="mt-2 space-y-2">
                      {restorableFacts.slice(0, 60).map((fact) => (
                        <div key={fact.id} className="flex items-start gap-2 rounded-lg bg-white/70 px-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-[11.5px] text-zinc-400">事实 · {shortDateTime(fact.validTo ?? fact.updatedAt)}</div>
                            <p className="text-[12px] text-zinc-500 line-through">{fact.body}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void restoreFact(fact.id)}
                            disabled={busy !== null}
                            className="shrink-0 rounded-md border border-black/[0.08] bg-white px-2 py-1 text-[11.5px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                          >
                            恢复
                          </button>
                        </div>
                      ))}
                      {archivedEpisodes.slice(0, 60).map((episode) => (
                        <div key={episode.id} className="flex items-start gap-2 rounded-lg bg-white/70 px-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-[11.5px] text-zinc-400">情景 · {shortDateTime(episode.updatedAt ?? episode.createdAt)}{episode.archivedReason ? " · " + episode.archivedReason : ""}</div>
                            <p className="line-clamp-2 text-[12px] text-zinc-500">{episode.title || episode.body}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void restoreEpisode(episode.id)}
                            disabled={busy !== null}
                            className="shrink-0 rounded-md border border-black/[0.08] bg-white px-2 py-1 text-[11.5px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                          >
                            恢复
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}

          {section === "md" ? (
            <section className="rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">MEMORY.md</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-zinc-500">
                    手写笔记与结论；自动事实投影块由系统维护，这里只显示和编辑手写部分。
                  </div>
                  {memoryWarning ? (
                    <p className="mt-1 text-[12px] leading-5 text-amber-700" role="status">
                      {memoryWarning}
                    </p>
                  ) : null}
                </div>
                <div className="flex rounded-lg bg-black/[0.04] p-0.5 text-[12px]" role="tablist" aria-label="MEMORY.md 视图">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!editingMemory}
                    onClick={() => {
                      if (editingMemory) setEditingMemory(false);
                    }}
                    className={"h-7 rounded-md px-2.5 " + (!editingMemory ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500")}
                  >
                    阅读
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={editingMemory}
                    onClick={() => {
                      if (!editingMemory) {
                        setMemoryDraft(content);
                        setEditingMemory(true);
                      }
                    }}
                    className={"h-7 rounded-md px-2.5 " + (editingMemory ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500")}
                  >
                    编辑
                  </button>
                </div>
                {editingMemory ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingMemory(false);
                        setMemoryDraft("");
                      }}
                      className="flex h-8 items-center gap-1 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
                    >
                      <XIcon size={11} />
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveMemory()}
                      disabled={savingMemory || memoryDraft === content}
                      className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
                    >
                      <CheckIcon size={11} />
                      {savingMemory ? "保存中…" : "保存"}
                    </button>
                  </>
                ) : (
                  <span className="text-[11.5px] text-zinc-400">{content.length} 字 · 保存状态：已保存</span>
                )}
              </div>
              {editingMemory ? (
                <div className="p-3 sm:p-4">
                  <textarea
                    value={memoryDraft}
                    onChange={(event) => setMemoryDraft(event.target.value)}
                    aria-label="MEMORY.md 正文"
                    placeholder={"# 核心记忆\n\n## 手写笔记\n\n- …"}
                    className="thin-scroll min-h-[320px] w-full resize-y rounded-lg border border-black/[0.1] bg-[#fcfcfc] px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-800 focus:border-black/20 focus:outline-none"
                  />
                  <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                    自动事实投影块由系统维护，保存时不会覆盖；事实本身请到「记忆库」中管理。
                  </p>
                </div>
              ) : (
                <div className="px-4 py-4" onDoubleClick={() => { setMemoryDraft(content); setEditingMemory(true); }}>
                  {content.trim() ? (
                    <div className="markdown markdown-doc">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
                    </div>
                  ) : (
                    <p className="py-8 text-center text-[12px] text-zinc-500">还没有手写记忆，双击或点「编辑」开始写。</p>
                  )}
                  <p className="mt-3 text-[11.5px] text-zinc-400">双击正文进入编辑</p>
                </div>
              )}
            </section>
          ) : null}

          {section === "history" ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1 rounded-lg bg-black/[0.04] p-0.5 text-[12px]">
                  {([
                    ["all", "全部"],
                    ["tidy", "自动整理"],
                    ["user", "我"],
                    ["undo", "撤销"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setHistoryActor(key)}
                      className={"h-7 rounded-md px-2.5 " + (historyActor === key ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800")}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="text-[11.5px] text-zinc-400">共 {filteredHistory.length} 条记录 · 已加载 {history.length} 条</span>
              </div>
              {filteredHistory.length === 0 ? (
                <Empty text="还没有变更记录。手动编辑、自动整理和撤销都会记在这里。" />
              ) : (
                groupRowsByDay(filteredHistory).map(([day, rows]) => (
                  <section key={day} className="space-y-1.5">
                    <h3 className="sticky top-0 z-[5] bg-[var(--surface-1)]/95 py-1 text-[12.5px] font-semibold text-zinc-700 backdrop-blur">
                      {dayLabel(day)}
                    </h3>
                    <div className="overflow-hidden rounded-2xl bg-black/[0.03]">
                      {rows.map((row) => {
                        const open = expandedHistory === row.id;
                        return (
                          <div key={row.id} className="border-b border-black/[0.05] last:border-0">
                            <div className="flex items-start gap-2.5 px-3 py-2.5 transition hover:bg-black/[0.02]">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-white text-zinc-500 ring-1 ring-black/[0.05]">
                                {row.actor === "tidy" ? <SparkleIcon size={11} /> : row.actor === "undo" ? <ClockIcon size={11} /> : <PencilIcon size={11} />}
                              </span>
                              <button
                                type="button"
                                onClick={() => setExpandedHistory(open ? null : row.id)}
                                aria-expanded={open}
                                className="min-w-0 flex-1 text-left focus:outline-none"
                              >
                                <div className={"text-[12.5px] text-zinc-800 " + (row.undone ? "line-through opacity-60" : "")}>
                                  {row.summary}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-400">
                                  <span>{ACTOR_LABEL[row.actor] ?? row.actor}</span>
                                  <span>{shortDateTime(row.at)}</span>
                                  {row.undone ? <span>已撤销</span> : null}
                                  {row.skipped?.length ? <span className="text-amber-600">跳过 {row.skipped.length} 项</span> : null}
                                </div>
                              </button>
                              {row.undoable && !row.undone ? (
                                <button
                                  type="button"
                                  onClick={() => void undoRow(row.id)}
                                  disabled={busy !== null}
                                  className="shrink-0 rounded-md border border-black/[0.08] bg-white px-2 py-1 text-[11.5px] text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-40"
                                >
                                  撤销
                                </button>
                              ) : null}
                            </div>
                            {open ? (
                              <div className="space-y-2 px-3 pb-3 pl-10">
                                {row.changes.map((change, index) => (
                                  <div key={change.id + ":" + index} className="rounded-lg bg-white/80 px-2.5 py-2 text-[11.5px] ring-1 ring-black/[0.04]">
                                    <div className="text-zinc-600">{change.summary}</div>
                                    {change.beforeText ? (
                                      <div className="mt-1 whitespace-pre-wrap break-words text-zinc-400">− {change.beforeText}</div>
                                    ) : null}
                                    {change.afterText ? (
                                      <div className="mt-0.5 whitespace-pre-wrap break-words text-zinc-700">+ {change.afterText}</div>
                                    ) : null}
                                  </div>
                                ))}
                                {row.skipped?.length ? (
                                  <div className="space-y-0.5 text-[11.5px] text-amber-700">
                                    {row.skipped.map((reason, index) => (
                                      <div key={index}>跳过：{reason}</div>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))
              )}
              {historyCursor ? (
                <button
                  type="button"
                  onClick={() => void loadMoreHistory()}
                  disabled={busy !== null}
                  className="mx-auto h-8 rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-40"
                >
                  加载更早的变更
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {detail ? (
        <MemoryDetailDialog
          key={detail.kind + ":" + detail.id}
          botId={botId}
          item={detail}
          categories={categories}
          facts={facts}
          history={detailHistory}
          onClose={closeDetail}
          onChanged={(message) => void afterMutation(message)}
          onSource={onOpenTurn}
          onError={fail}
        />
      ) : null}
      {categoryModal ? (
        <CategoryManagerDialog
          botId={botId}
          categories={categories}
          onClose={() => setCategoryModal(false)}
          onReload={async () => {
            await loadAll({ silent: true });
          }}
          onError={fail}
        />
      ) : null}
      {tidyModal ? (
        <TidySettingsDialog
          botId={botId}
          tidy={tidy}
          onClose={() => setTidyModal(false)}
          onSaved={async (view) => {
            setTidy(view);
            setTidyModal(false);
            await loadAll({ silent: true });
          }}
          onRun={async (includeLegacy) => {
            setTidyModal(false);
            await runTidy(includeLegacy);
          }}
          onError={fail}
        />
      ) : null}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="rounded-2xl bg-black/[0.03] px-4 py-10 text-center text-[12.5px] leading-5 text-zinc-500">
      {text}
    </div>
  );
}

function TidyStrip({ tidy }: { tidy: MemoryTidyView | null }) {
  if (!tidy) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-black/[0.035] px-3 py-2 text-[11.5px] text-zinc-500">
      <span className="flex items-center gap-1 text-zinc-700">
        <SparkleIcon size={11} />
        自学习 · 夜间记忆维护{tidy.config.enabled ? "已开启" : "已关闭"}
      </span>
      <span>待整理 {tidy.pendingCount} 条</span>
      <span>
        今日 {tidy.todayCalls}/{tidy.config.callBudget} 次 · {tidy.todayTokens.toLocaleString("zh-CN")}/{tidy.config.tokenBudget.toLocaleString("zh-CN")} token
      </span>
      {tidy.lastRunAt ? (
        <span title={summaryText(tidy.lastSummary)}>
          上次 {shortDateTime(tidy.lastRunAt)}：{summaryText(tidy.lastSummary)}
        </span>
      ) : (
        <span>尚未整理</span>
      )}
      {tidy.nextRunAt ? <span>下次 {shortDateTime(tidy.nextRunAt)}</span> : null}
      {tidy.lastError ? <span className="text-amber-700">上次失败：{tidy.lastError}</span> : null}
    </div>
  );
}

function BulkBar({
  count,
  categories,
  category,
  onCategory,
  busy,
  onAction,
  onClear,
}: {
  count: number;
  categories: readonly MemoryCategoryView[];
  category: string;
  onCategory: (value: string) => void;
  busy: boolean;
  onAction: (action: "classify" | "lock" | "unlock" | "archive") => void;
  onClear: () => void;
}) {
  return (
    <div className="sticky top-[44px] z-20 flex flex-wrap items-center gap-2 rounded-xl bg-zinc-900 px-3 py-2 text-[12px] text-white shadow-lg">
      <span className="font-medium">已选 {count} 条</span>
      <select
        value={category}
        onChange={(event) => onCategory(event.target.value)}
        aria-label="批量移动到分类"
        className="h-7 rounded-md bg-white/10 px-2 text-[12px] text-white focus:outline-none"
      >
        {categories.map((entry) => (
          <option key={entry.id} value={entry.id} className="text-zinc-900">
            {entry.name}
          </option>
        ))}
      </select>
      <button type="button" disabled={busy || count === 0 || !category} onClick={() => onAction("classify")} className="h-7 rounded-md bg-white/10 px-2 hover:bg-white/20 disabled:opacity-40">
        改分类
      </button>
      <button type="button" disabled={busy || count === 0} onClick={() => onAction("lock")} className="h-7 rounded-md bg-white/10 px-2 hover:bg-white/20 disabled:opacity-40">
        锁定
      </button>
      <button type="button" disabled={busy || count === 0} onClick={() => onAction("unlock")} className="h-7 rounded-md bg-white/10 px-2 hover:bg-white/20 disabled:opacity-40">
        解锁
      </button>
      <button type="button" disabled={busy || count === 0} onClick={() => onAction("archive")} className="h-7 rounded-md bg-rose-500/80 px-2 hover:bg-rose-500 disabled:opacity-40">
        归档
      </button>
      <button type="button" onClick={onClear} className="ml-auto h-7 rounded-md px-2 text-white/70 hover:bg-white/10 hover:text-white">
        取消
      </button>
    </div>
  );
}

function TimelineCard({
  item,
  categories,
  selectable,
  selected,
  onSelect,
  onOpen,
}: {
  item: MemoryTimelineItem;
  categories: readonly MemoryCategoryView[];
  selectable: boolean;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
}) {
  const category = categoryOf(categories, item.categoryId);
  const pending = item.kind === "episode" && item.episode?.tidyState === "pending";
  return (
    <li className="relative">
      <span
        className="absolute -left-[18px] top-3 h-2 w-2 rounded-full ring-2 ring-[var(--surface-1)] sm:-left-[22px]"
        style={{ backgroundColor: category?.color ?? "#94a3b8" }}
      />
      <div
        className={
          "flex items-start gap-2.5 rounded-xl bg-white px-3 py-2.5 ring-1 transition hover:ring-black/[0.12] " +
          (selected ? "ring-zinc-900/40" : "ring-black/[0.05]")
        }
      >
        {selectable ? (
          <input
            type="checkbox"
            checked={selected}
            onChange={onSelect}
            aria-label={"选择 " + item.title}
            className="mt-1 h-3.5 w-3.5 shrink-0 accent-zinc-900"
          />
        ) : null}
        <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left focus:outline-none">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-400">
            <span className="text-zinc-500">{shortDateTime(item.occurredAt)}</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-black/[0.04] px-1.5 py-px text-zinc-500">
              {categoryDot(category?.color)}
              {category?.name ?? "未分类"}
            </span>
            <span>{KIND_LABEL[item.kind] ?? item.kind}</span>
            {pending ? <span className="rounded-full bg-amber-500/10 px-1.5 py-px text-amber-700">待整理</span> : null}
            {item.locked ? (
              <span className="inline-flex items-center gap-0.5" title="已锁定：不参与自动改写/合并/归档">
                <LockIcon size={10} />
                已锁定
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate text-[13px] font-medium text-zinc-900">{item.title}</div>
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-5 text-zinc-600">{item.summary}</p>
          {item.sources.length > 0 ? (
            <div className="mt-1 text-[11px] text-zinc-400">{item.sources.length} 个来源回合</div>
          ) : null}
        </button>
      </div>
    </li>
  );
}

function FactCard({
  fact,
  categories,
  locked,
  editing,
  draft,
  busy,
  selectable,
  selected,
  onSelect,
  onDraft,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onCategory,
  onToggleLock,
  onForget,
  onOpen,
}: {
  fact: FactView;
  categories: readonly MemoryCategoryView[];
  locked: boolean;
  editing: boolean;
  draft: string;
  busy: boolean;
  selectable: boolean;
  selected: boolean;
  onSelect: () => void;
  onDraft: (value: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onCategory: (categoryId: string) => void;
  onToggleLock: () => void;
  onForget: () => void;
  onOpen: () => void;
}) {
  const category = categoryOf(categories, fact.categoryId);
  return (
    <div className={"rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.05] " + (selected ? "ring-zinc-900/30" : "")}>
      <div className="flex flex-wrap items-center gap-2">
        {selectable ? (
          <input type="checkbox" checked={selected} onChange={onSelect} aria-label={"选择 " + fact.body.slice(0, 12)} className="h-3.5 w-3.5 shrink-0 accent-zinc-900" />
        ) : null}
        <span className="inline-flex items-center gap-1 rounded-full bg-black/[0.04] px-1.5 py-px text-[11px] text-zinc-500">
          {categoryDot(category?.color)}
          {category?.name ?? "未分类"}
        </span>
        <span className="text-[11px] text-zinc-400">{shortDateTime(fact.updatedAt)}</span>
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleLock}
            disabled={busy}
            title={locked ? "已锁定：点击解锁交给自动整理" : "未锁定：点击锁定，自动整理不会改写"}
            aria-label={locked ? "解锁记忆" : "锁定记忆"}
            className="flex h-7 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.05] disabled:opacity-40"
          >
            <LockIcon size={11} />
            {locked ? "已锁定" : "未锁定"}
          </button>
          {editing ? null : (
            <button type="button" onClick={onStartEdit} className="h-7 rounded-md px-2 text-[11.5px] text-zinc-600 transition hover:bg-black/[0.05]">
              编辑
            </button>
          )}
          <button
            type="button"
            onClick={onForget}
            disabled={busy}
            title="遗忘"
            aria-label={"遗忘 " + fact.body.slice(0, 12)}
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
          >
            <TrashIcon size={12} />
          </button>
        </span>
      </div>
      {editing ? (
        <div className="mt-2">
          <textarea
            value={draft}
            onChange={(event) => onDraft(event.target.value)}
            rows={3}
            maxLength={800}
            aria-label="编辑事实正文"
            className="w-full resize-none rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[12.5px] leading-5 text-zinc-800 focus:border-black/20 focus:outline-none"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button type="button" onClick={onCancelEdit} className="h-7 rounded-md px-2 text-[11.5px] text-zinc-500 hover:bg-black/[0.05]">
              取消
            </button>
            <button
              type="button"
              onClick={onSaveEdit}
              disabled={busy || !draft.trim()}
              className="flex h-7 items-center gap-1 rounded-md bg-zinc-900 px-2.5 text-[11.5px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
            >
              <CheckIcon size={11} />
              保存
            </button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={onOpen} className="mt-1.5 block w-full text-left focus:outline-none">
          <p className="text-[12.5px] leading-5 text-zinc-800">{fact.body}</p>
        </button>
      )}
      {!editing ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
          <span>{fact.source === "user_explicit" ? "用户明确" : fact.source === "repeated" ? "多次出现" : "自动归纳"}</span>
          <select
            value={fact.categoryId ?? ""}
            onChange={(event) => onCategory(event.target.value)}
            disabled={busy}
            aria-label="移动到分类"
            className="h-6 rounded-md border border-black/[0.06] bg-white px-1 text-[11px] text-zinc-500 focus:outline-none disabled:opacity-40"
          >
            {categories.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
          <span className="ml-auto">更新 {shortDateTime(fact.updatedAt)}</span>
        </div>
      ) : null}
    </div>
  );
}

function MemoryDetailDialog({
  botId,
  item,
  categories,
  facts,
  history,
  onClose,
  onChanged,
  onSource,
  onError,
}: {
  botId: string;
  item: MemoryTimelineItem;
  categories: readonly MemoryCategoryView[];
  facts: readonly FactView[];
  history: readonly MemoryHistoryRowView[];
  onClose: () => void;
  onChanged: (message: string) => void;
  onSource: (turnId: string) => void;
  onError: (error: unknown) => void;
}) {
  const fact = item.fact;
  const episode = item.episode;
  const journal = item.kind === "journal";
  const parsed = episode && journal ? splitJournalBody(episode.body, episode.title) : null;
  const [body, setBody] = useState(fact?.body ?? (journal ? parsed?.text ?? "" : episode?.body ?? item.summary));
  const [title, setTitle] = useState(episode ? item.title : "");
  const [summary, setSummary] = useState(episode && !journal ? episode.summary ?? "" : "");
  const [date, setDate] = useState(journal ? item.day : "");
  const [categoryId, setCategoryId] = useState(item.categoryId ?? UNCATEGORIZED);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const locked = item.locked;
  const versions = fact ? facts.filter((entry) => entry.key === fact.key).slice(0, 12) : [];
  const titleText = fact ? "事实详情" : journal ? "每日记录详情" : "情景详情";

  async function mutate(key: string, run: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(key);
    try {
      await run();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(null);
    }
  }

  async function save(): Promise<void> {
    await mutate("save", async () => {
      if (fact) {
        await api.updateBotFactFields(botId, fact.id, {
          ...(body.trim() !== fact.body ? { body: body.trim() } : {}),
          ...(categoryId !== (fact.categoryId ?? UNCATEGORIZED) ? { categoryId } : {}),
        });
      } else if (episode) {
        await api.updateBotEpisode(
          botId,
          episode.id,
          journal
            ? { title, text: body, date, ...(categoryId !== item.categoryId ? { categoryId } : {}) }
            : {
                title,
                summary,
                body,
                ...(categoryId !== item.categoryId ? { categoryId } : {}),
              },
        );
      }
      onChanged("已保存");
    });
  }

  async function toggleLock(): Promise<void> {
    await mutate("lock", async () => {
      if (fact) await api.updateBotFactFields(botId, fact.id, { locked: !locked });
      else if (episode) await api.updateBotEpisode(botId, episode.id, { locked: !locked });
      onChanged(locked ? "已解锁，可交给自动整理" : "已锁定，自动整理不会改写");
    });
  }

  async function archive(): Promise<void> {
    if (!window.confirm(fact ? "遗忘这条记忆？可在变更记录或已遗忘区恢复。" : "归档这条记录？可在变更记录或已归档区恢复。")) return;
    await mutate("archive", async () => {
      if (fact) await api.forgetBotFact(botId, fact.id);
      else if (episode) await api.archiveBotEpisode(botId, episode.id);
      onChanged(fact ? "已遗忘" : "已归档");
    });
  }

  async function copyLink(): Promise<void> {
    const tabKey = fact ? "library" : "timeline";
    const url = window.location.origin + window.location.pathname + "#?p=memory&a=" + tabKey + "&f=" + encodeURIComponent(item.id);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      onError(new Error("复制失败，请手动复制地址"));
    }
  }

  return (
    <DialogShell
      title={titleText}
      subtitle={item.title}
      onClose={onClose}
      wide
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {!journal ? (
            <button type="button" onClick={() => void toggleLock()} disabled={busy !== null} className="mr-auto h-8 rounded-lg px-2.5 text-[12px] text-zinc-600 hover:bg-black/[0.04] disabled:opacity-40">
              <LockIcon size={11} className="mr-1 inline" />
              {locked ? "解锁（允许自动整理）" : "锁定（保护内容）"}
            </button>
          ) : null}
          <button type="button" onClick={() => void archive()} disabled={busy !== null} className="h-8 rounded-lg px-2.5 text-[12px] text-rose-600 hover:bg-rose-500/10 disabled:opacity-40">
            {fact ? "遗忘" : "归档"}
          </button>
          <button type="button" onClick={onClose} className="h-8 rounded-lg border border-black/[0.08] px-3 text-[12px] text-zinc-600 hover:bg-zinc-50">
            关闭
          </button>
          <button type="button" onClick={() => void save()} disabled={busy !== null} className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40">
            <CheckIcon size={11} />
            {busy === "save" ? "保存中…" : "保存"}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-zinc-500">
          <span className="rounded-full bg-black/[0.04] px-2 py-0.5">{KIND_LABEL[item.kind] ?? item.kind}</span>
          <select
            value={categoryId}
            onChange={(event) => setCategoryId(event.target.value)}
            aria-label="详情分类"
            className="h-7 rounded-md border border-black/[0.08] bg-white px-1.5 text-[11.5px] focus:outline-none"
          >
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
          <span>{shortDateTime(item.occurredAt)}</span>
          <button type="button" onClick={() => void copyLink()} className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-zinc-500 hover:bg-black/[0.04]">
            {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
            {copied ? "已复制链接" : "复制链接"}
          </button>
        </div>

        {journal ? (
          <div className="grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)]">
            <label className="block text-[11.5px] text-zinc-500">
              日期
              <input type="date" value={date} onChange={(event) => setDate(event.target.value)} className="mt-1 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none" />
            </label>
            <label className="block text-[11.5px] text-zinc-500">
              标题
              <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={80} className="mt-1 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none" />
            </label>
          </div>
        ) : episode ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-[11.5px] text-zinc-500">
              标题
              <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} className="mt-1 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none" />
            </label>
            <label className="block text-[11.5px] text-zinc-500">
              一句话摘要
              <input value={summary} onChange={(event) => setSummary(event.target.value)} maxLength={400} className="mt-1 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none" />
            </label>
          </div>
        ) : null}

        <label className="block text-[11.5px] text-zinc-500">
          {journal ? "正文" : fact ? "内容" : "详情"}
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={6}
            maxLength={fact ? 800 : 2000}
            className="mt-1 w-full resize-y rounded-lg border border-black/[0.08] bg-white px-2.5 py-2 text-[12.5px] leading-5 text-zinc-800 focus:outline-none"
          />
        </label>

        <div>
          <div className="text-[12px] font-medium text-zinc-700">来源回合</div>
          {item.sources.length === 0 ? (
            <p className="mt-1 text-[11.5px] text-zinc-400">这条记忆没有可跳转的对话来源（可能来自手动添加、每日记录或旧数据）。</p>
          ) : (
            <div className="mt-1 space-y-1">
              {item.sources.map((source) => (
                <button
                  key={source.turnId}
                  type="button"
                  onClick={() => onSource(source.turnId)}
                  className="flex w-full items-start gap-2 rounded-lg bg-black/[0.03] px-2.5 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.06]"
                >
                  <span className="mt-0.5 shrink-0 rounded bg-white px-1.5 py-px text-[11px] text-zinc-500">{shortDateTime(source.createdAt)}</span>
                  <span className="min-w-0 flex-1 truncate">{source.excerpt || "查看原对话"}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {versions.length > 1 ? (
          <div>
            <div className="text-[12px] font-medium text-zinc-700">版本</div>
            <div className="mt-1 space-y-1">
              {versions.map((version) => (
                <div key={version.id} className="flex items-start gap-2 rounded-lg bg-black/[0.025] px-2.5 py-1.5 text-[11.5px]">
                  <span className={"shrink-0 " + (version.status === "active" ? "text-emerald-600" : "text-zinc-400")}>
                    {version.status === "active" ? "当前" : "历史"}
                  </span>
                  <span className="min-w-0 flex-1 text-zinc-600">{version.body}</span>
                  <span className="shrink-0 text-zinc-400">{shortDateTime(version.createdAt)}</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div>
          <div className="text-[12px] font-medium text-zinc-700">相关变更</div>
          {history.length === 0 ? (
            <p className="mt-1 text-[11.5px] text-zinc-400">还没有这条记忆的变更记录。</p>
          ) : (
            <div className="mt-1 space-y-1">
              {history.slice(0, 8).map((row) => (
                <div key={row.id} className="rounded-lg bg-black/[0.025] px-2.5 py-1.5 text-[11.5px] text-zinc-600">
                  <span className={"mr-1.5 " + (row.undone ? "text-zinc-400 line-through" : "text-zinc-800")}>{row.summary}</span>
                  <span className="text-zinc-400">{ACTOR_LABEL[row.actor]} · {shortDateTime(row.at)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </DialogShell>
  );
}

function CategoryManagerDialog({
  botId,
  categories,
  onClose,
  onReload,
  onError,
}: {
  botId: string;
  categories: readonly MemoryCategoryView[];
  onClose: () => void;
  onReload: () => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [draft, setDraft] = useState<MemoryCategoryView[]>(() => categories.map((category) => ({ ...category })));
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(UNCATEGORIZED);
  const dragIndex = useRef<number | null>(null);

  function update(index: number, patch: Partial<MemoryCategoryView>): void {
    setDraft((current) => current.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)));
  }

  function move(from: number, to: number): void {
    setDraft((current) => {
      if (to < 0 || to >= current.length) return current;
      const next = [...current];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next.map((entry, index) => ({ ...entry, order: index }));
    });
  }

  async function save(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await api.saveMemoryCategories(
        botId,
        draft.filter((category) => category.id !== UNCATEGORIZED).map((category, index) => ({ ...category, order: index })),
      );
      await onReload();
      onClose();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  }

  async function remove(category: MemoryCategoryView): Promise<void> {
    if (busy) return;
    const target = categories.find((entry) => entry.id === deleteTarget && entry.id !== category.id) ?? categories.find((entry) => entry.id === UNCATEGORIZED);
    if (!window.confirm(`删除分类「${category.name}」？其下记忆将移动到「${target?.name ?? "未分类"}」，可在变更记录中撤销。`)) return;
    setBusy(true);
    try {
      const result = await api.deleteMemoryCategory(botId, category.id, target?.id);
      setDraft(result.categories.map((entry) => ({ ...entry })));
      await onReload();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogShell
      title="管理记忆分类"
      subtitle="拖动或使用上下按钮调整顺序；删除分类时会把记忆移动到所选分类"
      onClose={onClose}
      wide
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="h-8 rounded-lg border border-black/[0.08] px-3 text-[12px] text-zinc-600 hover:bg-zinc-50">
            取消
          </button>
          <button type="button" onClick={() => void save()} disabled={busy} className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40">
            <CheckIcon size={11} />
            {busy ? "保存中…" : "保存分类"}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-zinc-500">
          <button
            type="button"
            onClick={() => {
              const index = Math.max(0, draft.findIndex((entry) => entry.id === UNCATEGORIZED));
              const next = [...draft];
              next.splice(index, 0, {
                id: "cat-" + Math.random().toString(36).slice(2, 10),
                name: "新分类",
                color: CATEGORY_COLORS[draft.length % CATEGORY_COLORS.length]!,
                order: index,
              });
              setDraft(next.map((entry, at) => ({ ...entry, order: at })));
            }}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-50"
          >
            <PlusIcon size={11} />
            新增分类
          </button>
          <span className="ml-auto">删除后移动到</span>
          <select value={deleteTarget} onChange={(event) => setDeleteTarget(event.target.value)} className="h-8 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-600 focus:outline-none">
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          {draft.map((category, index) => {
            const fixed = category.id === UNCATEGORIZED;
            return (
              <div
                key={category.id}
                draggable={!fixed}
                onDragStart={() => {
                  dragIndex.current = index;
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={() => {
                  if (dragIndex.current !== null) move(dragIndex.current, index);
                  dragIndex.current = null;
                }}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-black/[0.025] px-2.5 py-2"
              >
                <span className="cursor-grab select-none text-zinc-300" aria-hidden>
                  ⠿
                </span>
                <span className="flex items-center gap-1">
                  {CATEGORY_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      aria-label={"颜色 " + color}
                      disabled={fixed}
                      onClick={() => update(index, { color })}
                      className={"h-3.5 w-3.5 rounded-full transition " + (category.color === color ? "ring-2 ring-zinc-900 ring-offset-1" : "opacity-60 hover:opacity-100")}
                      style={{ backgroundColor: color }}
                    />
                  ))}
                </span>
                <input
                  value={category.name}
                  onChange={(event) => update(index, { name: event.target.value.slice(0, 24) })}
                  disabled={fixed}
                  aria-label="分类名称"
                  className="h-8 w-32 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-800 focus:outline-none disabled:opacity-60"
                />
                <input
                  value={category.description ?? ""}
                  onChange={(event) => update(index, { description: event.target.value.slice(0, 120) })}
                  disabled={fixed}
                  placeholder="分类说明（可选）"
                  aria-label="分类说明"
                  className="h-8 min-w-[150px] flex-1 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-700 focus:outline-none disabled:opacity-60"
                />
                <span className="flex items-center gap-0.5">
                  <button type="button" disabled={index === 0} onClick={() => move(index, index - 1)} aria-label="上移分类" className="h-7 w-7 rounded-md text-zinc-500 hover:bg-black/[0.05] disabled:opacity-30">
                    ↑
                  </button>
                  <button type="button" disabled={index === draft.length - 1} onClick={() => move(index, index + 1)} aria-label="下移分类" className="h-7 w-7 rounded-md text-zinc-500 hover:bg-black/[0.05] disabled:opacity-30">
                    ↓
                  </button>
                  {!fixed ? (
                    <button type="button" disabled={busy} onClick={() => void remove(category)} aria-label={"删除分类 " + category.name} className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40">
                      <TrashIcon size={12} />
                    </button>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </DialogShell>
  );
}

function TidySettingsDialog({
  botId,
  tidy,
  onClose,
  onSaved,
  onRun,
  onError,
}: {
  botId: string;
  tidy: MemoryTidyView | null;
  onClose: () => void;
  onSaved: (view: MemoryTidyView) => Promise<void>;
  onRun: (includeLegacy: boolean) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [enabled, setEnabled] = useState(tidy?.config.enabled ?? true);
  const [model, setModel] = useState(tidy?.config.model ?? "");
  const [callBudget, setCallBudget] = useState(String(tidy?.config.callBudget ?? 4));
  const [tokenBudget, setTokenBudget] = useState(String(tidy?.config.tokenBudget ?? 60_000));
  const [models, setModels] = useState<string[]>([]);
  const [includeLegacy, setIncludeLegacy] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .botSettings(botId)
      .then((view) => {
        if (!cancelled) setModels(view.models ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [botId]);

  async function save(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const view = await api.updateMemoryTidyConfig(botId, {
        enabled,
        model,
        callBudget: Number(callBudget) || 4,
        tokenBudget: Number(tokenBudget) || 60_000,
      });
      await onSaved(view);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogShell
      title="自学习 · 夜间记忆维护"
      subtitle={tidy?.lastRunAt ? "上次整理 " + shortDateTime(tidy.lastRunAt) + "：" + summaryText(tidy.lastSummary) : "尚未整理"}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="h-8 rounded-lg border border-black/[0.08] px-3 text-[12px] text-zinc-600 hover:bg-zinc-50">
            取消
          </button>
          <button type="button" onClick={() => void save()} disabled={busy} className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40">
            <CheckIcon size={11} />
            {busy ? "保存中…" : "保存设置"}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <label className="flex items-center justify-between gap-3 rounded-xl bg-black/[0.025] px-3 py-2.5">
          <span>
            <span className="block text-[12.5px] text-zinc-800">启用夜间记忆维护</span>
            <span className="mt-0.5 block text-[11.5px] text-zinc-500">由自学习在每晚 {tidy?.config.hour ?? 3}:00 左右分批整理当天待处理回合，直到预算用完；关闭后仍可手动「立即整理」。</span>
          </span>
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} className="h-4 w-4 accent-zinc-900" />
        </label>
        <label className="block text-[11.5px] text-zinc-500">
          整理模型
          <select value={model} onChange={(event) => setModel(event.target.value)} className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-800 focus:outline-none">
            <option value="">跟随 Bot 当前模型</option>
            {model && !models.includes(model) ? <option value={model}>{model}</option> : null}
            {models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[11.5px] text-zinc-500">
            每日调用上限
            <input type="number" min={1} max={100} value={callBudget} onChange={(event) => setCallBudget(event.target.value)} className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-right text-[12px] tabular-nums focus:outline-none" />
          </label>
          <label className="block text-[11.5px] text-zinc-500">
            每日 token 上限
            <input type="number" min={1000} step={1000} value={tokenBudget} onChange={(event) => setTokenBudget(event.target.value)} className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-right text-[12px] tabular-nums focus:outline-none" />
          </label>
        </div>
        {tidy ? (
          <p className="text-[11.5px] text-zinc-400">
            今日已用 {tidy.todayCalls} 次 / {tidy.todayTokens.toLocaleString("zh-CN")} token；自动整理与手动整理共用预算。
          </p>
        ) : null}
        <div className="rounded-xl bg-black/[0.025] px-3 py-2.5">
          <label className="flex items-start gap-2 text-[12px] text-zinc-700">
            <input type="checkbox" checked={includeLegacy} onChange={(event) => setIncludeLegacy(event.target.checked)} className="mt-0.5 h-3.5 w-3.5 accent-zinc-900" />
            <span>
              同时整理历史原始记录
              <span className="mt-0.5 block text-[11.5px] text-zinc-500">升级前的旧情景默认不会被自动整理，勾选后随本次手动整理一起归纳。</span>
            </span>
          </label>
          <button
            type="button"
            onClick={() => void onRun(includeLegacy)}
            className="mt-2 flex h-8 items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-700 hover:bg-zinc-50"
          >
            <PlayIcon size={11} />
            立即整理
          </button>
        </div>
      </div>
    </DialogShell>
  );
}
