import type { BotSummary, Matter } from "@hl/contracts";
import { Badge, Button, Card } from "../../ui/kit/index.ts";
import {
  STATUS_LABEL,
  STATUS_TONE,
  botLabel,
  formatDateTime,
  formatRelativeTime,
  isDue,
} from "./helpers.ts";

export function MatterCard({
  matter,
  bots,
  onOpen,
  onWake,
  busy = false,
}: {
  matter: Matter;
  bots: BotSummary[];
  onOpen: () => void;
  onWake?: () => void;
  busy?: boolean;
}) {
  const due = isDue(matter);
  const closed = matter.status === "done" || matter.status === "canceled";
  return (
    <Card className="p-3.5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-[var(--text-3)]">#{matter.number}</span>
            <button
              type="button"
              onClick={onOpen}
              className="min-w-0 max-w-full truncate text-left text-[13px] font-semibold text-[var(--text-1)] hover:underline"
            >
              {matter.title}
            </button>
            <Badge tone={STATUS_TONE[matter.status]}>{STATUS_LABEL[matter.status]}</Badge>
            {due && !closed ? <Badge tone="warning">该跟进了</Badge> : null}
            {matter.staleDays ? <Badge tone="neutral">停滞 {matter.staleDays} 天</Badge> : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--text-3)]">
            <span>
              {matter.assignee.kind === "owner" ? "我在跟进" : botLabel(bots, matter.assignee.botId)}
            </span>
            <span>·</span>
            <span>
              {matter.status === "waiting" && matter.wait
                ? `在等：${matter.wait.reason}`
                : `最近进展 ${formatRelativeTime(matter.lastActivityAt)}`}
            </span>
            {matter.followUpAt ? <span>· 下次跟进 {formatDateTime(matter.followUpAt)}</span> : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {onWake && !closed ? (
            <Button
              size="sm"
              variant="secondary"
              loading={busy}
              disabled={busy || matter.assignee.kind === "owner"}
              onClick={onWake}
              title={matter.assignee.kind === "owner" ? "这件事由你自己跟进" : "让负责助理继续处理"}
            >
              问一下
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onOpen}>
            详情
          </Button>
        </div>
      </div>
    </Card>
  );
}
