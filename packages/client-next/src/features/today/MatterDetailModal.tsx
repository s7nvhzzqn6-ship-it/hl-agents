import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BotSummary } from "@hl/contracts";
import { Check, Clock, MessageSquare } from "lucide-react";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Textarea,
} from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { AnswerForm, type AnswerMap } from "./AnswerForm.tsx";
import {
  STATUS_LABEL,
  STATUS_TONE,
  actorLabel,
  botLabel,
  errorMessage,
  eventDisplayText,
  formatDateTime,
  fromLocalDateTimeInput,
  toLocalDateTimeInput,
  tomorrowMorning,
} from "./helpers.ts";
import { invalidateToday, useMatterDetail } from "./hooks.ts";

export function MatterDetailModal({
  matterId,
  bots,
  onClose,
}: {
  matterId: string;
  bots: BotSummary[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { detail, matter, events, relatedTurns } = useMatterDetail(matterId);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [followUpValue, setFollowUpValue] = useState("");

  useEffect(() => {
    setFollowUpValue(toLocalDateTimeInput(matter?.followUpAt));
  }, [matter?.id, matter?.followUpAt]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["matter", matterId] }),
        invalidateToday(queryClient),
      ]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const assigneeText = matter
    ? matter.assignee.kind === "owner"
      ? "你"
      : botLabel(bots, matter.assignee.botId)
    : "";

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={matter?.title ?? "事项详情"}
      description={
        matter
          ? `#${matter.number} · 由 ${assigneeText} 跟进${
              matter.followUpAt ? ` · 下次跟进 ${formatDateTime(matter.followUpAt)}` : ""
            }`
          : "查看事项时间线、问题与跟进操作"
      }
      size="lg"
    >
      {detail.isLoading ? (
        <LoadingState label="正在读取事项…" />
      ) : detail.error ? (
        <ErrorState
          title="加载事项失败"
          message={errorMessage(detail.error)}
          onRetry={() => void detail.refetch()}
        />
      ) : !matter ? (
        <EmptyState title="没有找到这件事" description="它可能已被删除或不再可见。" />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS_TONE[matter.status]}>{STATUS_LABEL[matter.status]}</Badge>
            {matter.origin === "assistant" || matter.origin === "automation" ? (
              <Badge tone="outline">
                {matter.origin === "assistant" ? "助理创建" : "自动创建"}
              </Badge>
            ) : null}
          </div>

          {matter.status === "needs_you" && matter.question ? (
            <AnswerForm
              question={matter.question}
              busy={busy !== null}
              onSubmit={async (answers: AnswerMap) => {
                await run("answer", async () => {
                  const result = await api.answerMatter(matter.id, {
                    answers,
                    answerId: "ui-" + Date.now(),
                  });
                  toast.success(
                    result.wakeSkipped
                      ? "已回答；负责助理暂时休息，已留在“在跟进”里。"
                      : result.wakeTurnId
                        ? "已回答，负责助理会继续办。"
                        : "已回答。",
                  );
                });
              }}
              onSnooze={() =>
                void run("snooze", async () => {
                  await api.updateMatter(matter.id, { snoozedUntil: tomorrowMorning() });
                  toast.success("好，明天早上再提醒你。");
                })
              }
            />
          ) : null}

          {matter.doneMeans || matter.description ? (
            <div className="rounded-lg bg-[var(--surface-2)]/70 p-3">
              {matter.doneMeans ? (
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-3)]">
                    要办成什么样
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-[var(--text-1)]">
                    {matter.doneMeans}
                  </p>
                </div>
              ) : null}
              {matter.description ? (
                <div className={matter.doneMeans ? "mt-2" : ""}>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-3)]">
                    说明
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                    {matter.description}
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {matter.status === "waiting" && matter.wait ? (
            <div className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] px-3 py-2 text-[12px] text-[var(--text-2)]">
              <Clock size={13} />
              等待原因：{matter.wait.reason}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {matter.status !== "done" && matter.status !== "canceled" && matter.status !== "needs_you" ? (
              <Button
                size="sm"
                variant="primary"
                icon={<MessageSquare size={12} />}
                loading={busy === "wake"}
                disabled={busy !== null}
                onClick={() =>
                  void run("wake", async () => {
                    const result = await api.wakeMatter(matter.id);
                    toast.success(
                      result.wakeSkipped
                        ? "负责助理暂时不可用，已记下提醒。"
                        : result.wakeTurnId
                          ? "已通知负责助理接着办。"
                          : "已提醒负责助理。",
                    );
                  })
                }
              >
                让 TA 接着办
              </Button>
            ) : null}
            {matter.status !== "done" && matter.status !== "canceled" && matter.status !== "needs_you" ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<Check size={12} />}
                loading={busy === "done"}
                disabled={busy !== null}
                onClick={() =>
                  void run("done", async () => {
                    await api.updateMatter(matter.id, {
                      status: "done",
                      expectedVersion: matter.version,
                    });
                    toast.success("已标记为完成。");
                  })
                }
              >
                标记完成
              </Button>
            ) : null}
            {matter.status !== "done" && matter.status !== "canceled" ? (
              <Button
                size="sm"
                variant="ghost"
                loading={busy === "snooze"}
                disabled={busy !== null}
                onClick={() =>
                  void run("snooze", async () => {
                    await api.updateMatter(matter.id, { snoozedUntil: tomorrowMorning() });
                    toast.success("好，明天早上再提醒你。");
                  })
                }
              >
                明天再说
              </Button>
            ) : null}
            {matter.status === "planned" || matter.status === "working" || matter.status === "waiting" ? (
              <Button
                size="sm"
                variant="ghost"
                loading={busy === "cancel"}
                disabled={busy !== null}
                onClick={() =>
                  void run("cancel", async () => {
                    await api.updateMatter(matter.id, {
                      status: "canceled",
                      force: true,
                      reason: "用户先放下",
                    });
                    toast.success("已先放下这件事。");
                  })
                }
              >
                先放下
              </Button>
            ) : null}
            {matter.status === "done" || matter.status === "canceled" ? (
              <Button
                size="sm"
                variant="secondary"
                loading={busy === "reopen"}
                disabled={busy !== null}
                onClick={() =>
                  void run("reopen", async () => {
                    await api.updateMatter(matter.id, { status: "planned" });
                    toast.success("已重新打开。");
                  })
                }
              >
                重新打开
              </Button>
            ) : null}
          </div>

          <div className="rounded-lg border border-[var(--hairline)] p-3">
            <div className="text-[11.5px] font-medium text-[var(--text-2)]">下次跟进时间</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Input
                type="datetime-local"
                value={followUpValue}
                onChange={(event) => setFollowUpValue(event.target.value)}
                className="h-8 w-[210px] max-w-full text-[12px]"
              />
              <Button
                size="sm"
                variant="secondary"
                loading={busy === "followup"}
                disabled={busy !== null || !fromLocalDateTimeInput(followUpValue)}
                onClick={() =>
                  void run("followup", async () => {
                    const followUpAt = fromLocalDateTimeInput(followUpValue);
                    if (!followUpAt) return;
                    await api.updateMatter(matter.id, { followUpAt });
                    toast.success("已更新跟进时间。");
                  })
                }
              >
                更新跟进
              </Button>
              {matter.followUpAt ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    void run("clear-followup", async () => {
                      await api.updateMatter(matter.id, { followUpAt: null });
                      setFollowUpValue("");
                      toast.success("已清除跟进时间。");
                    })
                  }
                >
                  清除
                </Button>
              ) : null}
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[12px] font-semibold text-[var(--text-2)]">时间线</h3>
              <span className="text-[11px] text-[var(--text-3)]">{events.length} 条</span>
            </div>
            {events.length === 0 ? (
              <p className="text-[12px] text-[var(--text-3)]">还没有时间线记录。</p>
            ) : (
              <div className="space-y-2">
                {events
                  .slice()
                  .reverse()
                  .map((event) => (
                    <div
                      key={event.id}
                      className="rounded-lg border border-[var(--hairline)] px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                        <span className="font-medium text-[var(--text-2)]">
                          {actorLabel(event, bots)}
                        </span>
                        <span>·</span>
                        <span>{formatDateTime(event.at)}</span>
                        {event.untrusted ? <Badge tone="neutral">外部内容</Badge> : null}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {eventDisplayText(event)}
                      </p>
                    </div>
                  ))}
              </div>
            )}
          </div>

          {relatedTurns.length > 0 ? (
            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[12px] font-semibold text-[var(--text-2)]">相关对话记录</h3>
                <span className="text-[11px] text-[var(--text-3)]">
                  仍是该助理唯一会话中的 {relatedTurns.length} 个回合
                </span>
              </div>
              <div className="space-y-2">
                {relatedTurns.map((turn) => (
                  <div
                    key={turn.id}
                    className="rounded-lg border border-[var(--hairline)] px-3 py-2"
                  >
                    <div className="text-[11px] text-[var(--text-3)]">
                      {formatDateTime(turn.at)}
                    </div>
                    {turn.user ? (
                      <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                        {turn.user}
                      </p>
                    ) : null}
                    {turn.reply ? (
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {turn.reply}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {matter.links.turns.length > 0 || matter.links.delegations.length > 0 ? (
            <div className="text-[11.5px] text-[var(--text-3)]">
              关联进展：{matter.links.turns.length} 个回合
              {matter.links.delegations.length > 0
                ? ` · ${matter.links.delegations.length} 次委派`
                : ""}
            </div>
          ) : null}

          <div>
            <Textarea
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              rows={2}
              placeholder="补充一句说明…（只记录，不会打扰助理）"
              className="text-[12px]"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={busy === "comment"}
                disabled={!comment.trim() || busy !== null}
                onClick={() => {
                  const text = comment.trim();
                  if (!text) return;
                  void run("comment", async () => {
                    await api.commentMatter(matter.id, text);
                    setComment("");
                    toast.success("已记录说明。");
                  });
                }}
              >
                只记录
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === "wake-note"}
                disabled={
                  !comment.trim() ||
                  busy !== null ||
                  matter.status === "done" ||
                  matter.status === "canceled" ||
                  matter.status === "needs_you"
                }
                onClick={() => {
                  const text = comment.trim();
                  if (!text) return;
                  void run("wake-note", async () => {
                    const result = await api.wakeMatter(matter.id, text);
                    setComment("");
                    toast.success(
                      result.wakeSkipped
                        ? "已记录说明；负责助理暂时不可用。"
                        : "已补充说明，负责助理会接着办。",
                    );
                  });
                }}
              >
                补充并让 TA 接着办
              </Button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
