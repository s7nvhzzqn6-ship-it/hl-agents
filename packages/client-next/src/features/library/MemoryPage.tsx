import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarPlus,
  MoreHorizontal,
  RefreshCw,
  Settings2,
  Sparkles,
} from "lucide-react";
import type { MemoryTimelineItem } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from "../../ui/index.ts";
import { BotSwitcher, errorMessage } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";
import { invalidateMemory } from "./memory/invalidate.ts";
import { shortDateTime, summaryText } from "./memory/helpers.ts";
import { MemoryTimelinePanel } from "./memory/MemoryTimelinePanel.tsx";
import { MemoryFactsPanel } from "./memory/MemoryFactsPanel.tsx";
import { MemoryEpisodesPanel } from "./memory/MemoryEpisodesPanel.tsx";
import { MemoryContentPanel } from "./memory/MemoryContentPanel.tsx";
import { MemoryHistoryPanel } from "./memory/MemoryHistoryPanel.tsx";
import { MemoryCategoryManagerModal } from "./memory/MemoryCategoryManagerModal.tsx";
import { MemoryTidySettingsModal } from "./memory/MemoryTidySettingsModal.tsx";
import { MemoryJournalModal } from "./memory/MemoryJournalModal.tsx";
import { MemoryDetailModal } from "./memory/MemoryDetailModal.tsx";

type MemoryTab = "timeline" | "facts" | "episodes" | "content" | "history";

