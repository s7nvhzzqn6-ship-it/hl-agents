import type { BotSummary } from "@hl/contracts";
import { LinkIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { SitesPanel } from "./assistant/sites-panel.tsx";

export function SitesPage({
  bots,
  activeBotId,
  onClose,
}: {
  bots: BotSummary[];
  activeBotId: string;
  onClose: () => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="sites-page">
      <PageHeader
        icon={<LinkIcon size={16} />}
        title="站点与手册"
        subtitle="站点账号只保存域名、用户名与 vault:// 引用；站点手册沉淀登录方式与常用操作步骤。"
        onClose={onClose}
      />
      <SitesPanel bots={bots} activeBotId={activeBotId} />
    </div>
  );
}
