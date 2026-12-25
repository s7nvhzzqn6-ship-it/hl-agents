import type { BotSummary } from "@hl/contracts";
import type { PageKey } from "../chunk-preload.ts";
import { BookIcon, FileTextIcon, FolderIcon, LinkIcon, LockIcon, SparkleIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { PageContent } from "../ui/controls.tsx";
import { CurrentBotBanner, HubCard } from "./page-kit.tsx";

export function LibraryPage({
  bot,
  artifactCount,
  onOpenPage,
  onOpenWorkspace,
  onOpenAgentOverview,
}: {
  bot: BotSummary;
  artifactCount: number;
  onOpenPage: (page: PageKey) => void;
  onOpenWorkspace: () => void;
  onOpenAgentOverview: (botId: string) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="library-hub">
      <PageHeader
        icon={<BookIcon size={16} />}
        title="资源库"
        subtitle="知识、记忆、密钥与工作区产物，按当前 Bot 组织。"
      />
      <PageContent>
        <CurrentBotBanner
          bot={bot}
          hint="知识库、记忆和产物都归属于当前 Bot；切换 Bot 后这里跟随变化。"
          onOpen={() => onOpenAgentOverview(bot.id)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <HubCard
            icon={<FileTextIcon size={17} />}
            title="知识库"
            description="维护当前 Bot 的长期知识文档，查看注入索引与维护建议。"
            onClick={() => onOpenPage("knowledge")}
          />
          <HubCard
            icon={<SparkleIcon size={17} />}
            title="记忆"
            description="查看长期事实、每日记录、MEMORY.md 与情景时间线。"
            onClick={() => onOpenPage("memory")}
          />
          <HubCard
            icon={<FileTextIcon size={17} />}
            title="文档"
            description="个人文档工作区：新建或上传 Word、Excel、PDF、Markdown，查看正文与历史版本。"
            onClick={() => onOpenPage("documents")}
          />
          <HubCard
            icon={<FolderIcon size={17} />}
            title="产物与工作区"
            description="查看当前对话生成的产物，并在右侧分屏打开文件、终端或浏览器。"
            meta={artifactCount > 0 ? `${artifactCount} 个产物` : undefined}
            onClick={onOpenWorkspace}
          />
          <HubCard
            icon={<LockIcon size={17} />}
            title="保管库"
            description="加密保存密钥、Token 与账号信息，默认打码显示。"
            onClick={() => onOpenPage("vault")}
          />
          <HubCard
            icon={<LinkIcon size={17} />}
            title="站点与手册"
            description="记录常用站点账号（仅 vault:// 引用）与登录、操作步骤手册。"
            onClick={() => onOpenPage("sites")}
          />
        </div>
      </PageContent>
    </div>
  );
}
