import { InboxPanel } from "../../inbox-panel.tsx";
import { InboxIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";

/** 例行任务 → 收件箱独立页：不再借道全局设置。 */
export function InboxPage({
  refreshToken,
  proactiveBotId,
  onOpenTurn,
  onError,
}: {
  refreshToken: number;
  proactiveBotId: string;
  onOpenTurn: (botId: string, turnId?: string) => void;
  onError?: (message: string) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="inbox-page">
      <PageHeader
        icon={<InboxIcon size={16} />}
        title="收件箱"
        subtitle="需要你处理的失败、问题与 Bot 主动发现的建议；普通回复仍在对话历史里。"
      />
      <InboxPanel
        embedded
        onClose={() => undefined}
        onOpenTurn={onOpenTurn}
        onError={onError}
        refreshToken={refreshToken}
        proactiveBotId={proactiveBotId}
      />
    </div>
  );
}
