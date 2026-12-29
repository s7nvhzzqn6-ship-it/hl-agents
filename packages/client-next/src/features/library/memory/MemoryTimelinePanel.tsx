import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Clock, Lock, Search } from "lucide-react";
import type { MemoryCategoryView, MemoryTimelineItem } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Select,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { MemoryBulkBar, type BulkAction } from "./MemoryBulkBar.tsx";
import {
  KIND_LABEL,
  categoryOf,
  dayLabel,
  groupByDay,
  shortDateTime,
  type TimelineKind,
} from "./helpers.ts";

export function MemoryTimelinePanel({
  botId,
  categories,
  onOpenDetail,
}: {
  botId: string;
  categories: readonly MemoryCategoryView[];
  onOpenDetail: (item: MemoryTimelineItem) => void;
}) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<TimelineKind>("all");
  const [categoryId, setCategoryId] = useState("");
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkCategory, setBulkCategory] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  const timelineQuery = useInfiniteQuery({
    queryKey: ["memory-timeline", botId, kind, categoryId, debouncedQ],
    queryFn: ({ pageParam }) =>
      api.memoryTimeline(botId, {
        kind,
        categoryId: categoryId || undefined,
        q: debouncedQ || undefined,
        limit: 30,
        cursor: pageParam ?? undefined,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(botId),
  });

  const batchMutation = useMutation({
    mutationFn: ({ action, ids, targetCategory }: { action: BulkAction; ids: string[]; targetCategory?: string }) =>
      api.memoryBatch(botId, {
        action,
        ids,
        ...(action === "classify" ? { categoryId: targetCategory } : {}),
      }),
    onSuccess: (result, variables) => {
      if (result.skipped.length > 0) {
        toast.success(`已处理 ${result.updated} 条，跳过 ${result.skipped.length} 条`);
      } else {
        toast.success(`已处理 ${result.updated} 条`);
      }
      setSelected(new Set());
      setSelectMode(false);
      invalidateMemory(queryClient, botId);
      if (variables.action === "classify") setBulkCategory("");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const items = useMemo(
    () => timelineQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [timelineQuery.data],
  );
  const total = timelineQuery.data?.pages[0]?.total ?? items.length;
  const hasFilters = Boolean(debouncedQ || categoryId || kind !== "all");

  const toggleSelected = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyBulk = (action: BulkAction) => {
    if (selected.size === 0) return;
    if (action === "classify" && !bulkCategory) {
      toast.error("请先选择目标分类");
      return;
    }
    if (action === "archive" && !window.confirm(`归档选中的 ${selected.size} 条记忆？可在变更记录中撤销。`)) {
      return;
    }
    batchMutation.mutate({
      action,
      ids: [...selected],
      targetCategory: bulkCategory || undefined,
    });
  };

  return (
    <div className="space-y-3">
      <Card>
        <CardContent className="space-y-2.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search
                size={12}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
              />
              <Input
                value={q}
                onChange={(event) => setQ(event.target.value)}
                placeholder="搜索记忆内容、分类…"
                aria-label="搜索时间线"
                className="h-8 pl-7 text-[12px]"
              />
            </div>
            <Select
              value={kind}
              onChange={(event) => setKind(event.target.value as TimelineKind)}
              aria-label="类型筛选"
              className="h-8 w-auto max-w-full text-[12px]"
            >
              <option value="all">全部类型</option>
              <option value="fact">事实</option>
              <option value="episode">经历</option>
              <option value="journal">每日记录</option>
            </Select>
            <Select
              value={categoryId}
              onChange={(event) => setCategoryId(event.target.value)}
              aria-label="分类筛选"
              className="h-8 w-auto max-w-full text-[12px]"
            >
              <option value="">全部分类</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </Select>
            <Button
              variant={selectMode ? "primary" : "secondary"}
              size="sm"
              onClick={() => {
                setSelectMode((value) => !value);
                setSelected(new Set());
              }}
            >
              {selectMode ? "退出多选" : "多选"}
            </Button>
            <span className="text-[11.5px] text-[var(--text-3)]">共 {total} 条</span>
          </div>
          {selectMode ? (
            <MemoryBulkBar
              count={selected.size}
              categories={categories}
              category={bulkCategory}
              busy={batchMutation.isPending}
              onCategory={setBulkCategory}
              onAction={applyBulk}
              onClear={() => {
                setSelected(new Set());
                setSelectMode(false);
              }}
            />
          ) : null}
        </CardContent>
      </Card>

      {timelineQuery.isLoading && items.length === 0 ? (
        <LoadingState label="正在加载记忆时间线…" />
      ) : timelineQuery.isError && items.length === 0 ? (
        <ErrorState
          title="时间线加载失败"
          message={errorMessage(timelineQuery.error)}
          onRetry={() => void timelineQuery.refetch()}
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Clock size={18} />}
          title={hasFilters ? "没有匹配的记忆" : "还没有记忆"}
          description={
            hasFilters
              ? "换一个关键词、类型或分类再试试。"
              : "对助手说「记住……」或在这里添加一条，自动整理会把对话归纳进时间线。"
          }
        />
      ) : (
        <div className="space-y-4">
          {groupByDay(items).map(([day, dayItems]) => (
            <section key={day} className="space-y-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[12.5px] font-semibold text-[var(--text-1)]">{dayLabel(day)}</h3>
                <span className="text-[11px] text-[var(--text-3)]">{dayItems.length} 条</span>
              </div>
              <ol className="ml-1 space-y-2 border-l border-[var(--hairline-strong)] pl-3 sm:ml-2 sm:pl-4">
                {dayItems.map((item) => {
                  const category = categoryOf(categories, item.categoryId);
                  const pending =
                    item.kind === "episode" && item.episode?.tidyState === "pending";
                  const isSelected = selected.has(item.id);
                  return (
                    <li key={item.kind + ":" + item.id} className="relative">
                      <span
                        className="absolute -left-[18px] top-3 h-2 w-2 rounded-full ring-2 ring-[var(--canvas)] sm:-left-[22px]"
                        style={{ backgroundColor: category?.color || "var(--text-3)" }}
                      />
                      <div
                        className={
                          "flex items-start gap-2.5 rounded-xl border bg-[var(--surface-1)] px-3 py-2.5 transition " +
                          (isSelected
                            ? "border-[color-mix(in_srgb,var(--accent)_50%,var(--hairline))]"
                            : "border-[var(--hairline)] hover:border-[var(--hairline-strong)]")
                        }
                      >
                        {selectMode ? (
                          <Checkbox
                            checked={isSelected}
                            onCheckedChange={() => toggleSelected(item.id)}
                            aria-label={"选择 " + item.title}
                            className="mt-1"
                          />
                        ) : null}
                        <button
                          type="button"
                          onClick={() => onOpenDetail(item)}
                          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                        >
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-3)]">
                            <span>{shortDateTime(item.occurredAt)}</span>
                            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[var(--text-2)]">
                              <span
                                className="inline-block h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: category?.color || "var(--text-3)" }}
                              />
                              {category?.name ?? "未分类"}
                            </span>
                            <span>{KIND_LABEL[item.kind] ?? item.kind}</span>
                            {pending ? <Badge tone="warning">待整理</Badge> : null}
                            {item.locked ? (
                              <span className="inline-flex items-center gap-0.5">
                                <Lock size={10} />
                                已锁定
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 truncate text-[13px] font-medium text-[var(--text-1)]">
                            {item.title}
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-[12px] leading-5 text-[var(--text-2)]">
                            {item.summary}
                          </p>
                          {item.sources.length > 0 ? (
                            <div className="mt-1 text-[11px] text-[var(--text-3)]">
                              {item.sources.length} 个来源回合
                            </div>
                          ) : null}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
          {timelineQuery.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void timelineQuery.fetchNextPage()}
                loading={timelineQuery.isFetchingNextPage}
                icon={<ChevronDown size={12} />}
              >
                加载更早的记忆
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
