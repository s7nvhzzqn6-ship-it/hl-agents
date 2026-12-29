import { useEffect, useState } from "react";
import type {
  ConversationHistoryEntry,
  ConversationHistoryView,
} from "@hl/contracts";
import { Clock } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Button, Spinner, cn } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import { AttachmentChip } from "../content/attachment-chip.tsx";
import { TurnItem } from "../turn.tsx";
import { errorMessage, isDelegationShadowTurn } from "../helpers.ts";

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

/** 会话记录：按时间回看 append-only 日志里的全部轮次，只读回放。 */
export function HistoryDialog({
  open,
  botId,
  botName,
  focusTurnId,
  onClose,
}: {
  open: boolean;
  botId: string;
  botName: string;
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
          collected.push(
            ...view.entries.filter(
              (entry) => !entry.turn || !isDelegationShadowTurn(entry.turn),
            ),
          );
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
        setError(errorMessage(caught));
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
      setEntries((current) => [
        ...current,
        ...view.entries.filter((entry) => !entry.turn || !isDelegationShadowTurn(entry.turn)),
      ]);
      setHasMore(view.hasMore);
      setNextBefore(view.nextBefore);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingMore(false);
    }
  }

  if (!open) return null;
  const selected = entries.find((entry) => entry.turnId === selectedId) ?? null;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="会话记录"
      description="按时间回看本 Bot 的全部交流；上下文压缩不会删除这里的记录"
      size="xl"
      footer={
        <>
          <span className="mr-auto text-[12px] text-[var(--text-3)]">
            已显示 {entries.length} 轮
            {hasMore ? "，可继续加载更早的记录" : "，这是全部记录"}。只读回放，不会改变当前对话。
          </span>
          <Button variant="secondary" size="sm" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div
        className="flex h-[min(64dvh,540px)] flex-col gap-3 sm:flex-row"
        data-testid="history-dialog"
      >
        <div className="thin-scroll flex max-h-[36%] w-full shrink-0 flex-col gap-1.5 overflow-y-auto rounded-xl bg-[var(--surface-2)] p-1.5 sm:max-h-none sm:h-full sm:w-56">
          {state === "loading" ? (
            <div className="flex items-center gap-2 px-2 py-3 text-[12px] text-[var(--text-3)]">
              <Spinner size={12} />
              加载中…
            </div>
          ) : null}
          {state === "ready" && entries.length === 0 ? (
            <div className="px-2 py-3">
              <Clock size={16} className="text-[var(--text-3)]" />
              <p className="mt-2 text-[12px] leading-relaxed text-[var(--text-3)]">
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
                className={cn(
                  "w-full shrink-0 rounded-lg px-2.5 py-2 text-left transition",
                  active
                    ? "bg-[var(--surface-1)] shadow-[var(--shadow-1)] ring-1 ring-[var(--hairline)]"
                    : "hover:bg-[var(--surface-1)]/60",
                )}
              >
                <span
                  className={cn(
                    "block truncate text-[12.5px]",
                    active ? "font-medium text-[var(--text-1)]" : "text-[var(--text-2)]",
                  )}
                >
                  {titleOf(entry)}
                </span>
                <span className="mt-0.5 block text-[11px] text-[var(--text-3)]">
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
              className="shrink-0 rounded-lg bg-[var(--surface-1)] px-2 py-2 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-3)] disabled:opacity-50"
            >
              {loadingMore ? "加载中…" : "加载更早的记录"}
            </button>
          ) : null}
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto rounded-xl bg-[var(--surface-2)] p-3">
          {state === "error" ? (
            <p className="p-3 text-[12px] text-[var(--danger)]">读取失败：{error}</p>
          ) : null}
          {selected ? (
            selected.turn ? (
              <TurnItem turn={selected.turn} botId={botId} botName={botName} />
            ) : (
              <div className="flex flex-col items-end gap-1.5">
                <span className="text-[11.5px] text-[var(--text-3)]">
                  {formatTime(selected.startedAt)} · 未完成
                </span>
                <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[var(--surface-1)] px-3.5 py-2.5 text-[13.5px] leading-6 text-[var(--text-1)]">
                  {selected.user.content}
                </div>
                {selected.user.attachments && selected.user.attachments.length > 0 ? (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {selected.user.attachments.map((attachment) => (
                      <AttachmentChip
                        key={attachment.id}
                        botId={botId}
                        attachment={attachment}
                        expanded
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            )
          ) : state === "ready" ? (
            <p className="p-3 text-[12px] text-[var(--text-3)]">从左侧选择一轮交流。</p>
          ) : null}
        </div>
      </div>
      {error && state !== "error" ? (
        <p className="mt-2 text-[11.5px] text-[var(--danger)]">{error}</p>
      ) : null}
    </Modal>
  );
}
