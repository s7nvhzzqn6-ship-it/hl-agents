import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ActionRequestView,
  BotSummary,
  NeedsYouEntry,
  TodayView,
} from "@hl/contracts";
import { Check, Inbox } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api } from "../../core/index.ts";
import { Avatar, Badge, Button, Card, EmptyState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { AnswerForm, type AnswerMap } from "./AnswerForm.tsx";
import {
  botLabel,
  botOf,
  errorMessage,
  formatRelativeTime,
  needsSourceLabel,
  needsSourceTone,
  tomorrowMorning,
  type BadgeTone,
  type TodayTabKey,
} from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

function riskTone(riskClass: ActionRequestView["riskClass"]): BadgeTone {
  if (riskClass === "L3") return "danger";
  if (riskClass === "L2") return "warning";
  if (riskClass === "L1") return "info";
  return "neutral";
}

export function NeedsTab({
  view,
  bots,
  requests,
  onOpenMatter,
  onGoTab,
  onOpenProfile,
}: {
  view: TodayView;
  bots: BotSummary[];
  requests: ActionRequestView[];
  onOpenMatter: (matterId: string) => void;
  onGoTab: (tab: TodayTabKey) => void;
  onOpenProfile: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      await invalidateToday(queryClient);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const pendingRequests = requests.filter((request) => request.status === "pending");
  const requestIds = new Set(pendingRequests.map((request) => request.id));
  const entries = view.needsYou.filter(
    (entry) => !(entry.source === "action" && requestIds.has(entry.sourceId)),
  );

  const matterIdOf = (entry: NeedsYouEntry): string | undefined =>
    entry.matterId ?? (entry.source === "matter" ? entry.sourceId : undefined);

  const answerMatter = async (entry: NeedsYouEntry, answers: AnswerMap) => {
    const matterId = matterIdOf(entry);
    if (!matterId) return;
    await run(entry.id, async () => {
      const result = await api.answerMatter(matterId, {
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
  };

  const snoozeEntry = async (entry: NeedsYouEntry) => {
    const matterId = matterIdOf(entry);
    if (!matterId) return;
    await run(entry.id, async () => {
      await api.updateMatter(matterId, { snoozedUntil: tomorrowMorning() });
      toast.success("好，明天早上再提醒你。");
    });
  };

  const openEntry = (entry: NeedsYouEntry) => {
    if (entry.source === "matter" || entry.matterId) {
      const matterId = matterIdOf(entry);
      if (matterId) {
        onOpenMatter(matterId);
        return;
      }
    }
    if (entry.source === "fact_proposal") {
      void navigate("/memory");
      return;
    }
    if (entry.source === "vault_proposal") {
      void navigate("/vault");
      return;
    }
    if (entry.source === "profile_proposal") {
      onOpenProfile();
      return;
    }
    if (entry.source === "inbox") {
      onGoTab("notices");
      return;
    }
    if (entry.source === "suggestion" || entry.source === "web_job") {
      onGoTab("suggestions");
    }
  };

  if (pendingRequests.length === 0 && entries.length === 0) {
    return (
      <EmptyState
        icon={<Check size={20} />}
        title="现在没有需要你拍板的事"
        description="可以安心忙别的；有新的决定、动作确认或审批时会出现在这里。"
      />
    );
  }

  return (
    <div className="space-y-4">
      {pendingRequests.length > 0 ? (
        <div className="space-y-2.5">
          <h2 className="text-[12px] font-semibold text-[var(--text-2)]">
            动作确认（{pendingRequests.length}）
          </h2>
          {pendingRequests.map((request) => {
            const bot = botOf(bots, request.botId);
            const title = request.displayTitle || request.preview || request.toolName;
            const detail =
              request.displayDetail ||
              (request.displayTitle && request.preview !== request.displayTitle
                ? request.preview
                : undefined);
            const approveKey = `req:${request.id}:approve`;
            const denyKey = `req:${request.id}:deny`;
            return (
              <Card key={request.id} className="p-3.5">
                <div className="flex items-start gap-3">
                  <Avatar
                    name={bot?.name ?? request.botName ?? "助理"}
                    seed={request.botId}
                    size={30}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                      <span className="font-medium text-[var(--text-2)]">
                        {botLabel(bots, request.botId, request.botName)}
                      </span>
                      <Badge tone={riskTone(request.riskClass)}>
                        {request.riskLabel || request.riskClass}
                      </Badge>
                      <span>{formatRelativeTime(request.createdAt)}</span>
                      <span>
                        · 约 {Math.max(1, Math.ceil((request.expiresAt - Date.now()) / 60000))}{" "}
                        分钟内有效
                      </span>
                    </div>
                    <h3 className="mt-1 break-words text-[13.5px] font-semibold text-[var(--text-1)]">
                      {title}
                    </h3>
                    {detail ? (
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {detail}
                      </p>
                    ) : null}
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy === approveKey}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(approveKey, async () => {
                            await api.decideActionRequest(request.id, true);
                            toast.success("已确认执行，助理正在继续处理，结果会出现在对话里。");
                          })
                        }
                      >
                        确认执行
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={busy === denyKey}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(denyKey, async () => {
                            await api.decideActionRequest(request.id, false);
                            toast.success("已取消，本次动作不会执行。");
                          })
                        }
                      >
                        先不执行
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      ) : null}

      {entries.length > 0 ? (
        <div className="space-y-2.5">
          {pendingRequests.length > 0 ? (
            <h2 className="text-[12px] font-semibold text-[var(--text-2)]">
              等你决定（{entries.length}）
            </h2>
          ) : null}
          {entries.map((entry) => {
            const bot = botOf(bots, entry.botId);
            const matterId = matterIdOf(entry);
            const isMatter = Boolean(matterId) && (entry.source === "matter" || Boolean(entry.question));
            const isApproval =
              entry.source === "approval" ||
              entry.source === "workflow_approval" ||
              entry.source === "action";
            const isProfileProposal = entry.source === "profile_proposal";
            const sourceLabel =
              entry.source === "action" ? "动作确认" : needsSourceLabel(entry.source);
            const openLabel =
              entry.source === "fact_proposal"
                ? "去审核"
                : entry.source === "vault_proposal"
                  ? "去确认"
                  : "查看";
            return (
              <Card key={entry.id} className="p-3.5">
                <div className="flex items-start gap-3">
                  {bot ? (
                    <Avatar name={bot.name} seed={bot.id} size={30} />
                  ) : (
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-2)]">
                      <Inbox size={14} />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                      <span className="font-medium text-[var(--text-2)]">
                        {botLabel(bots, entry.botId, entry.botName)}
                      </span>
                      <Badge tone={needsSourceTone(entry.source)}>{sourceLabel}</Badge>
                      <span>{formatRelativeTime(entry.createdAt)}</span>
                      {entry.expiresAt ? (
                        <span>
                          · 约{" "}
                          {Math.max(
                            1,
                            Math.ceil((entry.expiresAt - view.generatedAt) / 60000),
                          )}{" "}
                          分钟内有效
                        </span>
                      ) : null}
                    </div>
                    <h3 className="mt-1 break-words text-[13.5px] font-semibold text-[var(--text-1)]">
                      {entry.title}
                    </h3>
                    {entry.summary && entry.summary !== entry.title ? (
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {entry.summary}
                      </p>
                    ) : null}

                    {isMatter ? (
                      <AnswerForm
                        question={entry.question}
                        busy={busy === entry.id}
                        onSubmit={(answers) => answerMatter(entry, answers)}
                        onSnooze={() => void snoozeEntry(entry)}
                        onOpen={() => openEntry(entry)}
                      />
                    ) : (
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        {isApproval ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              loading={busy === `${entry.id}:approve`}
                              disabled={busy !== null}
                              onClick={() =>
                                void run(`${entry.id}:approve`, async () => {
                                  if (entry.source === "action") {
                                    await api.decideActionRequest(entry.sourceId, true);
                                    toast.success("已确认执行，助理正在继续处理，结果会出现在对话里。");
                                  } else {
                                    await api.resolveApproval(entry.sourceId, true);
                                    toast.success("已同意，工作流继续执行。");
                                  }
                                })
                              }
                            >
                              {entry.source === "action" ? "确认执行" : "同意"}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={busy === `${entry.id}:deny`}
                              disabled={busy !== null}
                              onClick={() =>
                                void run(`${entry.id}:deny`, async () => {
                                  if (entry.source === "action") {
                                    await api.decideActionRequest(entry.sourceId, false);
                                    toast.success("已取消，本次动作不会执行。");
                                  } else {
                                    await api.resolveApproval(entry.sourceId, false);
                                    toast.success("已拒绝，工作流按设置继续或结束。");
                                  }
                                })
                              }
                            >
                              {entry.source === "action" ? "先不执行" : "拒绝"}
                            </Button>
                          </>
                        ) : null}

                        {isProfileProposal ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              loading={busy === `${entry.id}:accept`}
                              disabled={busy !== null}
                              onClick={() =>
                                void run(`${entry.id}:accept`, async () => {
                                  await api.decideProfileProposal(entry.sourceId, true);
                                  toast.success("已写入个人档案。");
                                })
                              }
                            >
                              记住
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              loading={busy === `${entry.id}:reject`}
                              disabled={busy !== null}
                              onClick={() =>
                                void run(`${entry.id}:reject`, async () => {
                                  await api.decideProfileProposal(entry.sourceId, false);
                                  toast.success("已忽略这条档案建议。");
                                })
                              }
                            >
                              忽略
                            </Button>
                          </>
                        ) : null}

                        {!isApproval && !isProfileProposal ? (
                          <Button size="sm" variant="primary" onClick={() => openEntry(entry)}>
                            {openLabel}
                          </Button>
                        ) : null}

                        {isProfileProposal ? (
                          <Button size="sm" variant="ghost" onClick={() => openEntry(entry)}>
                            详情
                          </Button>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
