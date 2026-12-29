import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BotSummary, InboxEntryView, TodayView } from "@hl/contracts";
import { Inbox } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api } from "../../core/index.ts";
import { Button, Card, EmptyState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { INBOX_SOURCE_LABEL, InboxEntryModal } from "../routines/inbox-entry-modal.tsx";
import { botLabel, errorMessage, formatRelativeTime } from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

export function NoticesTab({
  view,
  bots,
}: {
  view: TodayView;
  bots: BotSummary[];
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const openEntry = (entry: InboxEntryView) => {
    setSelectedId(entry.id);
    if (entry.read) return;
    void api
      .markInboxRead({ id: entry.id })
      .then(() => invalidateToday(queryClient))
      .catch((error) => toast.error(errorMessage(error)));
  };

  const markRead = async (key: string, input: { id?: string }) => {
    if (busy) return;
    setBusy(key);
    try {
      await api.markInboxRead(input);
      if (input.id) toast.success("已标记为已读");
      else toast.success("已全部标记为已读");
      await invalidateToday(queryClient);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const notifications = view.notifications;
  const selectedEntry = selectedId
    ? notifications.find((entry) => entry.id === selectedId)
    : undefined;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-[var(--text-3)]">
          {view.counts.unreadNotices > 0
            ? `${view.counts.unreadNotices} 条未读`
            : "暂无未读通知"}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="secondary"
            loading={busy === "all"}
            disabled={busy !== null || view.counts.unreadNotices === 0}
            onClick={() => void markRead("all", {})}
          >
            全部标为已读
          </Button>
          <Button size="xs" variant="ghost" onClick={() => navigate("/inbox")}>
            打开完整收件箱
          </Button>
        </div>
      </div>

      {notifications.length === 0 ? (
        <EmptyState
          icon={<Inbox size={20} />}
          title="还没有通知"
          description="后台结果无法写回对话、或需要提醒的消息会出现在这里。"
        />
      ) : (
        <div className="space-y-2">
          {notifications.map((entry) => (
            <Card
              key={entry.id}
              className={
                entry.read
                  ? "px-3 py-2.5"
                  : "border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface-1))] px-3 py-2.5"
              }
            >
              <div className="flex items-start gap-3">
                <div
                  className={
                    "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full " +
                    (entry.read ? "bg-transparent" : "bg-[var(--accent)]")
                  }
                  aria-label={entry.read ? undefined : "未读"}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                    <span className="font-medium text-[var(--text-2)]">
                      {entry.sourceName || entry.botName || botLabel(bots, entry.botId)}
                    </span>
                    {entry.sourceType ? (
                      <span>{INBOX_SOURCE_LABEL[entry.sourceType]}</span>
                    ) : null}
                    <span>{formatRelativeTime(entry.createdAt)}</span>
                  </div>
                  <div className="mt-0.5 break-words text-[12.5px] font-medium text-[var(--text-1)]">
                    {entry.title}
                  </div>
                  {entry.detail ? (
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                      {entry.detail}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => openEntry(entry)}
                  >
                    查看
                  </Button>
                  {!entry.read ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      loading={busy === entry.id}
                      disabled={busy !== null}
                      onClick={() => void markRead(entry.id, { id: entry.id })}
                    >
                      已读
                    </Button>
                  ) : null}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {selectedEntry ? (
        <InboxEntryModal
          entry={selectedEntry}
          botName={botLabel(bots, selectedEntry.botId)}
          onClose={() => setSelectedId(null)}
        />
      ) : null}
    </div>
  );
}
