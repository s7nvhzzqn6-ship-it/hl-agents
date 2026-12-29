import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Lock, Pencil, Plus, RotateCcw, Search, Sparkles, Trash2, Unlock, X } from "lucide-react";
import type { FactView, MemoryCategoryView, MemoryTimelineItem } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Select,
  Textarea,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { MemoryBulkBar, type BulkAction } from "./MemoryBulkBar.tsx";
import { categoryOf, factToItem, shortDateTime } from "./helpers.ts";

const SOURCE_LABEL: Record<FactView["source"], string> = {
  user_explicit: "用户明确",
  repeated: "重复出现",
  inferred: "推断",
};

export function MemoryFactsPanel({
  botId,
  categories,
  onOpenDetail,
  onManageCategories,
}: {
  botId: string;
  categories: readonly MemoryCategoryView[];
  onOpenDetail: (item: MemoryTimelineItem) => void;
  onManageCategories: () => void;
}) {
  const queryClient = useQueryClient();
  const [newFact, setNewFact] = useState("");
  const [newFactCategory, setNewFactCategory] = useState("");
  const [factFilter, setFactFilter] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [forgetFact, setForgetFact] = useState<FactView | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkCategory, setBulkCategory] = useState("");
  const [busyFactId, setBusyFactId] = useState<string | null>(null);

  const factsQuery = useQuery({
    queryKey: ["memory-facts", botId],
    queryFn: () => api.botMemoryFacts(botId),
    enabled: Boolean(botId),
  });

  const refresh = () => invalidateMemory(queryClient, botId);

  const addFactMutation = useMutation({
    mutationFn: () =>
      api.createBotFact(botId, {
        body: newFact.trim(),
        categoryId: newFactCategory || undefined,
      }),
    onSuccess: () => {
      setNewFact("");
      refresh();
      toast.success("已添加记忆");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const editFactMutation = useMutation({
    mutationFn: ({ factId, body }: { factId: string; body: string }) =>
      api.updateBotFactFields(botId, factId, { body }),
    onSuccess: () => {
      setEditingId(null);
      setEditDraft("");
      refresh();
      toast.success("记忆已更新");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const patchFactMutation = useMutation({
    mutationFn: ({
      factId,
      patch,
    }: {
      factId: string;
      patch: { categoryId?: string; locked?: boolean };
    }) => api.updateBotFactFields(botId, factId, patch),
    onMutate: ({ factId }) => setBusyFactId(factId),
    onSuccess: () => refresh(),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => setBusyFactId(null),
  });

  const forgetMutation = useMutation({
    mutationFn: (factId: string) => api.forgetBotFact(botId, factId),
    onSuccess: () => {
      setForgetFact(null);
      refresh();
      toast.success("已遗忘该条记忆，可在已归档中恢复");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const restoreMutation = useMutation({
    mutationFn: (factId: string) => api.restoreBotFact(botId, factId),
    onSuccess: () => {
      refresh();
      toast.success("已恢复");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const batchMutation = useMutation({
    mutationFn: ({ action, ids, targetCategory }: { action: BulkAction; ids: string[]; targetCategory?: string }) =>
      api.memoryBatch(botId, {
        action,
        ids,
        ...(action === "classify" ? { categoryId: targetCategory } : {}),
      }),
    onSuccess: (result) => {
      toast.success(
        result.skipped.length > 0
          ? `已处理 ${result.updated} 条，跳过 ${result.skipped.length} 条`
          : `已处理 ${result.updated} 条`,
      );
      setSelected(new Set());
      setSelectMode(false);
      setBulkCategory("");
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const facts = factsQuery.data?.facts ?? [];
  const activeFacts = useMemo(() => facts.filter((fact) => fact.status === "active"), [facts]);
  const archivedFacts = useMemo(() => facts.filter((fact) => fact.status !== "active"), [facts]);

  const visibleFacts = useMemo(() => {
    const term = factFilter.trim().toLowerCase();
    if (!term) return activeFacts;
    return activeFacts.filter((fact) => {
      const category = categoryOf(categories, fact.categoryId);
      return (
        fact.body.toLowerCase().includes(term) ||
        fact.key.toLowerCase().includes(term) ||
        (category?.name ?? "").toLowerCase().includes(term)
      );
    });
  }, [activeFacts, categories, factFilter]);

  const groupedFacts = useMemo(() => {
    const groups = categories
      .map((category) => ({
        category,
        facts: visibleFacts.filter((fact) => fact.categoryId === category.id),
      }))
      .filter((group) => group.facts.length > 0);
    const grouped = new Set(groups.flatMap((group) => group.facts.map((fact) => fact.id)));
    const rest = visibleFacts.filter((fact) => !grouped.has(fact.id));
    return { groups, rest };
  }, [categories, visibleFacts]);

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
    if (action === "archive" && !window.confirm(`归档选中的 ${selected.size} 条事实？`)) return;
    batchMutation.mutate({
      action,
      ids: [...selected],
      targetCategory: bulkCategory || undefined,
    });
  };

  const renderFact = (fact: FactView) => {
    const category = categoryOf(categories, fact.categoryId);
    const locked = fact.locked ?? fact.source === "user_explicit";
    const editing = editingId === fact.id;
    const isSelected = selected.has(fact.id);
    const busy = busyFactId === fact.id;
    return (
      <div
        key={fact.id}
        className={
          "rounded-xl border bg-[var(--surface-1)] p-3 transition " +
          (isSelected
            ? "border-[color-mix(in_srgb,var(--accent)_50%,var(--hairline))]"
            : "border-[var(--hairline)]")
        }
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {selectMode ? (
            <Checkbox
              checked={isSelected}
              onCheckedChange={() => toggleSelected(fact.id)}
              aria-label={"选择 " + fact.body.slice(0, 12)}
            />
          ) : null}
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[11px] text-[var(--text-2)]">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: category?.color || "var(--text-3)" }}
            />
            {category?.name ?? "未分类"}
          </span>
          <span className="text-[11px] text-[var(--text-3)]">{shortDateTime(fact.updatedAt)}</span>
          <div className="ml-auto flex flex-wrap items-center gap-0.5">
            <Button
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => patchFactMutation.mutate({ factId: fact.id, patch: { locked: !locked } })}
              icon={locked ? <Lock size={11} /> : <Unlock size={11} />}
            >
              {locked ? "已锁定" : "未锁定"}
            </Button>
            {!editing ? (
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
            ) : null}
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

        {editing ? (
          <div className="mt-2 space-y-2">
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
                  editFactMutation.mutate({ factId: fact.id, body: editDraft.trim() });
                }}
                loading={editFactMutation.isPending && editFactMutation.variables?.factId === fact.id}
                disabled={!editDraft.trim()}
                icon={<Check size={11} />}
              >
                保存
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onOpenDetail(factToItem(fact, categories))}
            className="mt-1.5 block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <p className="break-words text-[12.5px] leading-5 text-[var(--text-1)]">{fact.body}</p>
            {fact.key ? (
              <div className="mt-1 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                {fact.key}
              </div>
            ) : null}
          </button>
        )}

        {!editing ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-3)]">
            <Badge tone="neutral">{SOURCE_LABEL[fact.source]}</Badge>
            {locked ? <Badge tone="outline">已锁定</Badge> : null}
            {fact.volatility === "evolving" ? <Badge tone="outline">演化中</Badge> : null}
            <Select
              value={fact.categoryId ?? ""}
              onChange={(event) => {
                if (!event.target.value) return;
                patchFactMutation.mutate({
                  factId: fact.id,
                  patch: { categoryId: event.target.value },
                });
              }}
              disabled={busy}
              aria-label="移动到分类"
              className="ml-auto h-6 w-auto max-w-[150px] px-1.5 text-[11px]"
            >
              {categories.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </div>
    );
  };

  return (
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
                  if (newFact.trim()) addFactMutation.mutate();
                }
              }}
              placeholder="快速添加：记住一条内容…"
              aria-label="快速添加记忆"
              className="h-8 min-w-0 flex-1 text-[12px]"
            />
            <Select
              value={newFactCategory}
              onChange={(event) => setNewFactCategory(event.target.value)}
              aria-label="新记忆分类"
              className="h-8 w-auto text-[12px]"
            >
              <option value="">自动分类</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </Select>
            <Button
              variant="primary"
              size="sm"
              onClick={() => addFactMutation.mutate()}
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
        <CardContent className="space-y-3">
          <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
            手动添加的内容默认锁定，不会自动改写或归档；可在卡片上解锁交给自动整理。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onManageCategories}>
              管理分类
            </Button>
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
            <span className="text-[11.5px] text-[var(--text-3)]">
              生效 {activeFacts.length} 条 · 已遗忘/已归档 {archivedFacts.length} 条
            </span>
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
          icon={<Sparkles size={18} />}
          title="还没有长期事实"
          description="在上方输入一条记忆，或直接对助手说「记住……」。"
        />
      ) : visibleFacts.length === 0 ? (
        <p className="py-8 text-center text-[12px] text-[var(--text-3)]">没有匹配的事实</p>
      ) : (
        <div className="space-y-3">
          {groupedFacts.groups.map(({ category, facts: groupFacts }) => (
            <Card key={category.id} className="p-3">
              <div className="mb-2 flex items-center gap-1.5">
                <span
                  className="inline-block h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: category.color || "var(--text-3)" }}
                />
                <h3 className="text-[12.5px] font-semibold text-[var(--text-1)]">{category.name}</h3>
                <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10.5px] text-[var(--text-3)]">
                  {groupFacts.length}
                </span>
                {category.description ? (
                  <span className="truncate text-[11px] text-[var(--text-3)]">
                    {category.description}
                  </span>
                ) : null}
              </div>
              <div className="grid gap-2 lg:grid-cols-2">{groupFacts.map(renderFact)}</div>
            </Card>
          ))}
          {groupedFacts.rest.length > 0 ? (
            <Card className="p-3">
              <h3 className="mb-2 text-[12.5px] font-semibold text-[var(--text-1)]">其他</h3>
              <div className="grid gap-2 lg:grid-cols-2">{groupedFacts.rest.map(renderFact)}</div>
            </Card>
          ) : null}

          {archivedFacts.length > 0 ? (
            <Card className="p-3">
              <button
                type="button"
                onClick={() => setShowArchived((value) => !value)}
                className="flex w-full items-center justify-between text-left text-[12.5px] font-medium text-[var(--text-2)]"
              >
                <span>已遗忘 / 已归档 {archivedFacts.length} 条</span>
                <span className="flex items-center gap-1 text-[11.5px] text-[var(--text-3)]">
                  {showArchived ? "收起" : "展开"}
                  <ChevronDown
                    size={12}
                    className={showArchived ? "rotate-180 transition" : "transition"}
                  />
                </span>
              </button>
              {showArchived ? (
                <div className="mt-2 space-y-1.5">
                  {archivedFacts.slice(0, 60).map((fact) => (
                    <div
                      key={fact.id}
                      className="flex items-start gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] text-[var(--text-3)]">
                          事实 · {shortDateTime(fact.validTo ?? fact.updatedAt)}
                        </div>
                        <p className="break-words text-[12px] text-[var(--text-2)] line-through">
                          {fact.body}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => restoreMutation.mutate(fact.id)}
                        loading={restoreMutation.isPending && restoreMutation.variables === fact.id}
                        icon={<RotateCcw size={11} />}
                      >
                        恢复
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </Card>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={forgetFact !== null}
        onOpenChange={(open) => {
          if (!open && !forgetMutation.isPending) setForgetFact(null);
        }}
        title="遗忘这条记忆？"
        description={
          forgetFact
            ? `「${forgetFact.body.slice(0, 80)}${forgetFact.body.length > 80 ? "…" : ""}」将不再作为长期事实使用，可在「已遗忘 / 已归档」或变更记录中恢复。`
            : undefined
        }
        confirmLabel="遗忘"
        destructive
        busy={forgetMutation.isPending}
        onConfirm={() => {
          if (forgetFact) forgetMutation.mutate(forgetFact.id);
        }}
      />
    </div>
  );
}
