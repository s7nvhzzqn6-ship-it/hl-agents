import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InboxEntryView, ProactiveSuggestionView } from "@hl/contracts";
import { Check, CheckCheck, Inbox, RefreshCw, Sparkles } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  Tabs,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { errorMessage, formatShortTime } from "./helpers.ts";
import { INBOX_SOURCE_LABEL, InboxEntryModal } from "./inbox-entry-modal.tsx";
import { ProactiveConfigCard } from "./proactive-config.tsx";
import { useActiveBot } from "./use-active-bot.ts";

type Tone = "info" | "success" | "danger" | "warning" | "neutral" | "brand";

const TYPE_META: Record<InboxEntryView["type"], { label: string; tone: Tone }> = {
  reply: { label: "回复", tone: "info" },
  question: { label: "提问", tone: "warning" },
  failure: { label: "失败", tone: "danger" },
  notice: { label: "通知", tone: "neutral" },
};

const SOURCE_LABEL: Record<ProactiveSuggestionView["source"], string> = {
  session: "当前事务",
  learning: "自我学习",
  knowledge: "知识库",
  skill: "技能",
  bot: "子 Bot",
  self: "自主念头",
};

const CONFIDENCE_LABEL: Record<ProactiveSuggestionView["confidence"], string> = {
  high: "证据充分",
  medium: "可参考",
  low: "仅供参考",
};

