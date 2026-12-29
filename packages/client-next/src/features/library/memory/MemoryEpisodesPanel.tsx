import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, RotateCcw, Search } from "lucide-react";
import type { EpisodeView, MemoryTimelineItem } from "@hl/contracts";
import { api } from "../../../core/index.ts";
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
  toast,
} from "../../../ui/index.ts";
import { errorMessage, formatDateTime } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { episodeToItem } from "./helpers.ts";

export function MemoryEpisodesPanel({
  botId,
  onOpenDetail,
}: {
  botId: string;
  onOpenDetail: (item: MemoryTimelineItem) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");

  const episodesQuery = useQuery({
    queryKey: ["memory-episodes", botId],
    queryFn: () => api.botMemoryEpisodes(botId, 100, true),
    enabled: Boolean(botId),
  });

  const restoreMutation = useMutation({
    mutationFn: (episodeId: string) => api.restoreBotEpisode(botId, episodeId),
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success("情景已恢复");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const episodes = episodesQuery.data?.episodes ?? [];
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return episodes;
    return episodes.filter((episode) =>
      `${episode.title ?? ""} ${episode.topic} ${episode.body} ${episode.summary ?? ""}`
        .toLowerCase()
        .includes(term),
    );
  }, [episodes, query]);

  const renderEpisode = (episode: EpisodeView) => {
    const title = episode.title || episode.topic || "情景记录";
    const archived = episode.status === "archived";
    return (
      <li
        key={episode.id}
        className={
          "rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3 " +
          (archived ? "opacity-70" : "")
        }
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenDetail(episodeToItem(episode))}
            className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <span className="block break-words text-[12.5px] font-semibold text-[var(--text-1)]">
              {title}
            </span>
          </button>
          {episode.kind === "journal" ? <Badge tone="brand">每日记录</Badge> : null}
          {episode.tidyState === "pending" ? <Badge tone="warning">待整理</Badge> : null}
          {archived ? <Badge tone="outline">已归档</Badge> : null}
          {archived ? (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => restoreMutation.mutate(episode.id)}
              loading={restoreMutation.isPending && restoreMutation.variables === episode.id}
              icon={<RotateCcw size={11} />}
            >
              恢复
            </Button>
          ) : null}
        </div>
        <div className="mt-1 text-[11px] text-[var(--text-3)]">
          {formatDateTime(episode.occurredAt || episode.date || episode.createdAt)}
          {episode.topic ? ` · ${episode.topic}` : ""}
          {episode.source ? ` · ${episode.source}` : ""}
        </div>
        {episode.summary || episode.body ? (
          <button
            type="button"
            onClick={() => onOpenDetail(episodeToItem(episode))}
            className="mt-1.5 block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <p className="line-clamp-4 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
              {episode.summary || episode.body}
            </p>
          </button>
        ) : null}
      </li>
    );
  };

  return (
    <Card>
      <CardHeader className="flex-col items-stretch gap-2 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <CardTitle>情景记录</CardTitle>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
            带时间戳的经历与每日记录；记忆整理会在这里沉淀对话内容。
          </p>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="relative w-full sm:w-52">
            <Search
              size={12}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索情景…"
              aria-label="搜索情景记录"
              className="h-8 pl-7 text-[12px]"
            />
          </div>
          <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">
            {filtered.length} 条
          </span>
        </div>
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
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Clock size={17} />}
            title={query ? "没有匹配的情景记录" : "还没有情景记录"}
            description="对话或记忆整理产生情景后，会按时间显示在这里。"
          />
        ) : (
          <ol className="space-y-2 border-l border-[var(--hairline-strong)] pl-3 sm:pl-4">
            {filtered.map(renderEpisode)}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
