import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { MemoryCategoryView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Button,
  ConfirmDialog,
  FieldLabel,
  IconButton,
  Input,
  Modal,
  Select,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { CATEGORY_COLORS, UNCATEGORIZED } from "./helpers.ts";

export function MemoryCategoryManagerModal({
  botId,
  open,
  categories,
  onClose,
}: {
  botId: string;
  open: boolean;
  categories: readonly MemoryCategoryView[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<MemoryCategoryView[]>([]);
  const [deleteConfirm, setDeleteConfirm] = useState<MemoryCategoryView | null>(null);
  const [moveTo, setMoveTo] = useState<string>(UNCATEGORIZED);

  useEffect(() => {
    if (!open) return;
    setDraft(categories.map((category) => ({ ...category })));
    setMoveTo(
      categories.find((category) => category.id === UNCATEGORIZED)?.id ??
        categories[0]?.id ??
        UNCATEGORIZED,
    );
  }, [open, categories]);

  const update = (index: number, patch: Partial<MemoryCategoryView>) => {
    setDraft((current) =>
      current.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)),
    );
  };

  const move = (from: number, to: number) => {
    setDraft((current) => {
      if (to < 0 || to >= current.length) return current;
      const next = [...current];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next.map((entry, index) => ({ ...entry, order: index }));
    });
  };

  const saveMutation = useMutation({
    mutationFn: () =>
      api.saveMemoryCategories(
        botId,
        draft
          .filter((category) => category.id !== UNCATEGORIZED)
          .map((category, index) => ({ ...category, order: index })),
      ),
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success("分类已保存");
      onClose();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (category: MemoryCategoryView) =>
      api.deleteMemoryCategory(botId, category.id, moveTo || undefined),
    onSuccess: (result) => {
      setDraft(result.categories.map((entry) => ({ ...entry })));
      setDeleteConfirm(null);
      invalidateMemory(queryClient, botId);
      toast.success(
        result.moved > 0 ? `分类已删除，${result.moved} 条记忆已移动` : "分类已删除",
      );
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const busy = saveMutation.isPending || deleteMutation.isPending;

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) onClose();
        }}
        title="管理记忆分类"
        description="调整名称、说明、颜色与顺序；删除分类时会把其下记忆移动到所选分类，可在变更记录中撤销。"
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => saveMutation.mutate()}
              loading={saveMutation.isPending}
              disabled={busy}
            >
              保存分类
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                const id = `cat-${Date.now().toString(36)}`;
                setDraft((current) => {
                  const next = [...current];
                  const uncategorizedIndex = next.findIndex((entry) => entry.id === UNCATEGORIZED);
                  const index = uncategorizedIndex >= 0 ? uncategorizedIndex : next.length;
                  next.splice(index, 0, {
                    id,
                    name: "新分类",
                    color: CATEGORY_COLORS[next.length % CATEGORY_COLORS.length]!,
                    order: index,
                  });
                  return next.map((entry, at) => ({ ...entry, order: at }));
                });
              }}
              icon={<Plus size={11} />}
            >
              新增分类
            </Button>
            <div className="ml-auto min-w-[160px]">
              <FieldLabel htmlFor="category-delete-move">删除后移动到</FieldLabel>
              <Select
                id="category-delete-move"
                value={moveTo}
                onChange={(event) => setMoveTo(event.target.value)}
                disabled={busy}
                className="h-8 text-[12px]"
              >
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            {draft.map((category, index) => {
              const fixed = category.id === UNCATEGORIZED;
              return (
                <div
                  key={category.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-2"
                >
                  <div className="flex items-center gap-1">
                    {CATEGORY_COLORS.map((color, colorIndex) => (
                      <button
                        key={color + colorIndex}
                        type="button"
                        aria-label={`分类颜色 ${colorIndex + 1}`}
                        disabled={fixed}
                        onClick={() => update(index, { color })}
                        className={
                          "h-4 w-4 rounded-full transition disabled:opacity-40 " +
                          (category.color === color
                            ? "ring-2 ring-[var(--focus)] ring-offset-1"
                            : "opacity-70 hover:opacity-100")
                        }
                        style={{ backgroundColor: color }}
                      />
                    ))}
                  </div>
                  <Input
                    value={category.name}
                    onChange={(event) =>
                      update(index, { name: event.target.value.slice(0, 24) })
                    }
                    disabled={fixed || busy}
                    aria-label="分类名称"
                    className="h-8 w-28 text-[12px]"
                  />
                  <Input
                    value={category.description ?? ""}
                    onChange={(event) =>
                      update(index, { description: event.target.value.slice(0, 120) })
                    }
                    disabled={fixed || busy}
                    placeholder="分类说明（可选）"
                    aria-label="分类说明"
                    className="h-8 min-w-[140px] flex-1 text-[12px]"
                  />
                  {!fixed ? (
                    <span className="flex items-center gap-0.5">
                      <IconButton
                        label="上移分类"
                        size="sm"
                        disabled={index === 0 || busy}
                        onClick={() => move(index, index - 1)}
                      >
                        <ArrowUp size={12} />
                      </IconButton>
                      <IconButton
                        label="下移分类"
                        size="sm"
                        disabled={index === draft.length - 1 || busy}
                        onClick={() => move(index, index + 1)}
                      >
                        <ArrowDown size={12} />
                      </IconButton>
                      <IconButton
                        label={`删除分类 ${category.name}`}
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => setDeleteConfirm(category)}
                      >
                        <Trash2 size={12} />
                      </IconButton>
                    </span>
                  ) : (
                    <span className="text-[11px] text-[var(--text-3)]">未分类（固定）</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteConfirm !== null}
        onOpenChange={(next) => {
          if (!next && !deleteMutation.isPending) setDeleteConfirm(null);
        }}
        title="删除分类？"
        description={
          deleteConfirm
            ? `删除分类「${deleteConfirm.name}」？其下记忆将移动到「${
                categories.find((entry) => entry.id === moveTo)?.name ?? "未分类"
              }」，可在变更记录中撤销。`
            : undefined
        }
        confirmLabel="删除分类"
        destructive
        busy={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteConfirm) deleteMutation.mutate(deleteConfirm);
        }}
      />
    </>
  );
}
