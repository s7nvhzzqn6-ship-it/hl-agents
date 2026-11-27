import { useCallback, useEffect, useState } from "react";
import type { EpisodeView, FactView } from "@hl/protocol";
import { api } from "../core/index.ts";
import { CheckIcon, SparkleIcon, TrashIcon, XIcon } from "./icons.tsx";

function formatDate(value: string, withTime = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

function volatilityLabel(value: FactView["volatility"]): string {
  return value === "persistent" ? "持久" : "可变";
}

/**
 * 长期记忆面板：生效事实可编辑/遗忘，已撤销条目可审计，情景时间线可回看。
 * 数据与主对话注入同源（facts.jsonl / episodes.jsonl）。
 */
export function MemoryPanel({
  botId,
  onError,
}: {
  botId: string;
  onError: (message: string | null) => void;
}) {
  const [facts, setFacts] = useState<FactView[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [episodes, setEpisodes] = useState<EpisodeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [showSuperseded, setShowSuperseded] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [factsView, episodesView] = await Promise.all([
        api.botMemoryFacts(botId),
        api.botMemoryEpisodes(botId, 30),
      ]);
      setFacts(factsView.facts);
      setPendingCount(factsView.pendingCount);
      setEpisodes(episodesView.episodes);
      onError(null);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [botId, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  function apply(view: { facts: FactView[]; pendingCount: number }): void {
    setFacts(view.facts);
    setPendingCount(view.pendingCount);
  }

  async function save(factId: string): Promise<void> {
    const body = draft.trim();
    if (!body || busyId) return;
    setBusyId(factId);
    try {
      apply(await api.updateBotFact(botId, factId, body));
      setEditingId(null);
      setDraft("");
      onError(null);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  }

  async function forget(factId: string): Promise<void> {
    if (busyId) return;
    if (!window.confirm("遗忘这条记忆？旧版本仍会保留在审计记录里。")) return;
    setBusyId(factId);
    try {
      apply(await api.forgetBotFact(botId, factId));
      onError(null);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  }

  const active = facts.filter((fact) => fact.status === "active");
  const superseded = facts.filter((fact) => fact.status === "superseded");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          { label: "生效事实", value: active.length },
          { label: "已撤销", value: superseded.length },
          { label: "待整合", value: pendingCount },
          { label: "情景事件", value: episodes.length },
        ].map((item) => (
          <div key={item.label} className="rounded-xl bg-black/[0.03] px-3 py-2.5">
            <div className="text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-500">
              {item.label}
            </div>
            <div className="mt-1 text-[18px] font-semibold tabular-nums text-zinc-900">
              {item.value}
            </div>
          </div>
        ))}
      </div>

      {pendingCount > 0 ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/[0.08] px-3 py-2 text-[12px] text-amber-800">
          <SparkleIcon size={13} />
          有 {pendingCount} 条记忆正在后台整合，稍后刷新即可看到。
        </div>
      ) : null}

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-medium text-zinc-900">生效事实</div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              助手回答时会注入这些事实；已撤销的不会再用。
            </div>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>

        {active.length === 0 ? (
          <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-8 text-center text-[12px] text-zinc-500">
            还没有长期事实。对助手说「记住……」即可写入。
          </p>
        ) : (
          <div className="mt-3 space-y-2">
            {active.map((fact) => (
              <div
                key={fact.id}
                className="rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.05]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded-md bg-black/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-zinc-700">
                    {fact.key}
                  </code>
                  <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-[10px] text-zinc-500">
                    {volatilityLabel(fact.volatility)}
                  </span>
                  <span className="text-[10.5px] text-zinc-400">
                    {formatDate(fact.validFrom ?? fact.observedAt)} 起
                  </span>
                  <span className="ml-auto flex items-center gap-1">
                    {editingId === fact.id ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void save(fact.id)}
                          disabled={busyId === fact.id || !draft.trim()}
                          className="flex h-7 items-center gap-1 rounded-md bg-zinc-900 px-2 text-[11px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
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
                          className="flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-zinc-500 transition hover:bg-black/[0.05]"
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
                          className="h-7 rounded-md px-2 text-[11px] text-zinc-600 transition hover:bg-black/[0.05]"
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => void forget(fact.id)}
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

                <div className="mt-1 text-[10.5px] text-zinc-400">
                  来源 {fact.source === "user_explicit" ? "用户明确" : fact.source} · 更新{" "}
                  {formatDate(fact.updatedAt, true)}
                </div>
              </div>
            ))}
          </div>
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
              已撤销 {superseded.length} 条
            </span>
            <span className="text-[11px] text-zinc-500">{showSuperseded ? "收起" : "展开"}</span>
          </button>
          {showSuperseded ? (
            <div className="mt-2 space-y-1.5">
              {superseded.map((fact) => (
                <div key={fact.id} className="rounded-lg bg-black/[0.03] px-3 py-2">
                  <div className="flex items-center gap-2">
                    <code className="font-mono text-[11px] text-zinc-500 line-through">
                      {fact.key}
                    </code>
                    <span className="ml-auto text-[10px] text-zinc-400">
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

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">情景时间线</div>
        <div className="mt-0.5 text-[11px] text-zinc-500">
          最近 30 条带时间戳的经历，供助手回答「什么时候」「先后顺序」。
        </div>
        {episodes.length === 0 ? (
          <p className="mt-3 rounded-xl bg-black/[0.03] px-4 py-8 text-center text-[12px] text-zinc-500">
            还没有情景记录。
          </p>
        ) : (
          <ol className="mt-3 space-y-2">
            {episodes.map((episode) => (
              <li key={episode.id} className="flex gap-2.5">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-zinc-400">
                    <span>{formatDate(episode.occurredAt, true)}</span>
                    {episode.topic ? (
                      <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-zinc-500">
                        {episode.topic}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 truncate text-[12.5px] text-zinc-700">{episode.body}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
