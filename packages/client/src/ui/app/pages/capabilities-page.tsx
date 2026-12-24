import type { BotSummary } from "@hl/contracts";
import type { PageKey } from "../chunk-preload.ts";
import type { SettingsSection } from "../../global-settings-dialog.tsx";
import {
  FileTextIcon,
  LayersIcon,
  LinkIcon,
  SparkleIcon,
  WrenchIcon,
} from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { PageContent } from "../ui/controls.tsx";
import { CurrentBotBanner, HubCard } from "./page-kit.tsx";

export function CapabilitiesPage({
  bot,
  onOpenPage,
  onOpenSettings,
  onOpenAgentOverview,
}: {
  bot: BotSummary;
  onOpenPage: (page: PageKey) => void;
  onOpenSettings: (section: SettingsSection) => void;
  onOpenAgentOverview: (botId: string) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="capabilities-hub">
      <PageHeader
        icon={<LayersIcon size={16} />}
        title="能力"
        subtitle="管理这个工作台可以调用的技能、MCP、连接器与插件。"
      />
      <PageContent>
        <CurrentBotBanner
          bot={bot}
          hint="全局安装能力库；每个 Bot 具体启用哪些工具/技能/MCP/连接器，在 Agent 设置里调整。"
          onOpen={() => onOpenAgentOverview(bot.id)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <HubCard
            icon={<WrenchIcon size={17} />}
            title="Skills"
            description="安装、更新技能库，管理本地扫描目录与启用状态。"
            onClick={() => onOpenPage("skills")}
          />
          <HubCard
            icon={<LinkIcon size={17} />}
            title="MCP"
            description="管理 MCP server 连接、预设、导入与可用工具。"
            onClick={() => onOpenPage("mcp")}
          />
          <HubCard
            icon={<LinkIcon size={17} />}
            title="连接器"
            description="管理外部服务连接、本地目录与 Bot 授权。"
            onClick={() => onOpenPage("connectors")}
          />
          <HubCard
            icon={<SparkleIcon size={17} />}
            title="插件"
            description="浏览、安装和启用运行时插件，扩展工作台能力。"
            onClick={() => onOpenPage("plugins")}
          />
          <HubCard
            icon={<FileTextIcon size={17} />}
            title="模板"
            description="管理 Bot 模板与部署模板，把成熟配置复用到新 Bot。"
            onClick={() => onOpenSettings("templates")}
          />
        </div>
      </PageContent>
    </div>
  );
}
