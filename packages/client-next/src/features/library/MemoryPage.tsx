import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Clock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { FactView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { BotSwitcher, errorMessage, formatDateTime, formatRelative } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";

type MemoryTab = "content" | "facts" | "episodes";

const SOURCE_LABEL: Record<FactView["source"], string> = {
  user_explicit: "用户明确",
  repeated: "重复出现",
  inferred: "推断",
};

export function MemoryPage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<MemoryTab>("content");
  const [draft, setDraft] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [newFact, setNewFact] = useState("");
  const [factFilter, setFactFilter] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [forgetFact, setForgetFact] = useState<FactView | null>(null);

  useEffect(() => {
    setTab("content");
    setDraft(null);
    setWarning(null);
    setNewFact("");
    setFactFilter("");
    setEditingId(null);
    setEditDraft("");
    setForgetFact(null);
  }, [activeBotId]);

  const contentQuery = useQuery({
    queryKey: ["memory-content", activeBotId],
    queryFn: () => api.botMemoryContent(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const factsQuery = useQuery({
    queryKey: ["memory-facts", activeBotId],
    queryFn: () => api.botMemoryFacts(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const episodesQuery = useQuery({
    queryKey: ["memory-episodes", activeBotId],
    queryFn: () => api.botMemoryEpisodes(activeBotId!, 100, true),
    enabled: Boolean(activeBotId) && tab === "episodes",
  });

  const saveContentMutation = useMutation({
    mutationFn: (content: string) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.saveBotMemoryContent(activeBotId, content);
    },
    onSuccess: (result) => {
      queryClient.setQueryData(["memory-content", activeBotId], { content: result.content });
      setDraft(null);
      setWarning(result.warning ?? null);
      toast.success("MEMORY.md 已保存");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const addFactMutation = useMutation({
    mutationFn: (body: string) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.createBotFact(activeBotId, { body });
    },
    onSuccess: () => {
      setNewFact("");
      void queryClient.invalidateQueries({ queryKey: ["memory-facts", activeBotId] });
      void queryClient.invalidateQueries({ queryKey: ["library-count", "memory", activeBotId] });
      toast.success("已添加记忆");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const editFactMutation = useMutation({
    mutationFn: ({ factId, body }: { factId: string; body: string }) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.updateBotFactFields(activeBotId, factId, { body });
    },
    onSuccess: () => {
      setEditingId(null);
      setEditDraft("");
      void queryClient.invalidateQueries({ queryKey: ["memory-facts", activeBotId] });
      toast.success("记忆已更新");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const forgetMutation = useMutation({
    mutationFn: (factId: string) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.forgetBotFact(activeBotId, factId);
    },
    onSuccess: () => {
      setForgetFact(null);
      void queryClient.invalidateQueries({ queryKey: ["memory-facts", activeBotId] });
      void queryClient.invalidateQueries({ queryKey: ["library-count", "memory", activeBotId] });
      toast.success("已遗忘该条记忆");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const content = contentQuery.data?.content ?? "";
  const contentValue = draft ?? content;
  const contentDirty = draft !== null && draft !== content;

  const facts = factsQuery.data?.facts ?? [];
  const activeFacts = useMemo(
    () => facts.filter((fact) => fact.status === "active"),
    [facts],
  );
  const visibleFacts = useMemo(() => {
    const term = factFilter.trim().toLowerCase();
    if (!term) return activeFacts;
    return activeFacts.filter(
      (fact) =>
        fact.body.toLowerCase().includes(term) || fact.key.toLowerCase().includes(term),
    );
  }, [activeFacts, factFilter]);
  const episodes = episodesQuery.data?.episodes ?? [];

  const refresh = () => {
    void contentQuery.refetch();
    void factsQuery.refetch();
    if (tab === "episodes") void episodesQuery.refetch();
  };
  const refreshing =
    contentQuery.isFetching || factsQuery.isFetching || episodesQuery.isFetching;

  const header = (
    <PageHeader
      icon={<Sparkles size={16} />}
      title="记忆"
      subtitle="长期事实、情景记录与手写 MEMORY.md · 与知识库独立"
      badges={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      actions={
        <Button
          variant="secondary"
          size="sm"
          onClick={refresh}
          loading={refreshing}
          icon={<RefreshCw size={12} />}
        >
          刷新
        </Button>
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
      <Tabs value={tab} onValueChange={(value) => setTab(value as MemoryTab)}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <TabsList aria-label="记忆分区">
            <TabsTrigger value="content">MEMORY.md</TabsTrigger>
            <TabsTrigger value="facts">
              长期事实
              {activeFacts.length > 0 ? (
                <span className="ml-1 text-[11px] tabular-nums text-[var(--text-3)]">
                  {activeFacts.length}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="episodes">情景记录</TabsTrigger>
          </TabsList>
          <span className="text-[11.5px] text-[var(--text-3)]">
            待整理 {factsQuery.data?.pendingCount ?? 0} 条
          </span>
        </div>

        <TabsContent value="content">
          <Card>
            <CardHeader className="flex-wrap items-center">
              <div className="min-w-0">
                <CardTitle>MEMORY.md</CardTitle>
                <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                  手写笔记与结论；自动事实投影块由系统维护，保存时不会覆盖手写之外的内容。
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraft(null)}
                  disabled={!contentDirty || saveContentMutation.isPending}
                  icon={<RotateCcw size={12} />}
                >
                  重置
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => saveContentMutation.mutate(contentValue)}
                  disabled={!contentDirty}
                  loading={saveContentMutation.isPending}
                  icon={<Check size={12} />}
                >
                  保存
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-2">
              {warning ? (
                <div
                  role="status"
                  className="rounded-lg border border-[var(--warning)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]"
                >
                  {warning}
                </div>
              ) : null}
              {contentQuery.isLoading && !contentQuery.data ? (
                <LoadingState label="正在读取 MEMORY.md…" />
              ) : contentQuery.isError && !contentQuery.data ? (
                <ErrorState
                  title="MEMORY.md 加载失败"
                  message={errorMessage(contentQuery.error)}
                  onRetry={() => void contentQuery.refetch()}
                />
              ) : (
                <>
                  <Textarea
                    value={contentValue}
                    onChange={(event) => setDraft(event.target.value)}
                    aria-label="MEMORY.md 正文"
                    placeholder={"# 核心记忆\n\n## 手写笔记\n\n- …"}
                    className="thin-scroll min-h-[420px] font-mono text-[12px] leading-5"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-3)]">
                    <span>
                      {contentValue.length} 字
                      {contentDirty ? " · 有未保存修改" : " · 已保存"}
                    </span>
                    <span>事实本身请在「长期事实」中管理。</span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="facts">
          <div className="space-y-3">
            <Card>
              <CardHeader className="flex-col items-stretch gap-2 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    value={newFact}
                    onChange={(event) => setNewFact(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        if (newFact.trim()) addFactMutation.mutate(newFact.trim());
                      }
                    }}
                    placeholder="快速添加：记住一条内容…"
                    aria-label="快速添加记忆"
                    className="h-8 min-w-0 flex-1 text-[12px]"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      if (newFact.trim()) addFactMutation.mutate(newFact.trim());
                    }}
                    loading={addFactMutation.isPending}
                    disabled={!newFact.trim()}
                    icon={<Plus size={12} />}
                  >
                    记住
                  </Button>
                </div>
                <div className="relative w-full sm:w-56">
                  <Search
                    size={12}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                  />
                  <Input
                    value={factFilter}
                    onChange={(event) => setFactFilter(event.target.value)}
                    placeholder="筛选事实…"
                    aria-label="筛选事实"
                    className="h-8 pl-7 text-[12px]"
                  />
                </div>
              </CardHeader>
              <CardContent>
                {factsQuery.isLoading && !factsQuery.data ? (
                  <LoadingState label="正在加载长期事实…" />
                ) : factsQuery.isError && !factsQuery.data ? (
                  <ErrorState
                    title="长期事实加载失败"
                    message={errorMessage(factsQuery.error)}
                    onRetry={() => void factsQuery.refetch()}
                  />
                ) : activeFacts.length === 0 ? (
                  <EmptyState
                    icon={<Sparkles size={17} />}
                    title="还没有长期事实"
                    description="在上方输入一条记忆，或直接对助手说「记住……」。"
                  />
                ) : visibleFacts.length === 0 ? (
                  <p className="py-8 text-center text-[12px] text-[var(--text-3)]">
                    没有匹配的事实
                  </p>
                ) : (
                  <div className="grid gap-2 lg:grid-cols-2">
                    {visibleFacts.map((fact) => {
                      const editing = editingId === fact.id;
                      return (
                        <div
                          key={fact.id}
                          className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3"
                        >
                          {editing ? (
                            <div className="space-y-2">
                              <Textarea
                                value={editDraft}
                                onChange={(event) => setEditDraft(event.target.value)}
                                autoFocus
                                aria-label="编辑事实内容"
                                className="min-h-[76px] text-[12.5px]"
                              />
                              <div className="flex justify-end gap-1.5">
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => {
                                    setEditingId(null);
                                    setEditDraft("");
                                  }}
                                  disabled={editFactMutation.isPending}
                                  icon={<X size={11} />}
                                >
                                  取消
                                </Button>
                                <Button
                                  variant="primary"
                                  size="xs"
                                  onClick={() => {
                                    if (!editDraft.trim()) return;
                                    editFactMutation.mutate({
                                      factId: fact.id,
                                      body: editDraft.trim(),
                                    });
                                  }}
                                  loading={
                                    editFactMutation.isPending &&
                                    editFactMutation.variables?.factId === fact.id
                                  }
                                  disabled={!editDraft.trim()}
                                  icon={<Check size={11} />}
                                >
                                  保存
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <p className="break-words text-[12.5px] leading-5 text-[var(--text-1)]">
                                {fact.body}
                              </p>
                              {fact.key ? (
                                <div className="mt-1 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                                  {fact.key}
                                </div>
                              ) : null}
                              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                <Badge tone="neutral">{SOURCE_LABEL[fact.source]}</Badge>
                                {fact.locked || fact.source === "user_explicit" ? (
                                  <Badge tone="outline">已锁定</Badge>
                                ) : null}
                                <span className="text-[10.5px] text-[var(--text-3)]">
                                  {formatRelative(fact.updatedAt)}
                                </span>
                                <div className="ml-auto flex items-center gap-0.5">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => {
                                      setEditingId(fact.id);
                                      setEditDraft(fact.body);
                                    }}
                                    icon={<Pencil size={11} />}
                                  >
                                    编辑
                                  </Button>
                                  <Button
                                    variant="danger-ghost"
                                    size="xs"
                                    onClick={() => setForgetFact(fact)}
                                    icon={<Trash2 size={11} />}
                                  >
                                    遗忘
                                  </Button>
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="episodes">
          <Card>
            <CardHeader>
              <div>
                <CardTitle>情景记录</CardTitle>
                <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                  带时间戳的经历与每日记录；记忆整理会在这里沉淀对话内容。
                </p>
              </div>
              <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">
                {episodes.length} 条
              </span>
            </CardHeader>
            <CardContent>
              {episodesQuery.isLoading && !episodesQuery.data ? (
                <LoadingState label="正在加载情景记录…" />
              ) : episodesQuery.isError && !episodesQuery.data ? (
                <ErrorState
                  title="情景记录加载失败"
                  message={errorMessage(episodesQuery.error)}
                  onRetry={() => void episodesQuery.refetch()}
                />
              ) : episodes.length === 0 ? (
                <EmptyState
                  icon={<Clock size={17} />}
                  title="还没有情景记录"
                  description="对话或记忆整理产生情景后，会按时间显示在这里。"
                />
              ) : (
                <ol className="space-y-2 border-l border-[var(--hairline-strong)] pl-3 sm:pl-4">
                  {episodes.map((episode) => {
                    const title = episode.title || episode.topic || "情景记录";
                    const archived = episode.status === "archived";
                    return (
                      <li
                        key={episode.id}
                        className={
                          "rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3 " +
                          (archived ? "opacity-65" : "")
                        }
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="min-w-0 flex-1 break-words text-[12.5px] font-semibold text-[var(--text-1)]">
                            {title}
                          </span>
                          {episode.kind === "journal" ? (
                            <Badge tone="brand">每日记录</Badge>
                          ) : null}
                          {archived ? <Badge tone="outline">已归档</Badge> : null}
                        </div>
                        <div className="mt-1 text-[11px] text-[var(--text-3)]">
                          {formatDateTime(episode.occurredAt || episode.date || episode.createdAt)}
                          {episode.topic ? ` · ${episode.topic}` : ""}
                        </div>
                        {episode.summary || episode.body ? (
                          <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                            {episode.summary || episode.body}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ol>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={forgetFact !== null}
        onOpenChange={(open) => {
          if (!open && !forgetMutation.isPending) setForgetFact(null);
        }}
        title="遗忘这条记忆？"
        description={
          forgetFact
            ? `「${forgetFact.body.slice(0, 80)}${forgetFact.body.length > 80 ? "…" : ""}」将不再作为长期事实使用，变更记录中可追溯。`
            : undefined
        }
        confirmLabel="遗忘"
        destructive
        busy={forgetMutation.isPending}
        onConfirm={() => {
          if (forgetFact) forgetMutation.mutate(forgetFact.id);
        }}
      />
    </PageLayout>
  );
}
