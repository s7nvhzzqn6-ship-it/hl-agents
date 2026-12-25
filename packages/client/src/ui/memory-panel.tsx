import { useCallback, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { EpisodeView, FactView } from "@hl/contracts";
import { api, type MemoryCommit } from "../core/index.ts";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";
import { PageHeader } from "./app/primitives.tsx";
import {
  CheckIcon,
  CopyIcon,
  SparkleIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

type MemorySection = "facts" | "episodes" | "journal" | "memory" | "commits";

const SECTIONS: Array<{ key: MemorySection; label: string }> = [
  { key: "facts", label: "长期事实" },
  { key: "episodes", label: "情景时间线" },
  { key: "journal", label: "每日记录" },
  { key: "memory", label: "MEMORY.md" },
  { key: "commits", label: "提交历史" },
];

function todayLocal(): string {
  const now = new Date();
  const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 10);
}

function splitJournalBody(body: string): { title: string; text: string } {
  const trimmed = body.trim();
  const match = /^\*\*([^\n]+?)\*\*\s*\n+([\s\S]+)$/.exec(trimmed);
  if (match) return { title: match[1]!.trim(), text: match[2]!.trim() };
  return { title: "", text: trimmed };
}

function formatDate(value: string, withTime = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

function volatilityLabel(value: FactView["volatility"]): string {
  return value === "persistent" ? "持久" : "可变";
}

/** 二次进入时先用进程内缓存渲染，避免先空一屏 */
type JournalRecord = {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  createdAt: string;
  date?: string;
};

type MemoryCacheView = {
  facts: FactView[];
  pendingCount: number;
  episodes: EpisodeView[];
  journal: JournalRecord[];
  content: string;
  commits: MemoryCommit[];
};

/**
 * Bot 长期记忆独立页面：MEMORY.md 手写笔记、结构化事实、情景时间线与 Git 提交历史。
 * 与知识库分开：memory 回答“记得什么”，knowledge 回答“会什么”。
 */
export function MemoryPage({
  botId,
  botName,
  onClose,
  onError,
}: {
  botId: string;
  botName: string;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [section, setSection] = useState<MemorySection>("facts");
  const cachedView = readViewCache<MemoryCacheView>("memory:" + botId);
  const [facts, setFacts] = useState<FactView[]>(cachedView?.facts ?? []);
  const [pendingCount, setPendingCount] = useState(cachedView?.pendingCount ?? 0);
  const [episodes, setEpisodes] = useState<EpisodeView[]>(cachedView?.episodes ?? []);
  const [journal, setJournal] = useState<JournalRecord[]>(cachedView?.journal ?? []);
  const [content, setContent] = useState(cachedView?.content ?? "");
  const [commits, setCommits] = useState<MemoryCommit[]>(cachedView?.commits ?? []);
  const [journalDate, setJournalDate] = useState(todayLocal);
  const [journalTitle, setJournalTitle] = useState("");
  const [journalText, setJournalText] = useState("");
  const [journalBusy, setJournalBusy] = useState(false);
  const [diff, setDiff] = useState<{ hash: string; text: string } | null>(null);
  const [loading, setLoading] = useState(cachedView === null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);
  const [memoryWarning, setMemoryWarning] = useState<string | null>(null);
  const [factQuery, setFactQuery] = useState("");
  const [episodeQuery, setEpisodeQuery] = useState("");

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [factsView, episodesView, journalView, memoryContent, commitsView] = await Promise.all([
        api.botMemoryFacts(botId),
        api.botMemoryEpisodes(botId, 50),
        api.botJournal(botId, 100),
        api.botMemoryContent(botId),
        api.botMemoryCommits(botId),
      ]);
      setFacts(factsView.facts);
      setPendingCount(factsView.pendingCount);
      setEpisodes(episodesView.episodes);
      setJournal(journalView.records);
      setContent(memoryContent.content);
      setCommits(commitsView.commits);
      writeViewCache("memory:" + botId, {
        facts: factsView.facts,
        pendingCount: factsView.pendingCount,
        episodes: episodesView.episodes,
        journal: journalView.records,
        content: memoryContent.content,
        commits: commitsView.commits,
      });
    } catch (error) {
      fail(error);
    } finally {
      setLoading(false);
    }
  }, [botId, fail]);

  useEffect(() => {
    setSection("facts");
    setEditingId(null);
    setDiff(null);
    void load();
  }, [botId, load]);

  const active = facts.filter((fact) => fact.status === "active");
  const superseded = facts.filter((fact) => fact.status === "superseded");
  const factTerm = factQuery.trim().toLowerCase();
  const filteredActive = active.filter(
    (fact) => !factTerm || (fact.key + " " + fact.body).toLowerCase().includes(factTerm),
  );
  const episodeTerm = episodeQuery.trim().toLowerCase();
  const filteredEpisodes = episodes.filter(
    (episode) =>
      !episodeTerm ||
      (episode.topic + " " + episode.body).toLowerCase().includes(episodeTerm),
  );
  const journalGroups = (() => {
    const map = new Map<string, JournalRecord[]>();
    for (const record of journal) {
      const date =
        record.date ??
        (record.topic.startsWith("daily:")
          ? record.topic.slice(6)
          : new Date(record.occurredAt).toLocaleDateString("sv-SE"));
      map.set(date, [...(map.get(date) ?? []), record]);
    }
    return [...map.entries()].sort(([a], [b]) => b.localeCompare(a));
  })();

  async function saveJournal(): Promise<void> {
    const text = journalText.trim();
    if (!text || journalBusy) return;
    setJournalBusy(true);
    try {
      await api.recordJournal(botId, {
        text,
        date: journalDate || undefined,
        ...(journalTitle.trim() ? { title: journalTitle.trim() } : {}),
      });
      setJournalTitle("");
      setJournalText("");
      const next = await api.botJournal(botId, 100);
      setJournal(next.records);
    } catch (error) {
      fail(error);
    } finally {
      setJournalBusy(false);
    }
  }

  async function saveFact(factId: string): Promise<void> {
    const body = draft.trim();
    if (!body || busyId) return;
    setBusyId(factId);
    try {
      const next = await api.updateBotFact(botId, factId, body);
      setFacts(next.facts);
      setPendingCount(next.pendingCount);
      setEditingId(null);
      setDraft("");
    } catch (error) {
      fail(error);
    } finally {
      setBusyId(null);
    }
  }

  async function forgetFact(factId: string): Promise<void> {
    if (busyId) return;
    if (!window.confirm("遗忘这条记忆？旧版本仍会保留在审计记录里。")) return;
    setBusyId(factId);
    try {
      const next = await api.forgetBotFact(botId, factId);
      setFacts(next.facts);
      setPendingCount(next.pendingCount);
    } catch (error) {
      fail(error);
    } finally {
      setBusyId(null);
    }
  }

  async function showDiff(hash: string): Promise<void> {
    try {
      const result = await api.botMemoryDiff(botId, hash);
      setDiff({ hash, text: result.diff });
    } catch (error) {
      fail(error);
    }
  }

  function startMemoryEdit(): void {
    setMemoryDraft(content);
    setEditingMemory(true);
    setMemoryWarning(null);
  }

  async function saveMemory(): Promise<void> {
    if (savingMemory) return;
    setSavingMemory(true);
    try {
      const next = await api.saveBotMemoryContent(botId, memoryDraft);
      setContent(next.content);
      setMemoryWarning(next.warning ?? null);
      setEditingMemory(false);
      const commitsView = await api.botMemoryCommits(botId);
      setCommits(commitsView.commits);
    } catch (error) {
      fail(error);
    } finally {
      setSavingMemory(false);
    }
  }

  async function copy(key: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      onError("复制失败，请手动选中文本");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-1)]" data-testid="memory-page">
      <PageHeader
        icon={<SparkleIcon size={16} />}
        title="长期记忆"
        subtitle="这个 Bot 记得什么：手写笔记、结构化事实与带时间戳的经历 · 与知识库独立"
        maxWidth="max-w-5xl"
        badges={
          <>
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-2)]">
              {botName}
            </span>
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-3)]">
              待整合 {pendingCount}
            </span>
          </>
        }
        actions={
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40"
          >
            {loading ? "刷新中" : "刷新"}
          </button>
        }
        tabs={SECTIONS.map((item) => ({
          key: item.key,
          label: item.label,
          active: section === item.key,
          onClick: () => setSection(item.key),
          role: "tab" as const,
        }))}
        onClose={onClose}
      />

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">

          {section === "facts" ? (
            <>
              <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-zinc-900">生效事实</div>
                    <div className="mt-0.5 text-[12px] text-zinc-500">
                      助手回答时会注入这些事实；已遗忘的不会再用。
                    </div>
                  </div>
                </div>
                {active.length === 0 ? (
                  <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-8 text-center text-[12px] text-zinc-500">
                    还没有长期事实。对助手说「记住……」即可写入。
                  </p>
                ) : (
                  <>
                    <div className="mt-3 flex items-center gap-2">
                      <input
                        value={factQuery}
                        onChange={(event) => setFactQuery(event.target.value)}
                        placeholder="搜索事实 key 或内容…"
                        aria-label="搜索长期事实"
                        className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] focus:outline-none"
                      />
                      <span className="shrink-0 text-[11.5px] text-zinc-400">
                        {filteredActive.length}/{active.length}
                      </span>
                    </div>
                    {filteredActive.length === 0 ? (
                      <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-6 text-center text-[12px] text-zinc-500">
                        没有匹配的事实
                      </p>
                    ) : null}
                    <div className="mt-3 grid gap-2 lg:grid-cols-2">
                    {filteredActive.map((fact) => (
                      <div
                        key={fact.id}
                        className="rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.05]"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="rounded-md bg-black/[0.04] px-1.5 py-0.5 font-mono text-[12px] text-zinc-700">
                            {fact.key}
                          </code>
                          <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-[11.5px] text-zinc-500">
                            {volatilityLabel(fact.volatility)}
                          </span>
                          <span className="text-[11.5px] text-zinc-400">
                            {formatDate(fact.validFrom ?? fact.observedAt)} 起
                          </span>
                          <span className="ml-auto flex items-center gap-1">
                            {editingId === fact.id ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void saveFact(fact.id)}
                                  disabled={busyId === fact.id || !draft.trim()}
                                  className="flex h-7 items-center gap-1 rounded-md bg-zinc-900 px-2 text-[12px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
                                >
                                  <CheckIcon size={11} />
                                  保存
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(null);
                                    setDraft("");
                                  }}
                                  className="flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-zinc-500 transition hover:bg-black/[0.05]"
                                >
                                  <XIcon size={11} />
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(fact.id);
                                    setDraft(fact.body);
                                  }}
                                  className="h-7 rounded-md px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.05]"
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void forgetFact(fact.id)}
                                  disabled={busyId === fact.id}
                                  aria-label={"遗忘 " + fact.key}
                                  title="遗忘"
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                                >
                                  <TrashIcon size={12} />
                                </button>
                              </>
                            )}
                          </span>
                        </div>
                        {editingId === fact.id ? (
                          <textarea
                            value={draft}
                            onChange={(event) => setDraft(event.target.value)}
                            rows={2}
                            maxLength={800}
                            className="mt-2 w-full resize-none rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[12.5px] leading-5 text-zinc-800 focus:border-black/20 focus:outline-none"
                          />
                        ) : (
                          <p className="mt-1.5 text-[12.5px] leading-5 text-zinc-800">{fact.body}</p>
                        )}
                        <div className="mt-1 text-[11.5px] text-zinc-400">
                          来源 {fact.source === "user_explicit" ? "用户明确" : fact.source} · 更新{" "}
                          {formatDate(fact.updatedAt, true)}
                        </div>
                      </div>
                    ))}
                    </div>
                  </>
                )}
              </section>

              {superseded.length > 0 ? (
                <section className="rounded-2xl bg-black/[0.04] p-4">
                  <button
                    type="button"
                    onClick={() => setShowSuperseded((open) => !open)}
                    className="flex w-full items-center justify-between text-left"
                  >
                    <span className="text-[12px] font-medium text-zinc-700">
                      已遗忘 / 已撤销 {superseded.length} 条
                    </span>
                    <span className="text-[12px] text-zinc-500">{showSuperseded ? "收起" : "展开"}</span>
                  </button>
                  {showSuperseded ? (
                    <div className="mt-2 space-y-1.5">
                      {superseded.map((fact) => (
                        <div key={fact.id} className="rounded-lg bg-black/[0.03] px-3 py-2">
                          <div className="flex items-center gap-2">
                            <code className="font-mono text-[12px] text-zinc-500 line-through">
                              {fact.key}
                            </code>
                            <span className="ml-auto text-[11.5px] text-zinc-400">
                              {fact.validTo ? "至 " + formatDate(fact.validTo, true) : ""}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[12px] text-zinc-500 line-through">{fact.body}</p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}

          {section === "episodes" ? (
            <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
              <div className="text-[13px] font-medium text-zinc-900">情景时间线</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                最近 {episodes.length} 条带时间戳的经历，供助手回答「什么时候」「先后顺序」。
              </div>
              {episodes.length === 0 ? (
                <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-8 text-center text-[12px] text-zinc-500">
                  还没有情景记录。
                </p>
              ) : (
                <>
                <div className="mt-3 flex items-center gap-2">
                  <input
                    value={episodeQuery}
                    onChange={(event) => setEpisodeQuery(event.target.value)}
                    placeholder="搜索情景内容或主题…"
                    aria-label="搜索情景时间线"
                    className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] focus:outline-none"
                  />
                  <span className="shrink-0 text-[11.5px] text-zinc-400">
                    {filteredEpisodes.length}/{episodes.length}
                  </span>
                </div>
                {filteredEpisodes.length === 0 ? (
                  <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-6 text-center text-[12px] text-zinc-500">
                    没有匹配的情景
                  </p>
                ) : null}
                <ol className="mt-3 space-y-2">
                  {filteredEpisodes.map((episode) => (
                    <li key={episode.id} className="flex gap-2.5">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-zinc-400">
                          <span>{formatDate(episode.occurredAt, true)}</span>
                          {episode.topic ? (
                            <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-zinc-500">
                              {episode.topic}
                            </span>
                          ) : null}
                          {episode.evidenceIds.length > 0 ? (
                            <span>{episode.evidenceIds.length} 条证据</span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-[12.5px] leading-5 text-zinc-700">{episode.body}</p>
                      </div>
                    </li>
                  ))}
                </ol>
                </>
              )}
            </section>
          ) : null}

          {section === "journal" ? (
            <>
              <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-medium text-zinc-900">每日记录</div>
                    <div className="mt-0.5 text-[12px] text-zinc-500">
                      助手在对话收尾时可用 daily_record 记下今天发生的事；你也可以在这里手动补一条。
                    </div>
                  </div>
                  <span className="text-[11.5px] text-zinc-400">{journal.length} 条记录</span>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-[150px_minmax(0,1fr)]">
                  <label className="block">
                    <span className="text-[11.5px] text-zinc-500">日期</span>
                    <input
                      type="date"
                      value={journalDate}
                      onChange={(event) => setJournalDate(event.target.value)}
                      aria-label="记录日期"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-800 focus:border-black/20 focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11.5px] text-zinc-500">标题（可选）</span>
                    <input
                      value={journalTitle}
                      onChange={(event) => setJournalTitle(event.target.value)}
                      maxLength={80}
                      placeholder="例如：完成了季度复盘、和朋友吃饭"
                      aria-label="每日记录标题"
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-black/20 focus:outline-none"
                    />
                  </label>
                </div>
                <textarea
                  value={journalText}
                  onChange={(event) => setJournalText(event.target.value)}
                  rows={3}
                  maxLength={1000}
                  placeholder="今天发生了什么、完成了什么、心情如何、有什么待跟进？"
                  aria-label="每日记录正文"
                  className="mt-2 w-full resize-y rounded-lg border border-black/[0.08] bg-white px-2.5 py-2 text-[12.5px] leading-5 text-zinc-800 placeholder:text-zinc-400 focus:border-black/20 focus:outline-none"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-[11.5px] text-zinc-400">同一天可多条；相同内容不会重复记录。</span>
                  <button
                    type="button"
                    onClick={() => void saveJournal()}
                    disabled={journalBusy || !journalText.trim()}
                    className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    <CheckIcon size={11} />
                    {journalBusy ? "保存中…" : "记一条"}
                  </button>
                </div>
              </section>

              {journalGroups.length === 0 ? (
                <section className="rounded-2xl bg-black/[0.03] px-4 py-10 text-center">
                  <p className="text-[13px] text-zinc-700">还没有每日记录</p>
                  <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                    对助手说「记一下今天完成了…」，或在上面手动记一条，记录会按日期归在这里。
                  </p>
                </section>
              ) : (
                journalGroups.map(([date, records]) => (
                  <section key={date} className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
                    <div className="flex items-center gap-2 border-b border-black/[0.05] pb-2">
                      <h3 className="text-[13px] font-semibold text-zinc-900">{date}</h3>
                      <span className="text-[11.5px] text-zinc-400">{records.length} 条</span>
                    </div>
                    <ul className="mt-2 space-y-2">
                      {records.map((record) => {
                        const journalBody = splitJournalBody(record.body);
                        return (
                          <li key={record.id} className="rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.05]">
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
                              <span>{formatDate(record.occurredAt, true)}</span>
                              {record.evidenceIds.length > 0 ? <span>证据 {record.evidenceIds.length}</span> : null}
                            </div>
                            {journalBody.title ? (
                              <div className="mt-1 text-[12.5px] font-semibold text-zinc-900">{journalBody.title}</div>
                            ) : null}
                            <p
                              className={
                                "whitespace-pre-wrap text-[12.5px] leading-5 text-zinc-800 " +
                                (journalBody.title ? "mt-0.5" : "mt-1")
                              }
                            >
                              {journalBody.text}
                            </p>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))
              )}
            </>
          ) : null}

          {section === "memory" ? (
            <section className="rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">MEMORY.md</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-zinc-500">
                    手写记忆与结论；自动事实投影块由系统维护，这里只显示手写部分。事实请在「长期事实」里编辑或遗忘。
                  </div>
                  {memoryWarning ? (
                    <p className="mt-1 text-[12px] leading-5 text-amber-700" role="status">
                      {memoryWarning}
                    </p>
                  ) : null}
                </div>
                <span className="rounded-full bg-black/[0.04] px-2 py-1 font-mono text-[12px] text-zinc-600">
                  {editingMemory ? memoryDraft.length : content.length} 字
                </span>
                {editingMemory ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setEditingMemory(false)}
                      className="flex h-8 items-center gap-1 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                    >
                      <XIcon size={11} />
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveMemory()}
                      disabled={savingMemory}
                      className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                    >
                      <CheckIcon size={11} />
                      {savingMemory ? "保存中…" : "保存"}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void copy("memory", content)}
                      className="flex h-8 items-center gap-1 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                    >
                      <CopyIcon size={11} />
                      {copied === "memory" ? "已复制" : "复制"}
                    </button>
                    <button
                      type="button"
                      onClick={startMemoryEdit}
                      className="h-8 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                    >
                      编辑
                    </button>
                  </>
                )}
              </div>
              {editingMemory ? (
                <div className="p-3 sm:p-4">
                  <textarea
                    value={memoryDraft}
                    onChange={(event) => setMemoryDraft(event.target.value)}
                    aria-label="MEMORY.md 正文"
                    placeholder={"# 核心记忆\n\n## 手写笔记\n\n- …"}
                    className="thin-scroll min-h-[260px] w-full resize-y rounded-lg border border-black/[0.1] bg-[#fcfcfc] px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-800 focus:border-black/20 focus:outline-none"
                  />
                  <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                    自动事实投影块由系统维护：这里看不到它，保存时也不会覆盖它。事实本身请到「长期事实」里改。
                  </p>
                </div>
              ) : (
                <>
                  <pre className="thin-scroll max-h-[46dvh] min-h-[220px] overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[11.5px] leading-5 text-zinc-700">
                    {content || "# 核心记忆\n\n（空）"}
                  </pre>
                  <div className="border-t border-black/[0.06] px-4 py-3">
                    <div className="mb-1 text-[12px] text-zinc-500">渲染预览</div>
                    <div className="markdown markdown-doc rounded-lg bg-[#fcfcfc] px-3 py-2">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content || "_空_"}</ReactMarkdown>
                    </div>
                  </div>
                </>
              )}
            </section>
          ) : null}

          {section === "commits" ? (
            <section className="rounded-2xl bg-black/[0.04] p-3 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-zinc-900">MEMORY.md 提交历史</div>
                  <div className="mt-0.5 text-[12px] text-zinc-500">
                    手写记忆与自动投影的变更记录 · 共 {commits.length} 次
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void load()}
                  className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                >
                  刷新
                </button>
              </div>

              {loading ? (
                <p className="mt-3 rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
                  正在加载提交记录…
                </p>
              ) : commits.length === 0 ? (
                <div className="mt-3 rounded-xl bg-black/[0.03] px-4 py-10 text-center">
                  <p className="text-[13px] text-zinc-700">还没有记忆提交</p>
                  <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                    Bot 在对话中更新 MEMORY.md 后，每个 Turn 会自动留下一条记录。
                  </p>
                </div>
              ) : (
                <div className="mt-3 grid gap-3 lg:grid-cols-[280px_minmax(0,1fr)]">
                  <div className="thin-scroll max-h-[440px] space-y-0.5 overflow-y-auto rounded-xl bg-white p-1.5">
                    {commits.map((commit, index) => {
                      const selected = diff?.hash === commit.hash;
                      return (
                        <button
                          key={commit.hash}
                          type="button"
                          onClick={() => {
                            if (selected) {
                              setDiff(null);
                              return;
                            }
                            void showDiff(commit.hash);
                          }}
                          className={
                            "relative flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition " +
                            (selected
                              ? "bg-black/[0.06] ring-1 ring-black/[0.06]"
                              : "hover:bg-black/[0.04]")
                          }
                        >
                          <span
                            className={
                              "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full " +
                              (selected ? "bg-zinc-900" : "bg-black/25")
                            }
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-900">
                                {commit.subject}
                              </span>
                              {index === 0 ? (
                                <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[9px] text-zinc-500">
                                  最新
                                </span>
                              ) : null}
                            </span>
                            <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[11.5px] text-zinc-500">
                              <span>{commit.hash.slice(0, 7)}</span>
                              <span>·</span>
                              <span>{new Date(commit.date).toLocaleString()}</span>
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <section className="flex min-h-[240px] flex-col overflow-hidden rounded-xl bg-white">
                    {diff ? (
                      <>
                        <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-3 py-2">
                          <span className="font-mono text-[12px] text-zinc-600">
                            {diff.hash.slice(0, 7)}
                          </span>
                          <span className="text-[12px] text-zinc-500">
                            {(() => {
                              const commit = commits.find((entry) => entry.hash === diff.hash);
                              return commit ? new Date(commit.date).toLocaleString() : "";
                            })()}
                          </span>
                          <button
                            type="button"
                            onClick={() => void copy("diff", diff.text)}
                            className="ml-auto flex h-7 items-center gap-1 rounded-lg border border-black/10 px-2 text-[11.5px] text-zinc-600 transition hover:bg-black/[0.04]"
                          >
                            <CopyIcon size={10} />
                            {copied === "diff" ? "已复制" : "复制"}
                          </button>
                        </div>
                        <pre className="thin-scroll max-h-[400px] flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-600">
                          {diff.text}
                        </pre>
                      </>
                    ) : (
                      <div className="flex flex-1 items-center justify-center px-4 text-center text-[12px] text-zinc-500">
                        选择左侧一次提交，查看当次记忆变化
                      </div>
                    )}
                  </section>
                </div>
              )}
            </section>
          ) : null}
          <details className="shrink-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/40 px-3.5 py-2.5 text-[12px] text-[var(--text-3)]">
            <summary className="cursor-pointer list-none font-medium text-[var(--text-2)]">
              记忆怎么工作
              <span className="ml-2 font-normal text-[var(--text-3)]">MEMORY.md 给人读，facts 注入上下文，episodes 回答“什么时候”</span>
            </summary>
            <div className="mt-2.5 grid gap-2 border-t border-[var(--hairline)] pt-2.5 sm:grid-cols-2 xl:grid-cols-4">
              {[
                { title: "MEMORY.md", body: "手写笔记与结论；自动事实块由系统维护，不在手写视图里显示。" },
                { title: "长期事实 facts", body: "按键保存的偏好与约定，直接进入 system prompt，可修改或遗忘。" },
                { title: "情景 episodes", body: "带时间戳的经历，用于回答“什么时候”“先后顺序”。" },
                { title: "会话状态", body: "当前事务与下一步，随会话结束；不会混进长期记忆。" },
              ].map((step) => (
                <div key={step.title} className="min-w-0">
                  <div className="text-[11.5px] font-medium text-[var(--text-2)]">{step.title}</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{step.body}</div>
                </div>
              ))}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
