import { Check, KeyRound, Sparkles } from "lucide-react";
import type { VaultProposalView } from "@hl/contracts";
import { Badge, Button, Card, CardContent, CardHeader } from "../../../ui/index.ts";
import { KIND_LABEL, KIND_TONE, MASK } from "./helpers.ts";

export function VaultProposals({
  proposals,
  acceptingId,
  rejectingId,
  onAccept,
  onReject,
}: {
  proposals: VaultProposalView[];
  acceptingId: string | null;
  rejectingId: string | null;
  onAccept: (id: string) => void;
  onReject: (id: string) => void;
}) {
  if (proposals.length === 0) return null;
  const busy = acceptingId !== null || rejectingId !== null;
  return (
    <Card className="mb-3 border-[color-mix(in_srgb,var(--warning)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--warning)_7%,var(--surface-1))]">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Sparkles size={13} className="text-[var(--warning)]" />
          <span className="text-[13px] font-semibold text-[var(--text-1)]">
            Bot 待你确认 {proposals.length} 条
          </span>
        </div>
        <span className="text-[11.5px] text-[var(--text-3)]">确认后才会写入保管库</span>
      </CardHeader>
      <CardContent className="grid gap-2 sm:grid-cols-2">
        {proposals.map((proposal) => (
          <div
            key={proposal.id}
            className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3"
          >
            <div className="flex items-center gap-1.5">
              <KeyRound size={12} className="shrink-0 text-[var(--warning)]" />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-[var(--text-1)]">
                {proposal.title}
              </span>
              <Badge tone={KIND_TONE[proposal.kind]}>{KIND_LABEL[proposal.kind]}</Badge>
            </div>
            <div className="mt-1.5 space-y-0.5">
              {proposal.fields.map((field) => (
                <div key={field.key} className="flex gap-2 text-[11.5px]">
                  <span className="w-16 shrink-0 truncate text-[var(--text-3)]">{field.label}</span>
                  <span className="min-w-0 flex-1 truncate text-[var(--text-2)]">
                    {field.secret ? MASK : field.value}
                  </span>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <Button
                variant="primary"
                size="xs"
                className="flex-1"
                onClick={() => onAccept(proposal.id)}
                loading={acceptingId === proposal.id}
                disabled={busy}
                icon={<Check size={11} />}
              >
                确认保存
              </Button>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => onReject(proposal.id)}
                loading={rejectingId === proposal.id}
                disabled={busy}
              >
                忽略
              </Button>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
