import { useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Clock, Pencil, Sparkles, Undo2 } from "lucide-react";
import type { MemoryHistoryRowView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
  Select,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { ACTOR_LABEL, dayLabel, shortDateTime } from "./helpers.ts";

type ActorFilter = "all" | "tidy" | "user" | "undo";

function rowDay(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at.slice(0, 10) : date.toLocaleDateString("sv-SE");
}

export function MemoryHistoryPanel({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const [actor, setActor] = useState<ActorFilter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);

  const historyQuery = useInfiniteQuery({
    queryKey: ["memory-history", botId],
    queryFn: ({ pageParam }) =>
      api.memoryHistory(botId, { limit: 100, cursor: pageParam ?? undefined }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(botId),
  });

  const undoMutation = useMutation({
    mutationFn: (rowId: string) => api.undoMemoryHistory(botId, rowId),
    onSuccess: (result) => {
      invalidateMemory(queryClient, botId);
      toast.success(
        result.skipped.length > 0
          ? `已撤销 ${result.undone} 项，跳过 ${result.skipped.length} 项：${result.skipped[0]}`
          : `已撤销 ${result.undone} 项，可再次撤销恢复`,
      );
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const rows = useMemo(
    () => historyQuery.data?.pages.flatMap((page) => page.rows) ?? [],
    [historyQuery.data],
  );
  const filtered = useMemo(
    () => (actor === "all" ? rows : rows.filter((row) => row.actor === actor)),
    [actor, rows],
  );
  const grouped = useMemo(() => {
    const map = new Map<string, MemoryHistoryRowView[]>();
    for (const row of filtered) {
      const day = rowDay(row.at);
      const list = map.get(day);
      if (list) list.push(row);
      else map.set(day, [row]);
    }
    return [...map.entries()];
  }, [filtered]);

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <CardTitle>变更记录</CardTitle>
            <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
              手动编辑、自动整理与撤销都会记在这里；可撤销的变更支持一键回滚。
            </p>
          </div>
          <Select
            value={actor}
            onChange={(event) => setActor(event.target.value as ActorFilter)}
            aria-label="按操作者筛选变更"
            className="h-8 w-auto max-w-full text-[12px]"
          >
            <option value="all">全部来源</option>
            <option value="tidy">自动整理</option>
            <option value="user">我</option>
            <option value="undo">撤销</option>
          </Select>
          <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">
            共 {filtered.length} 条 · 已加载 {rows.length} 条
          </span>
        </CardHeader>
      </Card>

      {historyQuery.isLoading && rows.length === 0 ? (
        <LoadingState label="正在加载变更记录…" />
      ) : historyQuery.isError && rows.length === 0 ? (
        <ErrorState
          title="变更记录加载失败"
          message={errorMessage(historyQuery.error)}
          onRetry={() => void historyQuery.refetch()}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Clock size={17} />}
          title="还没有变更记录"
          description="手动编辑、自动整理和撤销都会记在这里。"
        />
      ) : (
        <div className="space-y-4">
          {grouped.map(([day, dayRows]) => (
            <section key={day} className="space-y-1.5">
              <h3 className="text-[12.5px] font-semibold text-[var(--text-1)]">
                {dayLabel(day)}
              </h3>
              <Card className="overflow-hidden">
                {dayRows.map((row) => {
                  const open = expanded === row.id;
                  return (
                    <div key={row.id} className="border-b border-[var(--hairline)] last:border-0">
                      <div className="flex items-start gap-2.5 px-3 py-2.5 transition hover:bg-[var(--surface-2)]">
                        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]">
                          {row.actor === "tidy" ? (
                            <Sparkles size={11} />
                          ) : row.actor === "undo" ? (
                            <Undo2 size={11} />
                          ) : (
                            <Pencil size={11} />
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => setExpanded(open ? null : row.id)}
                          aria-expanded={open}
                          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                        >
                          <div
                            className={
                              "text-[12.5px] text-[var(--text-1)] " +
                              (row.undone ? "line-through opacity-60" : "")
                            }
                          >
                            {row.summary}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                            <span>{ACTOR_LABEL[row.actor] ?? row.actor}</span>
                            <span>{shortDateTime(row.at)}</span>
                            {row.undone ? <Badge tone="outline">已撤销</Badge> : null}
                            {row.skipped?.length ? (
                              <Badge tone="warning">跳过 {row.skipped.length} 项</Badge>
                            ) : null}
                          </div>
                        </button>
                        {row.undoable && !row.undone ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => undoMutation.mutate(row.id)}
                            loading={undoMutation.isPending && undoMutation.variables === row.id}
                            disabled={undoMutation.isPending}
                            icon={<Undo2 size={11} />}
                          >
                            撤销
                          </Button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => setExpanded(open ? null : row.id)}
                          aria-label={open ? "收起变更详情" : "展开变更详情"}
                          className="flex h-7 w-6 shrink-0 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-3)]"
                        >
                          <ChevronDown size={12} className={open ? "rotate-180 transition" : "transition"} />
                        </button>
                      </div>
                      {open ? (
                        <div className="space-y-2 border-t border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 sm:pl-12">
                          {row.changes.length === 0 ? (
                            <p className="text-[11.5px] text-[var(--text-3)]">这次变更没有详细差异。</p>
                          ) : (
                            row.changes.map((change, index) => (
                              <div
                                key={change.id + ":" + index}
                                className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[11.5px]"
                              >
                                <div className="text-[var(--text-2)]">{change.summary}</div>
                                {change.beforeText ? (
                                  <div className="mt-1 whitespace-pre-wrap break-words text-[var(--danger)]">
                                    − {change.beforeText}
                                  </div>
                                ) : null}
                                {change.afterText ? (
                                  <div className="mt-0.5 whitespace-pre-wrap break-words text-[var(--success)]">
                                    + {change.afterText}
                                  </div>
                                ) : null}
                              </div>
                            ))
                          )}
                          {row.skipped?.length ? (
                            <div className="space-y-0.5 text-[11.5px] text-[var(--warning)]">
                              {row.skipped.map((reason, index) => (
                                <div key={index}>跳过：{reason}</div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </Card>
            </section>
          ))}
          {historyQuery.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void historyQuery.fetchNextPage()}
                loading={historyQuery.isFetchingNextPage}
                icon={<ChevronDown size={12} />}
              >
                加载更早的变更
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
