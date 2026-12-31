import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  BookOpen,
  FileText,
  Files,
  Link2,
  Lock,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  BotContextBar,
  BotSwitcher,
  EmptyState,
  ErrorState,
  HubCard,
  LoadingState,
  Skeleton,
} from "../../ui/kit/index.ts";
import { useActiveBot } from "./useActiveBot.ts";

interface HubItem {
  key: string;
  path: string;
  title: string;
  description: string;
  icon: LucideIcon;
  count?: number | null;
  unit: string;
}

export function LibraryPage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const navigate = useNavigate();
  const enabled = Boolean(activeBotId);

  const knowledgeQuery = useQuery({
    queryKey: ["library-count", "knowledge", activeBotId],
    queryFn: () => api.knowledge(activeBotId!),
    enabled,
    staleTime: 15_000,
  });
  const memoryQuery = useQuery({
    queryKey: ["library-count", "memory", activeBotId],
    queryFn: () => api.botMemoryFacts(activeBotId!),
    enabled,
    staleTime: 15_000,
  });
  const documentsQuery = useQuery({
    queryKey: ["library-count", "documents"],
    queryFn: () => api.documents(),
    enabled,
    staleTime: 15_000,
  });
  const vaultQuery = useQuery({
    queryKey: ["library-count", "vault"],
    queryFn: () => api.vaultList(),
    enabled,
    staleTime: 15_000,
  });
  const sitesQuery = useQuery({
    queryKey: ["library-count", "sites"],
    queryFn: () => api.siteAccounts(),
    enabled,
    staleTime: 15_000,
  });

  const cards = useMemo<HubItem[]>(() => {
    const knowledgeCount = knowledgeQuery.data?.summary.total ?? null;
    const memoryCount = memoryQuery.data
      ? memoryQuery.data.facts.filter((fact) => fact.status === "active").length
      : null;
    const documentsCount = documentsQuery.data?.documents.length ?? null;
    const vaultCount = vaultQuery.data?.items.length ?? null;
    const sitesCount = sitesQuery.data?.accounts.length ?? null;
    return [
      {
        key: "knowledge",
        path: "/knowledge",
        title: "知识库",
        description: "维护当前 Bot 的经验文档、操作流程与踩坑记录，支持搜索、归档与整理。",
        icon: FileText,
        count: knowledgeCount,
        unit: "篇",
      },
      {
        key: "memory",
        path: "/memory",
        title: "记忆",
        description: "查看长期事实与情景记录，编辑 MEMORY.md 手写内容并管理每一段记忆。",
        icon: Sparkles,
        count: memoryCount,
        unit: "条",
      },
      {
        key: "documents",
        path: "/documents",
        title: "文档",
        description: "个人文档工作区：新建、上传和编辑 Markdown、文本、表格与 Office 文档。",
        icon: Files,
        count: documentsCount,
        unit: "篇",
      },
      {
        key: "vault",
        path: "/vault",
        title: "保管库",
        description: "加密保存登录信息、联系人与密钥；敏感字段默认打码，按需解密。",
        icon: Lock,
        count: vaultCount,
        unit: "项",
      },
      {
        key: "sites",
        path: "/sites",
        title: "站点与手册",
        description: "记录常用站点账号（仅 vault:// 引用）与登录、操作步骤手册。",
        icon: Link2,
        count: sitesCount,
        unit: "个",
      },
    ];
  }, [documentsQuery.data, knowledgeQuery.data, memoryQuery.data, sitesQuery.data, vaultQuery.data]);

  const openPage = (path: string) => {
    const query = activeBotId ? `?bot=${encodeURIComponent(activeBotId)}` : "";
    void navigate(path + query);
  };

  const header = (
    <PageHeader
      icon={<BookOpen size={16} />}
      title="资料库"
      subtitle="知识、记忆、文档、密钥与站点手册，按当前助理组织。"
      actions={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      mobileActions={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
    />
  );

  if (botsQuery.isLoading && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载助理…" />
      </PageLayout>
    );
  }

  if (botsQuery.isError && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="无法加载助理列表"
          message={botsQuery.error instanceof Error ? botsQuery.error.message : String(botsQuery.error)}
          onRetry={() => void botsQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!activeBot) {
    return (
      <PageLayout header={header}>
        <EmptyState
          title="还没有助理"
          description="资料库内容按助理组织。请先到「我的助理」创建或启用一个助理。"
        />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <BotContextBar
        bot={activeBot}
        badges={
          <>
            <Badge tone="neutral">
              {activeBot.primary || activeBot.id === "main"
                ? "主 Bot"
                : activeBot.group?.trim() || "未分组"}
            </Badge>
            <Badge tone={activeBot.status === "active" ? "success" : "neutral"}>
              {activeBot.status === "active" ? "活跃" : activeBot.status === "paused" ? "暂停" : "已归档"}
            </Badge>
          </>
        }
        subtitle={activeBot.purpose || "资料库内容按当前助理组织；切换页头助理可查看其他助理。"}
      />

      <div className="grid gap-3 mobile:gap-2 sm:grid-cols-2">
        {cards.map((card) => {
          const Icon = card.icon;
          return (
            <HubCard
              key={card.key}
              icon={<Icon size={16} />}
              title={card.title}
              description={card.description}
              meta={
                card.count === null || card.count === undefined ? (
                  <Skeleton className="h-3.5 w-10" />
                ) : (
                  `${card.count} ${card.unit}`
                )
              }
              onClick={() => openPage(card.path)}
            />
          );
        })}
      </div>
    </PageLayout>
  );
}