export function InboxPage() {
  const { bots, activeBot } = useActiveBot();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const inboxQuery = useQuery({
    queryKey: ["inbox"],
    queryFn: () => api.inbox(),
  });

  const markReadMutation = useMutation({
    mutationFn: (input: { id?: string; botId?: string }) => api.markInboxRead(input),
    onSuccess: (updated) => {
      setActionError(null);
      queryClient.setQueryData(["inbox"], updated);
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const suggestionMutation = useMutation({
    mutationFn: ({
      botId,
      id,
      action,
    }: {
      botId: string;
      id: string;
      action: "accept" | "dismiss";
    }) =>
      action === "accept"
        ? api.acceptProactiveSuggestion(botId, id)
        : api.dismissProactiveSuggestion(botId, id),
    onSuccess: async (_data, variables) => {
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["inbox"] }),
        queryClient.invalidateQueries({ queryKey: ["proactive", variables.botId] }),
      ]);
      if (variables.action === "accept") {
        toast.success("已采纳建议并交给 Bot 运行");
        await navigate(`/chats?bot=${encodeURIComponent(variables.botId)}`);
      } else {
        toast.success("已忽略主动建议");
      }
    },
    onError: (error) => setActionError(errorMessage(error)),
  });

  const view = inboxQuery.data;
  const entries = useMemo(
    () => [...(view?.entries ?? [])].sort((a, b) => b.createdAt - a.createdAt),
    [view?.entries],
  );
  const filtered = filter === "unread" ? entries.filter((entry) => !entry.read) : entries;
  const unreadTotal = view?.unreadTotal ?? 0;

  const suggestionBotIds = useMemo(
    () =>
      Array.from(
        new Set(
          entries
            .filter((entry) => Boolean(entry.suggestionId))
            .map((entry) => entry.botId),
        ),
      ),
    [entries],
  );
  const proactiveQueries = useQueries({
    queries: suggestionBotIds.map((botId) => ({
      queryKey: ["proactive", botId],
      queryFn: () => api.proactive(botId),
      staleTime: 10_000,
    })),
  });
  const suggestions = useMemo(() => {
    const map = new Map<string, ProactiveSuggestionView>();
    for (const query of proactiveQueries) {
      for (const suggestion of query.data?.suggestions ?? []) {
        if (suggestion.status === "pending") map.set(suggestion.id, suggestion);
      }
    }
    return map;
  }, [proactiveQueries]);

  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);
  const busy = markReadMutation.isPending || suggestionMutation.isPending;
  const selectedEntry = selectedId ? entries.find((entry) => entry.id === selectedId) : undefined;
  const openEntry = (entry: InboxEntryView) => {
    setSelectedId(entry.id);
    if (!entry.read) markReadMutation.mutate({ id: entry.id });
  };

  let body: ReactNode;
  if (inboxQuery.isLoading) {
    body = <LoadingState label="正在加载收件箱…" />;
  } else if (inboxQuery.error) {
    body = (
      <ErrorState
        title="加载收件箱失败"
        message={errorMessage(inboxQuery.error)}
        onRetry={() => void inboxQuery.refetch()}
      />
    );
  } else {
    body = (
      <div className="space-y-4">
        <ProactiveConfigCard botId={activeBot?.id ?? null} botName={activeBot?.name} />
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs
            value={filter}
            onValueChange={(value) => setFilter(value === "unread" ? "unread" : "all")}
            className="min-w-0 max-w-full"
          >
            <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
              <TabsTrigger value="all" className="shrink-0 whitespace-nowrap">
                全部 ({entries.length})
              </TabsTrigger>
              <TabsTrigger value="unread" className="shrink-0 whitespace-nowrap">
                未读 ({unreadTotal})
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <span className="text-[12px] text-[var(--text-3)]">
            {unreadTotal > 0 ? `${unreadTotal} 条未读` : "暂无未读"}
          </span>
        </div>

        {filtered.length === 0 ? (
          <EmptyState
            icon={<Inbox size={20} />}
            title={filter === "unread" ? "没有未读消息" : "收件箱是空的"}
            description={
              filter === "unread"
                ? "所有消息都已处理，切换到「全部」可查看历史记录。"
                : "后台结果无法写回对话、或回复失败需要处理时才会出现在这里。"
            }
          />
        ) : (
          <div className="space-y-2">
            {filtered.map((entry) => {
              const meta = TYPE_META[entry.type];
              const suggestion = entry.suggestionId
                ? suggestions.get(entry.suggestionId)
                : undefined;
              const isSuggestion = Boolean(entry.suggestionId);
              const reading =
                markReadMutation.isPending && markReadMutation.variables?.id === entry.id;
              const suggestionBusy =
                suggestionMutation.isPending &&
                suggestionMutation.variables?.id === (suggestion?.id ?? entry.suggestionId);
              return (
                <Card
                  key={entry.id}
                  className={
                    "p-4 " +
                    (entry.read
                      ? ""
                      : "border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface-1))]")
                  }
                >
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={isSuggestion ? "brand" : meta.tone}>
                          {isSuggestion
                            ? "主动建议"
                            : entry.sourceType
                              ? INBOX_SOURCE_LABEL[entry.sourceType]
                              : meta.label}
                        </Badge>
                        <span className="min-w-0 max-w-full truncate text-[12px] font-medium text-[var(--text-1)]">
                          {entry.sourceName || entry.botName || botNames.get(entry.botId) || entry.botId}
                        </span>
                        {!entry.read ? (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                            aria-label="未读"
                          />
                        ) : null}
                        <span className="text-[11.5px] text-[var(--text-3)]">
                          {formatShortTime(entry.createdAt)}
                        </span>
                      </div>
                      <p className="break-words text-[12.5px] leading-5 text-[var(--text-1)]">
                        {entry.title}
                      </p>
                      {suggestion ? (
                        <>
                          <p className="whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                            {suggestion.detail}
                          </p>
                          <p className="break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                            理由：{suggestion.reason}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                            <Badge tone="outline">{SOURCE_LABEL[suggestion.source]}</Badge>
                            <Badge tone="outline">
                              {CONFIDENCE_LABEL[suggestion.confidence]}
                            </Badge>
                            <span>只有你点采纳才会执行</span>
                          </div>
                        </>
                      ) : entry.detail ? (
                        <p className="whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                          {entry.detail}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      {isSuggestion && suggestion ? (
                        <>
                          <Button
                            variant="primary"
                            size="xs"
                            icon={<Sparkles size={11} />}
                            loading={suggestionBusy && suggestionMutation.variables?.action === "accept"}
                            disabled={busy}
                            onClick={() =>
                              suggestionMutation.mutate({
                                botId: entry.botId,
                                id: suggestion.id,
                                action: "accept",
                              })
                            }
                          >
                            采纳并运行
                          </Button>
                          <Button
                            variant="secondary"
                            size="xs"
                            loading={suggestionBusy && suggestionMutation.variables?.action === "dismiss"}
                            disabled={busy}
                            onClick={() =>
                              suggestionMutation.mutate({
                                botId: entry.botId,
                                id: suggestion.id,
                                action: "dismiss",
                              })
                            }
                          >
                            忽略
                          </Button>
                        </>
                      ) : isSuggestion ? (
                        <Badge tone="neutral">建议已处理</Badge>
                      ) : (
                        <>
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={busy}
                            onClick={() => openEntry(entry)}
                          >
                            查看
                          </Button>
                          {!entry.read ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              icon={<Check size={12} />}
                              loading={reading}
                              disabled={busy}
                              onClick={() => markReadMutation.mutate({ id: entry.id })}
                            >
                              标记已读
                            </Button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <PageLayout
        header={
          <PageHeader
            icon={<Inbox size={16} className="text-[var(--text-2)]" />}
            title="收件箱"
            subtitle="后台任务与子 Bot 的通知都在这里查看；普通对话仍在聊天页"
            actions={
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw size={13} />}
                  loading={inboxQuery.isFetching && !inboxQuery.isLoading}
                  onClick={() => void inboxQuery.refetch()}
                  aria-label="刷新"
                  title="刷新"
                >
                  <span className="hidden sm:inline">刷新</span>
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<CheckCheck size={13} />}
                  disabled={unreadTotal === 0 || busy}
                  loading={markReadMutation.isPending && !markReadMutation.variables?.id}
                  onClick={() => markReadMutation.mutate({})}
                  aria-label="全部标记已读"
                  title="全部标记已读"
                >
                  <span className="hidden sm:inline">全部标记已读</span>
                </Button>
              </>
            }
          />
        }
      >
        <div data-testid="inbox-page">{body}</div>
      </PageLayout>
      {selectedEntry ? (
        <InboxEntryModal
          entry={selectedEntry}
          botName={botNames.get(selectedEntry.botId)}
          suggestion={
            selectedEntry.suggestionId
              ? suggestions.get(selectedEntry.suggestionId)
              : undefined
          }
          onClose={() => setSelectedId(null)}
        />
      ) : null}
    </>
  );
}
