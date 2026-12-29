import { Check, X } from "lucide-react";
import { Badge, Button, Card, Skeleton } from "../../../ui/kit/index.ts";
import { useAgentProposals } from "../hooks/useAgentProposals.ts";
import { errorMessage } from "../shared.tsx";

export function BotProposalsSection() {
  const { proposals, isLoading, isError, error, retry, decide, decidingId } = useAgentProposals();

  if (isLoading && proposals.length === 0) {
    return (
      <div className="mb-5 space-y-2" aria-hidden="true">
        <Skeleton className="h-3 w-40" />
        <Card className="p-3.5">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="mt-2 h-3 w-2/3" />
        </Card>
      </div>
    );
  }
  if (isError) {
    return (
      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
        <span className="min-w-0 flex-1">加载创建建议失败：{errorMessage(error)}</span>
        <Button size="xs" variant="secondary" onClick={retry}>
          重试
        </Button>
      </div>
    );
  }
  if (proposals.length === 0) return null;

  return (
    <section className="mb-5 space-y-2.5">
      <h2 className="text-[11.5px] font-semibold tracking-[0.02em] text-[var(--text-3)]">
        主助理建议新增的助理
      </h2>
      {proposals.map((proposal) => (
        <Card key={proposal.id} className="p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13.5px] font-semibold text-[var(--text-1)]">{proposal.name}</span>
                <Badge tone="brand">创建建议</Badge>
                <span className="text-[11px] text-[var(--text-3)]">
                  {proposal.proposerName || "主助理"} 提议
                </span>
              </div>
              <p className="mt-1 text-[12.5px] leading-5 text-[var(--text-2)]">{proposal.purpose}</p>
              {proposal.reason ? (
                <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">原因：{proposal.reason}</p>
              ) : null}
              {proposal.examples.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {proposal.examples.slice(0, 4).map((example) => (
                    <span
                      key={example}
                      className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-2)]"
                    >
                      {example}
                    </span>
                  ))}
                </div>
              ) : null}
              <p className="mt-2 text-[11.5px] text-[var(--text-3)]">
                自主级别：{proposal.autonomy === "cautious" ? "更谨慎" : "标准"} · 主动性：
                {proposal.proactive.lookAround ? "只读巡视（只进建议）" : "关闭巡视"}
                {proposal.proactive.followUps ? " · 到期跟进" : ""}
              </p>
            </div>
            <div className="flex w-full flex-wrap items-center gap-2 [&_button]:min-h-9 sm:w-auto sm:shrink-0 sm:[&_button]:min-h-8">
              <Button
                size="sm"
                variant="primary"
                icon={<Check size={13} />}
                loading={decidingId === proposal.id}
                disabled={decidingId !== null}
                onClick={() => decide(proposal.id, true)}
              >
                创建助理
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<X size={13} />}
                disabled={decidingId !== null}
                onClick={() => decide(proposal.id, false)}
              >
                暂不
              </Button>
            </div>
          </div>
        </Card>
      ))}
    </section>
  );
}
