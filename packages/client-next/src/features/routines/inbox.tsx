import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InboxEntryView } from "@hl/contracts";
import { Check, CheckCheck, Inbox, RefreshCw } from "lucide-react";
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
import { errorMessage, formatShortTime } from "./helpers.ts";
import { useActiveBot } from "./use-active-bot.ts";

type Tone = "info" | "success" | "danger" | "warning" | "neutral" | "brand";

const TYPE_META: Record<InboxEntryView["type"], { label: string; tone: Tone }> = {
  reply: { label: "回复", tone: "info" },
  question: { label: "提问", tone: "warning" },
  failure: { label: "失败", tone: "danger" },
  notice: { label: "通知", tone: "neutral" },
};

export function InboxPage() {
  const { bots } = useActiveBot();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [actionError, setActionError] = useState<string | null>(null);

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

  const view = inboxQuery.data;
  const entries = [...(view?.entries ?? [])].sort((a, b) => b.createdAt - a.createdAt);
  const filtered = filter === "unread" ? entries.filter((entry) => !entry.read) : entries;
  const unreadTotal = view?.unreadTotal ?? 0;

  const botNames = new Map<string, string>();
  for (const bot of bots) botNames.set(bot.id, bot.name);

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
        {actionError ? <ErrorState title="操作失败" message={actionError} /> : null}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs
            value={filter}
            onValueChange={(value) => setFilter(value === "unread" ? "unread" : "all")}
          >
            <TabsList>
              <TabsTrigger value="all">全部 ({entries.length})</TabsTrigger>
              <TabsTrigger value="unread">未读 ({unreadTotal})</TabsTrigger>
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
              const isSuggestion = Boolean(entry.suggestionId);
              const reading = markReadMutation.isPending && markReadMutation.variables?.id === entry.id;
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
                          {isSuggestion ? "主动建议" : meta.label}
                        </Badge>
                        <span className="truncate text-[12px] font-medium text-[var(--text-1)]">
                          {entry.botName || botNames.get(entry.botId) || entry.botId}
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
                      {entry.detail ? (
                        <p className="whitespace-pre-wrap break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                          {entry.detail}
                        </p>
                      ) : null}
                    </div>
                    {!entry.read ? (
                      <Button
                        variant="secondary"
                        size="xs"
                        icon={<Check size={12} />}
                        loading={reading}
                        disabled={markReadMutation.isPending}
                        onClick={() => markReadMutation.mutate({ id: entry.id })}
                      >
                        标记已读
                      </Button>
                    ) : null}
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
    <PageLayout
      header={
        <PageHeader
          icon={<Inbox size={16} className="text-[var(--text-2)]" />}
          title="收件箱"
          subtitle="需要你处理的失败、问题与 Bot 主动发现的建议；普通回复仍在对话历史里"
          actions={
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw size={13} />}
                loading={inboxQuery.isFetching && !inboxQuery.isLoading}
                onClick={() => void inboxQuery.refetch()}
              >
                刷新
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<CheckCheck size={13} />}
                disabled={unreadTotal === 0 || markReadMutation.isPending}
                loading={markReadMutation.isPending && !markReadMutation.variables?.id}
                onClick={() => markReadMutation.mutate({})}
              >
                全部标记已读
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="inbox-page">{body}</div>
    </PageLayout>
  );
}
