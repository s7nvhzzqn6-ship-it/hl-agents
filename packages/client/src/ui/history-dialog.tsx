import { useEffect, useState } from "react";
import { delegationBriefOf, type BotAvatarStyle, type ConversationHistoryEntry, type ConversationHistoryView } from "@hl/contracts";
import { api } from "../core/index.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { TurnBlock } from "./app/components.tsx";
import { ClockIcon } from "./icons.tsx";

const PAGE_SIZE = 50;

function formatTime(value: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function titleOf(entry: ConversationHistoryEntry): string {
  const task = entry.turn?.forwardedTask?.trim();
  const display = entry.turn?.displayInput?.trim();
  const line = (display || task || (entry.user.content.split(/\r?\n/)[0] ?? "")).trim() || "（无文字）";
  return line.length > 60 ? line.slice(0, 60) + "…" : line;
}

/**
 * 会话记录：一个 Bot 只有一条持续会话，这里按时间回看 log.jsonl 里的全部 Turn。
 * 上下文压缩只影响注入模型的记忆，不会删除这些记录。
 */
export function HistoryDialog({
  open,
  botId,
  botName,
  botAvatar,
  focusTurnId,
  onClose,
}: {
  open: boolean;
  botId: string;
  botName: string;
  botAvatar?: BotAvatarStyle;
  /** 从搜索结果定位到某一轮 */
  focusTurnId?: string | null;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<ConversationHistoryEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setState("loading");
    setError(null);
    setEntries([]);
    setSelectedId(null);
    setHasMore(false);
    setNextBefore(undefined);

    void (async () => {
      try {
        const collected: ConversationHistoryEntry[] = [];
        let cursor: number | undefined;
        let more = true;
        let found = false;
        // 从搜索结果进来时，目标可能不在第一页，最多向前找 6 页
        for (let page = 0; page < (focusTurnId ? 6 : 1) && more; page += 1) {
          const view: ConversationHistoryView = await api.conversationHistory(
            botId,
            PAGE_SIZE,
            cursor,
          );
          if (cancelled) return;
          collected.push(...view.entries);
          if (focusTurnId && collected.some((entry) => entry.turnId === focusTurnId)) {
            found = true;
          }
          more = view.hasMore && (!found || !focusTurnId);
          cursor = view.nextBefore;
        }
        if (cancelled) return;
        setEntries(collected);
        setSelectedId(found ? focusTurnId! : (collected[0]?.turnId ?? null));
        setHasMore(more);
        setNextBefore(cursor);
        setState("ready");
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : String(caught));
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, botId, focusTurnId]);

  async function loadMore(): Promise<void> {
    if (loadingMore || nextBefore === undefined) return;
    setLoadingMore(true);
    try {
      const view = await api.conversationHistory(botId, PAGE_SIZE, nextBefore);
      setEntries((current) => [...current, ...view.entries]);
      setHasMore(view.hasMore);
      setNextBefore(view.nextBefore);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoadingMore(false);
    }
  }

  if (!open) return null;

  const selected = entries.find((entry) => entry.turnId === selectedId) ?? null;

  return (
    <DialogShell
      title="会话记录"
      subtitle="按时间回看本 Bot 的全部交流；上下文压缩不会删除这里的记录"
      onClose={onClose}
      wide
    >
      <div className="flex h-[min(58dvh,360px)] flex-col gap-3 sm:h-[58vh] sm:min-h-[320px] sm:flex-row" data-testid="history-dialog">
        <div className="thin-scroll flex w-full shrink-0 flex-col gap-1.5 overflow-y-auto rounded-xl bg-black/[0.03] p-1.5 sm:w-56">
          {state === "loading" ? (
            <p className="px-2 py-3 text-[12px] text-zinc-500">加载中…</p>
          ) : null}
          {state === "ready" && entries.length === 0 ? (
            <div className="px-2 py-3">
              <ClockIcon size={16} className="text-zinc-400" />
              <p className="mt-2 text-[12px] leading-relaxed text-zinc-500">
                这个 Bot 还没有交流记录。
              </p>
            </div>
          ) : null}
          {entries.map((entry) => {
            const active = entry.turnId === selectedId;
            return (
              <button
                key={entry.turnId}
                type="button"
                onClick={() => setSelectedId(entry.turnId)}
                className={
                  "hl-virtual-item w-full shrink-0 rounded-lg px-2.5 py-2 text-left transition " +
                  (active ? "bg-white shadow-sm ring-1 ring-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <span
                  className={
                    "block truncate text-[12.5px] " +
                    (active ? "font-medium text-zinc-900" : "text-zinc-700")
                  }
                >
                  {titleOf(entry)}
                </span>
                <span className="mt-0.5 block text-[11.5px] text-zinc-500">
                  {formatTime(entry.startedAt)}
                  {entry.turn ? "" : " · 未完成"}
                </span>
              </button>
            );
          })}
          {hasMore ? (
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadMore()}
              className="shrink-0 rounded-lg bg-black/[0.04] px-2 py-2 text-[11.5px] text-zinc-600 transition hover:bg-black/[0.07] disabled:opacity-50"
            >
              {loadingMore ? "加载中…" : "加载更早的记录"}
            </button>
          ) : null}
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto rounded-xl bg-black/[0.02] p-3">
          {state === "error" ? (
            <p className="p-3 text-[12px] text-rose-600">读取失败：{error}</p>
          ) : null}
          {selected ? (
            selected.turn ? (
              <TurnBlock
                turn={selected.turn}
                botId={botId}
                botName={botName}
                botAvatar={botAvatar}
              />
            ) : (
              <div className="flex flex-col items-end gap-1.5">
                <span className="text-[11.5px] text-zinc-500">
                  {formatTime(selected.startedAt)} · 未完成
                </span>
                <div className="max-w-[85%] whitespace-pre-wrap rounded-[24px] rounded-br-lg bg-black/[0.07] px-4 py-2.5 text-[15px] leading-7 text-zinc-900">
                  {delegationBriefOf({ user: selected.user })?.task ?? selected.user.content}
                </div>
              </div>
            )
          ) : state === "ready" ? (
            <p className="p-3 text-[12px] text-zinc-500">从左侧选择一轮交流。</p>
          ) : null}
        </div>
      </div>

      {error && state !== "error" ? <p className="mt-2 text-[11.5px] text-rose-600">{error}</p> : null}
      <div className="mt-3 border-t border-black/[0.06] pt-3 text-[12px] leading-relaxed text-zinc-500">
        已显示 {entries.length} 轮
        {hasMore ? "，可继续加载更早的记录" : "，这是全部记录"}。这里是只读回放，不会改变当前对话。
      </div>
    </DialogShell>
  );
}
