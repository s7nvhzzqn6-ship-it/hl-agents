import type { ReactNode } from "react";
import type { InboxEntryView, ProactiveSuggestionView } from "@hl/contracts";
import { Badge, Button } from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { formatDateTime } from "./helpers.ts";

export const INBOX_SOURCE_LABEL: Record<NonNullable<InboxEntryView["sourceType"]>, string> = {
  notice: "通知",
  scheduled: "定时任务",
  delegation: "子 Bot 汇报",
  proactive: "主动建议",
  failure: "失败",
  reply: "回复",
  question: "提问",
};

/** 收件箱条目详情弹窗：展示完整正文，不跳转到 Bot 对话。 */
export function InboxEntryModal({
  entry,
  botName,
  suggestion,
  onClose,
  footer,
}: {
  entry: InboxEntryView;
  botName?: string;
  suggestion?: ProactiveSuggestionView;
  onClose: () => void;
  footer?: ReactNode;
}) {
  const sourceLabel = entry.sourceType ? INBOX_SOURCE_LABEL[entry.sourceType] : "通知";
  const sourceName = entry.sourceName || entry.botName || botName || entry.botId;
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={entry.title}
      description={
        <span>
          {sourceName} · {formatDateTime(entry.createdAt)}
        </span>
      }
      size="lg"
      footer={
        footer ?? (
          <Button variant="secondary" size="sm" onClick={onClose}>
            关闭
          </Button>
        )
      }
    >
      <div className="space-y-4" data-testid="inbox-entry-modal">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{sourceLabel}</Badge>
          {entry.taskName ? <Badge tone="outline">任务：{entry.taskName}</Badge> : null}
          {entry.read ? <Badge tone="outline">已读</Badge> : <Badge tone="brand">未读</Badge>}
        </div>
        {suggestion ? (
          <div className="space-y-2">
            <p className="whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--text-1)]">
              {suggestion.detail}
            </p>
            <p className="break-words text-[12px] leading-5 text-[var(--text-3)]">
              理由：{suggestion.reason}
            </p>
          </div>
        ) : entry.detail ? (
          <div className="whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--text-1)]">
            {entry.detail}
          </div>
        ) : (
          <p className="text-[12.5px] text-[var(--text-3)]">这条通知没有更多正文。</p>
        )}
      </div>
    </Modal>
  );
}
