import { useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BotSummary } from "@hl/contracts";
import { Bot as BotIcon, Plus, Search, UserRound, X } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  Skeleton,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage } from "./shared.tsx";
import { AgentCard, type PendingAgentAction } from "./components/AgentCard.tsx";
import { BotProposalsSection } from "./components/BotProposalsSection.tsx";

function CardGridSkeleton() {
  return (
    <div className="grid gap-3 md:grid-cols-2" aria-hidden="true">
      {[0, 1, 2, 3].map((index) => (
        <Card key={index} className="p-4">
          <div className="flex items-start gap-3">
            <Skeleton className="h-10 w-10 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-3 w-4/5" />
              <Skeleton className="h-3 w-2/5" />
            </div>
          </div>
          <Skeleton className="mt-4 h-10 w-full" />
          <Skeleton className="mt-3 h-7 w-40" />
        </Card>
      ))}
    </div>
  );
}

export function AgentsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [group, setGroup] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAgentAction | null>(null);

  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
  });
  const archivedQuery = useQuery({
    queryKey: ["archived-bots"],
    queryFn: () => api.archivedBots(),
    staleTime: 10_000,
  });

  const bots = useMemo(() => botsQuery.data ?? [], [botsQuery.data]);
  const archived = useMemo(() => archivedQuery.data ?? [], [archivedQuery.data]);

  const groupOptions = useMemo(() => {
    const set = new Set<string>();
    for (const bot of [...bots, ...archived]) {
      const value = bot.group?.trim();
      if (value) set.add(value);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [bots, archived]);

  const search = query.trim().toLowerCase();
  const filterBots = (list: BotSummary[]) => {
    if (!search) return list;
    return list.filter(
      (bot) =>
        bot.name.toLowerCase().includes(search) ||
        bot.id.toLowerCase().includes(search) ||
        (bot.purpose ?? "").toLowerCase().includes(search) ||
        (bot.group ?? "").toLowerCase().includes(search) ||
        (bot.model ?? "").toLowerCase().includes(search) ||
        (bot.specialties ?? []).some((tag) => tag.toLowerCase().includes(search)),
    );
  };
  const visibleBots = filterBots(bots);
  const visibleArchived = filterBots(archived);

  const invalidateLists = () => {
    void queryClient.invalidateQueries({ queryKey: ["bots"] });
    void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
    void queryClient.invalidateQueries({ queryKey: ["meta"] });
  };

  const createMutation = useMutation({
    mutationFn: (input: { name: string; purpose?: string; group?: string }) => api.createBot(input),
    onSuccess: (created) => {
      invalidateLists();
      setCreateOpen(false);
      setName("");
      setPurpose("");
      setGroup("");
      setCreateError(null);
      toast.success(`已创建 ${created.name}`);
    },
    onError: (error) => {
      const message = errorMessage(error);
      setCreateError(message);
      toast.error(`创建失败：${message}`);
    },
  });

  const lifecycleMutation = useMutation({
    mutationFn: async (action: PendingAgentAction) => {
      if (action.kind === "archive") return api.archiveBot(action.bot.id);
      if (action.kind === "restore") return api.restoreBot(action.bot.id);
      return api.deleteBot(action.bot.id);
    },
    onSuccess: (_result, action) => {
      invalidateLists();
      const past = action.kind === "archive" ? "已归档" : action.kind === "restore" ? "已恢复" : "已删除";
      toast.success(`${past} ${action.bot.name}`);
    },
    onError: (error) => {
      toast.error(`操作失败：${errorMessage(error)}`);
    },
    onSettled: () => {
      setPending(null);
    },
  });

  const openCreate = () => {
    setCreateError(null);
    setCreateOpen(true);
  };

  const submitCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createMutation.isPending) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setCreateError("请输入 Bot 名称");
      return;
    }
    const trimmedPurpose = purpose.trim();
    const trimmedGroup = group.trim();
    createMutation.mutate({
      name: trimmedName,
      ...(trimmedPurpose ? { purpose: trimmedPurpose } : {}),
      ...(trimmedGroup ? { group: trimmedGroup } : {}),
    });
  };

  const closeCreate = (open: boolean) => {
    if (createMutation.isPending) return;
    setCreateOpen(open);
    if (!open) setCreateError(null);
  };

  const pendingTitle =
    pending?.kind === "archive"
      ? "归档 Bot"
      : pending?.kind === "restore"
        ? "恢复 Bot"
        : "删除 Bot";
  const pendingConfirmLabel =
    pending?.kind === "archive" ? "归档" : pending?.kind === "restore" ? "恢复" : "永久删除";
  const pendingDescription =
    pending?.kind === "archive"
      ? `归档后「${pending.bot.name}」将不可对话、不参与调度，但可随时在已归档列表中恢复。`
      : pending?.kind === "restore"
        ? `恢复后「${pending.bot.name}」将重新可用，并回到助理列表。`
        : pending
          ? `将永久删除「${pending.bot.name}」及其关联的对话、任务与数据，此操作无法撤销。`
          : undefined;

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<BotIcon size={16} />}
          title="助理团队"
          subtitle="主助理是你的总入口；其他助理按专长分工。需要你决定的事会集中到「今天」。"
          actions={
            <Button
              variant="primary"
              icon={<Plus size={14} />}
              onClick={openCreate}
              aria-label="新建 Bot"
              title="新建 Bot"
              className="min-h-9 sm:min-h-0"
            >
              <span className="hidden sm:inline">新建 Bot</span>
            </Button>
          }
        />
      }
    >
      <BotProposalsSection />

      <div className="mb-5 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search
            size={13}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索助理名称、职责、分组或模型…"
            aria-label="搜索助理"
            spellCheck={false}
            className="pl-8 pr-8"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清除搜索"
              className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
        <span className="hidden shrink-0 text-[12px] text-[var(--text-3)] sm:inline">
          {bots.length} 位助理
        </span>
      </div>

      {botsQuery.isLoading ? (
        <CardGridSkeleton />
      ) : botsQuery.isError ? (
        <ErrorState
          title="加载助理列表失败"
          message={errorMessage(botsQuery.error)}
          onRetry={() => void botsQuery.refetch()}
        />
      ) : visibleBots.length === 0 ? (
        <EmptyState
          fill
          icon={<UserRound size={22} />}
          title={search ? "没有匹配的 Bot" : "还没有 Bot"}
          description={
            search
              ? "试试其他关键词，或清除搜索条件。"
              : "创建第一个 Bot，开始分配职责与工作区。"
          }
          action={
            search ? (
              <Button variant="secondary" onClick={() => setQuery("")}>
                清除搜索
              </Button>
            ) : (
              <Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>
                新建 Bot
              </Button>
            )
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {visibleBots.map((bot) => (
            <AgentCard
              key={bot.id}
              bot={bot}
              onOpen={(botId) => navigate(`/agents/${encodeURIComponent(botId)}`)}
              onAction={setPending}
            />
          ))}
        </div>
      )}

      {archived.length > 0 || archivedQuery.isLoading ? (
        <section className="mt-8">
          <h2 className="mb-2 flex items-center gap-2 text-[11.5px] font-semibold tracking-[0.02em] text-[var(--text-3)]">
            已归档
            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium">
              {archived.length}
            </span>
          </h2>
          {archivedQuery.isLoading ? (
            <CardGridSkeleton />
          ) : archivedQuery.isError ? (
            <ErrorState
              title="加载已归档 Bot 失败"
              message={errorMessage(archivedQuery.error)}
              onRetry={() => void archivedQuery.refetch()}
              className="mx-0 max-w-none"
            />
          ) : visibleArchived.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-4 py-5 text-center text-[12px] text-[var(--text-3)]">
              没有匹配的已归档 Bot
            </p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {visibleArchived.map((bot) => (
                <AgentCard
                  key={bot.id}
                  bot={bot}
                  archived
                  onOpen={(botId) => navigate(`/agents/${encodeURIComponent(botId)}`)}
                  onAction={setPending}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}

      <Modal
        open={createOpen}
        onOpenChange={closeCreate}
        title="新建 Bot"
        description="填写基本信息，创建后可继续在配置中调整模型、工具与工作区。"
        footer={
          <>
            <Button
              variant="ghost"
              className="min-h-10 sm:min-h-8"
              onClick={() => closeCreate(false)}
              disabled={createMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="create-bot-form"
              variant="primary"
              className="min-h-10 sm:min-h-8"
              loading={createMutation.isPending}
            >
              创建
            </Button>
          </>
        }
      >
        <form id="create-bot-form" onSubmit={submitCreate} className="space-y-3.5">
          {createError ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--danger)]/30 bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--danger)]"
            >
              {createError}
            </div>
          ) : null}
          <div>
            <FieldLabel htmlFor="create-bot-name">名称</FieldLabel>
            <Input
              id="create-bot-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：资料助理"
              maxLength={40}
              autoFocus
              spellCheck={false}
              disabled={createMutation.isPending}
            />
          </div>
          <div>
            <FieldLabel htmlFor="create-bot-purpose">职责说明</FieldLabel>
            <Textarea
              id="create-bot-purpose"
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
              placeholder="一句说明这个助理负责什么"
              maxLength={200}
              disabled={createMutation.isPending}
            />
          </div>
          <div>
            <FieldLabel htmlFor="create-bot-group">分组</FieldLabel>
            <Input
              id="create-bot-group"
              value={group}
              onChange={(event) => setGroup(event.target.value)}
              placeholder="可选，输入新分组或选择已有分组"
              list="create-bot-groups"
              maxLength={40}
              spellCheck={false}
              disabled={createMutation.isPending}
            />
            <datalist id="create-bot-groups">
              {groupOptions.map((option) => (
                <option key={option} value={option} />
              ))}
            </datalist>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !lifecycleMutation.isPending) setPending(null);
        }}
        title={pendingTitle}
        description={pendingDescription}
        confirmLabel={pendingConfirmLabel}
        destructive={pending?.kind === "delete"}
        busy={lifecycleMutation.isPending}
        onConfirm={() => {
          if (pending) lifecycleMutation.mutate(pending);
        }}
      />
    </PageLayout>
  );
}
