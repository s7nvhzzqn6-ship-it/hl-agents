import type { BotSummary } from "@hl/contracts";
import { RepeatIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { WebJobsPanel } from "./assistant/web-jobs-panel.tsx";

export function WebJobsPage({
  bots,
  activeBotId,
  onClose,
}: {
  bots: BotSummary[];
  activeBotId: string;
  onClose: () => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="webjobs-page">
      <PageHeader
        icon={<RepeatIcon size={16} />}
        title="网页任务"
        subtitle="多步骤网页操作会记录目标、步骤、检查点与人工接管状态，Host 重启后也能接着处理。"
        onClose={onClose}
      />
      <WebJobsPanel bots={bots} activeBotId={activeBotId} />
    </div>
  );
}
