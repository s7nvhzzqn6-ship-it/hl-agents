import type { MemoryCategoryView } from "@hl/contracts";
import { Button, Select } from "../../../ui/index.ts";

export type BulkAction = "classify" | "lock" | "unlock" | "archive" | "restore";

export function MemoryBulkBar({
  count,
  categories,
  category,
  busy,
  onCategory,
  onAction,
  onClear,
}: {
  count: number;
  categories: readonly MemoryCategoryView[];
  category: string;
  busy: boolean;
  onCategory: (value: string) => void;
  onAction: (action: BulkAction) => void;
  onClear: () => void;
}) {
  return (
    <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--elevated)] px-3 py-2 text-[12px] shadow-[var(--shadow-2)]">
      <span className="font-medium text-[var(--text-1)]">已选 {count} 条</span>
      <Select
        value={category}
        onChange={(event) => onCategory(event.target.value)}
        aria-label="批量移动到分类"
        className="h-7 w-auto min-w-[110px] text-[11.5px]"
      >
        <option value="">选择分类…</option>
        {categories.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
          </option>
        ))}
      </Select>
      <Button
        variant="secondary"
        size="xs"
        disabled={busy || count === 0 || !category}
        onClick={() => onAction("classify")}
      >
        改分类
      </Button>
      <Button variant="secondary" size="xs" disabled={busy || count === 0} onClick={() => onAction("lock")}>
        锁定
      </Button>
      <Button variant="secondary" size="xs" disabled={busy || count === 0} onClick={() => onAction("unlock")}>
        解锁
      </Button>
      <Button variant="secondary" size="xs" disabled={busy || count === 0} onClick={() => onAction("restore")}>
        恢复
      </Button>
      <Button
        variant="danger-ghost"
        size="xs"
        disabled={busy || count === 0}
        onClick={() => onAction("archive")}
      >
        归档
      </Button>
      <Button variant="ghost" size="xs" className="ml-auto" onClick={onClear}>
        取消
      </Button>
    </div>
  );
}
