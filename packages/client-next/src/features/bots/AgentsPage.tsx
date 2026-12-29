import { useMemo, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BotSummary } from "@hl/contracts";
import {
  Archive,
  Bot as BotIcon,
  Folder,
  MessageSquare,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Avatar,
  Badge,
  Button,
  buttonVariants,
  Card,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  Skeleton,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { BotStatusBadge, errorMessage } from "./shared.tsx";

type PendingAction = { kind: "archive" | "restore" | "delete"; bot: BotSummary };

function BotCard({
  bot,
  archived = false,
  onOpen,
  onAction,
}: {
  bot: BotSummary;
  archived?: boolean;
  onOpen: (botId: string) => void;
  onAction: (action: PendingAction) => void;
}) {
  const primary = bot.primary || bot.id === "main";
  const open = () => onOpen(bot.id);
  const stop = (event: MouseEvent) => event.stopPropagation();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  };

  return (
    <Card
      role="link"
      tabIndex={0}
      aria-label={`查看 ${bot.name} 详情`}
      onClick={open}
      onKeyDown={onKeyDown}
      className="flex cursor-pointer flex-col p-4 transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
    >
      <div className="flex items-start gap-3">
        <Avatar
          name={bot.name}
          seed={bot.id}
          size={40}
          square={Boolean(bot.avatar?.shape && bot.avatar.shape !== "circle")}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-[var(--text-1)]">{bot.name}</span>
            {primary ? <Badge tone="brand">主 Bot</Badge> : null}
            <BotStatusBadge bot={bot} />
          </div>
          <p className="mt-1 line-clamp-2 text-[12px] leading-5 text-[var(--text-3)]">
            {bot.purpose?.trim() || bot.currentActivity?.title || "暂无职责说明"}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {bot.group?.trim() ? <Badge tone="outline">{bot.group}</Badge> : null}
            {(bot.specialties ?? []).slice(0, 3).map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-[var(--surface-3)] px-1.5 py-px text-[10.5px] font-medium text-[var(--text-2)]"
              >
                {tag}
              </span>
            ))}
            {(bot.specialties?.length ?? 0) > 3 ? (
              <span className="text-[10.5px] text-[var(--text-3)]">+{(bot.specialties?.length ?? 0) - 3}</span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-1.5 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <BotIcon size={12} className="shrink-0" />
          <span className="shrink-0">模型</span>
          <span className="truncate font-mono text-[var(--text-2)]">{bot.model?.trim() || "未设置"}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          <Folder size={12} className="shrink-0" />
          <span className="shrink-0">工作区</span>
          <span className="truncate font-mono text-[var(--text-2)]">
            {bot.workspace?.trim() || bot.deployment?.workspace || "未设置"}
          </span>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1.5" onClick={stop} onKeyDown={(event) => event.stopPropagation()}>
        {!archived ? (
          <Link
            to={`/chats?bot=${encodeURIComponent(bot.id)}`}
            className={buttonVariants({ variant: "primary", size: "sm" })}
            onClick={stop}
          >
            <MessageSquare size={13} />
            对话
          </Link>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          onClick={(event) => {
            event.stopPropagation();
            open();
          }}
        >
          详情
        </Button>
        {archived ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<RotateCcw size={13} />}
            onClick={(event) => {
              event.stopPropagation();
              onAction({ kind: "restore", bot });
            }}
          >
            恢复
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            icon={<Archive size={13} />}
            onClick={(event) => {
              event.stopPropagation();
              onAction({ kind: "archive", bot });
            }}
          >
            归档
          </Button>
        )}
        <Button
          size="sm"
          variant="danger-ghost"
          icon={<Trash2 size={13} />}
          onClick={(event) => {
            event.stopPropagation();
            onAction({ kind: "delete", bot });
          }}
        >
          删除
        </Button>
      </div>
    </Card>
  );
}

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
  const [pending, setPending] = useState<PendingAction | null>(null);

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
    mutationFn: async (action: PendingAction) => {
      if (action.kind === "archive") return api.archiveBot(action.bot.id);
      if (action.kind === "restore") return api.restoreBot(action.bot.id);
      return api.deleteBot(action.bot.id);
    },
    onSuccess: (_result, action) => {
      invalidateLists();
      const past = action.kind === "archive" ? "已归档" : action.kind === "restore" ? "已恢复" : "已删除";
      toast.success(`${past} ${action.bot.name}`);
    },
    onError: (error, action) => {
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
          subtitle="管理你的 Bot：职责、分组、模型与工作区。"
          actions={
            <Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>
              新建 Bot
            </Button>
          }
        />
      }
    >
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
        <span className="text-[12px] text-[var(--text-3)]">{bots.length} 位助理</span>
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
            <BotCard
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
                <BotCard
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
        description="填写基本信息，创建后可继续在配置中调整模型与工作区。"
        footer={
          <>
            <Button variant="ghost" onClick={() => closeCreate(false)} disabled={createMutation.isPending}>
              取消
            </Button>
            <Button
              type="submit"
              form="create-bot-form"
              variant="primary"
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
              className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700 dark:text-rose-300"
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
