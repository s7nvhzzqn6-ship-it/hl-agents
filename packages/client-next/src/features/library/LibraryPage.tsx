import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  ArrowRight,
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
import { EmptyState, ErrorState, LoadingState, Skeleton } from "../../ui/kit/index.ts";
import { BotSwitcher } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";

interface HubItem {
  key: string;
  path: string;
  title: string;
  description: string;
  icon: LucideIcon;
  count?: number | null;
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
      },
      {
        key: "memory",
        path: "/memory",
        title: "记忆",
        description: "查看长期事实与情景记录，编辑 MEMORY.md 手写内容并管理每一段记忆。",
        icon: Sparkles,
        count: memoryCount,
      },
      {
        key: "documents",
        path: "/documents",
        title: "文档",
        description: "个人文档工作区：新建、上传和编辑 Markdown、文本、表格与 Office 文档。",
        icon: Files,
        count: documentsCount,
      },
      {
        key: "vault",
        path: "/vault",
        title: "保管库",
        description: "加密保存登录信息、联系人与密钥；敏感字段默认打码，按需解密。",
        icon: Lock,
        count: vaultCount,
      },
      {
        key: "sites",
        path: "/sites",
        title: "站点与手册",
        description: "记录常用站点账号（仅 vault:// 引用）与登录、操作步骤手册。",
        icon: Link2,
        count: sitesCount,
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
      title="资源库"
      subtitle="知识、记忆、文档、密钥与站点手册，按当前 Bot 组织。"
      actions={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
    />
  );

  if (botsQuery.isLoading && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载 Bot…" />
      </PageLayout>
    );
  }

  if (botsQuery.isError && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="无法加载 Bot 列表"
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
          title="还没有 Bot"
          description="资源库内容按 Bot 组织。请先到「助理团队」创建或启用一个 Bot。"
        />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-2)] px-4 py-3">
        <span className="text-[12px] text-[var(--text-2)]">当前 Bot</span>
        <span className="text-[13px] font-semibold text-[var(--text-1)]">{activeBot.name}</span>
        {activeBot.purpose ? (
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-3)]">{activeBot.purpose}</span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <span className="font-mono text-[11px] text-[var(--text-3)]">{activeBot.id}</span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.key}
              type="button"
              onClick={() => openPage(card.path)}
              className="group flex w-full flex-col gap-2 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 text-left shadow-[var(--shadow-1)] transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] sm:p-5"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] text-[var(--accent)]">
                  <Icon size={17} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">{card.title}</span>
                    {card.count !== null && card.count !== undefined ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] tabular-nums text-[var(--text-2)]">
                        {card.count}
                      </span>
                    ) : (
                      <Skeleton className="h-4 w-8 rounded-full" />
                    )}
                  </div>
                  <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">{card.description}</p>
                </div>
              </div>
              <span className="mt-auto inline-flex items-center gap-1 self-end text-[11.5px] font-medium text-[var(--accent)]">
                打开
                <ArrowRight size={12} className="transition group-hover:translate-x-0.5" />
              </span>
            </button>
          );
        })}
      </div>
    </PageLayout>
  );
}
