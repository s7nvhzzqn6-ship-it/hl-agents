import { useState } from "react";
import type { BotSummary } from "@hl/contracts";
import { SparkleIcon } from "../../icons.tsx";
import { PageHeader } from "../primitives.tsx";
import { DocumentsPanel } from "./assistant/documents-panel.tsx";
import { SafetyPanel } from "./assistant/safety-panel.tsx";
import { SitesPanel } from "./assistant/sites-panel.tsx";
import { TeamPanel } from "./assistant/team-panel.tsx";
import { WebJobsPanel } from "./assistant/web-jobs-panel.tsx";

export type AssistantPageTab = "team" | "documents" | "webjobs" | "sites" | "safety";

const TABS: Array<{ key: AssistantPageTab; label: string }> = [
  { key: "team", label: "助理团队" },
  { key: "documents", label: "文档工作区" },
  { key: "webjobs", label: "网页任务" },
  { key: "sites", label: "站点与手册" },
  { key: "safety", label: "活动与安全" },
];

/**
 * 我的助理：个人助理团队工作台。
 * 汇总团队名片、文档工作区、持久化网页任务、站点账号/手册、活动审计与动作策略。
 */
export function AssistantPage({
  bots,
  activeBotId,
  onOpenBotChat,
  onOpenAgentOverview,
  onOpenAgentSettings,
  onCreateBot,
}: {
  bots: BotSummary[];
  activeBotId: string;
  onOpenBotChat: (botId: string) => void;
  onOpenAgentOverview: (botId: string) => void;
  onOpenAgentSettings: (botId: string) => void;
  onCreateBot: () => void;
}) {
  const [tab, setTab] = useState<AssistantPageTab>("team");
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="assistant-page">
      <PageHeader
        icon={<SparkleIcon size={16} />}
        title="我的助理"
        subtitle="个人助理团队、文档工作区、网页任务、站点账号与安全边界。"
        tabs={TABS.map((entry) => ({
          key: entry.key,
          label: entry.label,
          active: tab === entry.key,
          role: "tab" as const,
          testId: "assistant-tab-" + entry.key,
          onClick: () => setTab(entry.key),
        }))}
      />
      {tab === "team" ? (
        <TeamPanel
          bots={bots}
          activeBotId={activeBotId}
          onOpenBotChat={onOpenBotChat}
          onOpenAgentOverview={onOpenAgentOverview}
          onOpenAgentSettings={onOpenAgentSettings}
          onCreateBot={onCreateBot}
        />
      ) : null}
      {tab === "documents" ? <DocumentsPanel /> : null}
      {tab === "webjobs" ? <WebJobsPanel bots={bots} activeBotId={activeBotId} /> : null}
      {tab === "sites" ? <SitesPanel bots={bots} activeBotId={activeBotId} /> : null}
      {tab === "safety" ? <SafetyPanel /> : null}
    </div>
  );
}
