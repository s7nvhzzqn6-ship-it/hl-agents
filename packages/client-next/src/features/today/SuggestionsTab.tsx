import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BotProposalView, BotSummary, TodayView } from "@hl/contracts";
import { Sparkles } from "lucide-react";
import { api } from "../../core/index.ts";
import { Badge, Button, Card, EmptyState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { botLabel, errorMessage, formatRelativeTime } from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

export function SuggestionsTab({
  view,
  bots,
  proposals,
}: {
  view: TodayView;
  bots: BotSummary[];
  proposals: BotProposalView[];
}) {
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

  const pendingProposals = proposals.filter((proposal) => proposal.status === "pending");

  if (view.suggestions.length === 0 && pendingProposals.length === 0) {
    return (
      <EmptyState
        icon={<Sparkles size={20} />}
        title="助理们暂时没有新的建议"
        description="助理们发现值得跟进的事，或想新增一位专长助理时，会在这里提议。"
      />
    );
  }

  return (
    <div className="space-y-4">
      {pendingProposals.length > 0 ? (
        <div className="space-y-2.5">
          <h2 className="text-[12px] font-semibold text-[var(--text-2)]">
            新助理建议（{pendingProposals.length}）
          </h2>
          {pendingProposals.map((proposal) => {
            const acceptKey = `bot-proposal:${proposal.id}:accept`;
            const declineKey = `bot-proposal:${proposal.id}:decline`;
            return (
              <Card key={proposal.id} className="p-3.5">
                <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                  <span className="font-medium text-[var(--text-2)]">
                    {botLabel(bots, proposal.proposerBotId, proposal.proposerName)}
                  </span>
                  <Badge tone="brand">新助理建议</Badge>
                  <span>{formatRelativeTime(proposal.createdAt)}</span>
                </div>
                <h3 className="mt-1 break-words text-[13.5px] font-semibold text-[var(--text-1)]">
                  {proposal.name}
                </h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                  {proposal.purpose}
                </p>
                {proposal.reason ? (
                  <p className="mt-1 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                    理由：{proposal.reason}
                  </p>
                ) : null}
                {proposal.examples.length > 0 ? (
                  <div className="mt-2 text-[11.5px] leading-5 text-[var(--text-2)]">
                    <span className="text-[var(--text-3)]">适合：</span>
                    {proposal.examples.join("；")}
                  </div>
                ) : null}
                {proposal.notFor.length > 0 ? (
                  <div className="mt-1 text-[11.5px] leading-5 text-[var(--text-2)]">
                    <span className="text-[var(--text-3)]">不适合：</span>
                    {proposal.notFor.join("；")}
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <Badge tone="outline">自主级别 · {proposal.autonomy}</Badge>
                  {proposal.proactive.lookAround ? <Badge tone="info">主动留意</Badge> : null}
                  {proposal.proactive.followUps ? <Badge tone="info">主动跟进</Badge> : null}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy === acceptKey}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(acceptKey, async () => {
                        const result = await api.acceptBotProposal(proposal.id);
                        toast.success(`已创建助理 ${result.bot.name}`);
                        await queryClient.invalidateQueries({ queryKey: ["bots"] });
                      })
                    }
                  >
                    创建助理
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busy === declineKey}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(declineKey, async () => {
                        await api.declineBotProposal(proposal.id);
                        toast.success("已忽略这位助理的提议。");
                      })
                    }
                  >
                    暂不需要
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : null}

      {view.suggestions.length > 0 ? (
        <div className="space-y-2.5">
          {pendingProposals.length > 0 ? (
            <h2 className="text-[12px] font-semibold text-[var(--text-2)]">
              主动建议（{view.suggestions.length}）
            </h2>
          ) : null}
          {view.suggestions.map((suggestion) => {
            const acceptKey = `suggestion:${suggestion.id}:accept`;
            const dismissKey = `suggestion:${suggestion.id}:dismiss`;
            return (
              <Card key={suggestion.id} className="p-3.5">
                <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                  <span className="font-medium text-[var(--text-2)]">
                    {botLabel(bots, suggestion.botId)}
                  </span>
                  <Badge tone="neutral">建议</Badge>
                  <span>{formatRelativeTime(suggestion.updatedAt)}</span>
                </div>
                <h3 className="mt-1 break-words text-[13px] font-semibold text-[var(--text-1)]">
                  {suggestion.title}
                </h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                  {suggestion.detail}
                </p>
                {suggestion.reason ? (
                  <p className="mt-1 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                    理由：{suggestion.reason}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy === acceptKey}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(acceptKey, async () => {
                        await api.acceptProactiveSuggestion(suggestion.botId, suggestion.id);
                        toast.success(suggestion.prompt ? "已交给主助理处理。" : "已采纳这条建议。");
                      })
                    }
                  >
                    {suggestion.prompt ? "让主助理处理" : "知道了"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busy === dismissKey}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(dismissKey, async () => {
                        await api.dismissProactiveSuggestion(suggestion.botId, suggestion.id);
                        toast.success("已忽略这条建议。");
                      })
                    }
                  >
                    忽略
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