export function MemoryPage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<MemoryTab>("timeline");
  const [detail, setDetail] = useState<MemoryTimelineItem | null>(null);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [tidyOpen, setTidyOpen] = useState(false);
  const [journalOpen, setJournalOpen] = useState(false);

  useEffect(() => {
    setTab("timeline");
    setDetail(null);
    setCategoriesOpen(false);
    setTidyOpen(false);
    setJournalOpen(false);
  }, [activeBotId]);

  const categoriesQuery = useQuery({
    queryKey: ["memory-categories", activeBotId],
    queryFn: () => api.memoryCategories(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const tidyQuery = useQuery({
    queryKey: ["memory-tidy", activeBotId],
    queryFn: () => api.memoryTidy(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const runTidyMutation = useMutation({
    mutationFn: (includeLegacy: boolean) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.runMemoryTidy(activeBotId, includeLegacy);
    },
    onSuccess: (result) => {
      setTidyOpen(false);
      if (result.reason === "no_pending") toast.info("没有需要整理的内容");
      else if (result.reason === "budget") toast.warning("今日整理预算已用完");
      else if (result.reason === "running") toast.info("已有整理任务在运行");
      else if (result.error) toast.error("整理失败：" + result.error);
      else toast.success("整理完成：" + summaryText(result.view.lastSummary));
      invalidateMemory(queryClient, activeBotId);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const categories = categoriesQuery.data?.categories ?? [];
  const tidy = tidyQuery.data ?? null;
  const runningTidy = runTidyMutation.isPending || tidy?.running === true;

  const refresh = () => {
    if (activeBotId) invalidateMemory(queryClient, activeBotId);
  };
  const refreshing =
    categoriesQuery.isFetching || tidyQuery.isFetching;

  const header = (
    <PageHeader
      icon={<Sparkles size={16} />}
      title="记忆"
      subtitle="自动分类、归纳整理与时间线 · 与知识库独立"
      actions={
        <>
          <BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />
          {activeBotId ? (
            <>
            <Button
              variant="primary"
              size="sm"
              onClick={() => runTidyMutation.mutate(false)}
              loading={runningTidy}
              disabled={runningTidy}
              icon={<Sparkles size={12} />}
              title={tidy?.lastRunAt ? "上次整理：" + shortDateTime(tidy.lastRunAt) : "尚未整理"}
              aria-label="立即整理"
            >
              <span className="hidden sm:inline">{runningTidy ? "整理中…" : "立即整理"}</span>
            </Button>
            <div className="hidden items-center gap-1 sm:flex">
              <IconButton
                label="记忆整理设置"
                tooltip="自学习夜间记忆维护"
                variant="secondary"
                onClick={() => setTidyOpen(true)}
              >
                <Settings2 size={14} />
              </IconButton>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setJournalOpen(true)}
                icon={<CalendarPlus size={12} />}
                aria-label="写日记"
                title="写日记"
              >
                写日记
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={refresh}
                loading={refreshing}
                icon={<RefreshCw size={12} />}
                aria-label="刷新"
                title="刷新"
              >
                刷新
              </Button>
            </div>
            <div className="sm:hidden">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton label="更多操作" tooltip="更多操作" variant="secondary">
                    <MoreHorizontal size={15} />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem onSelect={() => setTidyOpen(true)}>
                    <Settings2 size={13} />
                    记忆整理设置
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setJournalOpen(true)}>
                    <CalendarPlus size={13} />
                    写日记
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => refresh()}>
                    <RefreshCw size={13} />
                    刷新
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            </>
          ) : null}
        </>
      }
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
          message={errorMessage(botsQuery.error)}
          onRetry={() => void botsQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!activeBot || !activeBotId) {
    return (
      <PageLayout header={header}>
        <EmptyState title="还没有 Bot" description="记忆按 Bot 组织，请先创建或启用一个 Bot。" />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      {tidy ? (
        <div className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 break-words rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[11.5px] text-[var(--text-3)]">
          <span className="flex items-center gap-1 font-medium text-[var(--text-2)]">
            <Sparkles size={11} />
            自学习 · 夜间记忆维护{tidy.config.enabled ? "已开启" : "已关闭"}
          </span>
          <span>待整理 {tidy.pendingCount} 条</span>
          <span>
            今日 {tidy.todayCalls}/{tidy.config.callBudget} 次 ·{" "}
            {tidy.todayTokens.toLocaleString("zh-CN")}/{tidy.config.tokenBudget.toLocaleString("zh-CN")} token
          </span>
          {tidy.lastRunAt ? (
            <span title={summaryText(tidy.lastSummary)}>
              上次 {shortDateTime(tidy.lastRunAt)}：{summaryText(tidy.lastSummary)}
            </span>
          ) : (
            <span>尚未整理</span>
          )}
          {tidy.nextRunAt ? <span>下次 {shortDateTime(tidy.nextRunAt)}</span> : null}
          {tidy.lastError ? (
            <span className="text-[var(--warning)]">上次失败：{tidy.lastError}</span>
          ) : null}
        </div>
      ) : null}

      <Tabs value={tab} onValueChange={(value) => setTab(value as MemoryTab)}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <TabsList
            aria-label="记忆分区"
            className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap"
          >
            <TabsTrigger value="timeline" className="shrink-0 whitespace-nowrap">
              时间线
            </TabsTrigger>
            <TabsTrigger value="facts" className="shrink-0 whitespace-nowrap">
              长期事实
            </TabsTrigger>
            <TabsTrigger value="episodes" className="shrink-0 whitespace-nowrap">
              情景记录
            </TabsTrigger>
            <TabsTrigger value="content" className="shrink-0 whitespace-nowrap">
              MEMORY.md
            </TabsTrigger>
            <TabsTrigger value="history" className="shrink-0 whitespace-nowrap">
              变更记录
            </TabsTrigger>
          </TabsList>
          <Button variant="ghost" size="xs" onClick={() => setCategoriesOpen(true)}>
            管理分类
          </Button>
        </div>

        <TabsContent value="timeline">
          <MemoryTimelinePanel
            botId={activeBotId}
            categories={categories}
            onOpenDetail={setDetail}
          />
        </TabsContent>

        <TabsContent value="facts">
          <MemoryFactsPanel
            botId={activeBotId}
            categories={categories}
            onOpenDetail={setDetail}
            onManageCategories={() => setCategoriesOpen(true)}
          />
        </TabsContent>

        <TabsContent value="episodes">
          <MemoryEpisodesPanel botId={activeBotId} onOpenDetail={setDetail} />
        </TabsContent>

        <TabsContent value="content">
          <MemoryContentPanel botId={activeBotId} onSaved={refresh} />
        </TabsContent>

        <TabsContent value="history">
          <MemoryHistoryPanel botId={activeBotId} />
        </TabsContent>
      </Tabs>

      <MemoryCategoryManagerModal
        botId={activeBotId}
        open={categoriesOpen}
        categories={categories}
        onClose={() => setCategoriesOpen(false)}
      />

      <MemoryTidySettingsModal
        botId={activeBotId}
        open={tidyOpen}
        tidy={tidy}
        running={runningTidy}
        onClose={() => setTidyOpen(false)}
        onRun={(includeLegacy) => runTidyMutation.mutate(includeLegacy)}
      />

      <MemoryJournalModal
        botId={activeBotId}
        open={journalOpen}
        onClose={() => setJournalOpen(false)}
      />

      {detail ? (
        <MemoryDetailModal
          key={detail.kind + ":" + detail.id}
          botId={activeBotId}
          item={detail}
          categories={categories}
          onClose={() => setDetail(null)}
          onChanged={() => {
            setDetail(null);
            invalidateMemory(queryClient, activeBotId);
          }}
        />
      ) : null}
    </PageLayout>
  );
}
