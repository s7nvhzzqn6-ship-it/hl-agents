import { isValidElement, type ReactNode } from "react";
import type {
  KnowledgeConfidence,
  KnowledgeStatus,
  KnowledgeSuggestionView,
  KnowledgeType,
} from "@hl/contracts";

export const TYPES: KnowledgeType[] = ["pitfall", "runbook", "concept", "tool", "project"];

export const TYPE_DIR: Record<KnowledgeType, string> = {
  pitfall: "pitfalls",
  runbook: "runbooks",
  concept: "concepts",
  tool: "tools",
  project: "projects",
};

export const SUGGESTION_META: Record<
  KnowledgeSuggestionView["kind"],
  { label: string; chip: string }
> = {
  duplicate: { label: "可能重复", chip: "bg-amber-500/10 text-amber-700" },
  fragment: { label: "碎片知识", chip: "bg-sky-500/10 text-sky-700" },
  stale: { label: "长期未更新", chip: "bg-violet-500/10 text-violet-700" },
};

export function docFolder(id: string): string {
  return id.split("/").slice(1, -1).join("/");
}

export function inFolder(docId: string, folder: string | null): boolean {
  if (!folder) return true;
  if (folder === "_archive") return docId.startsWith("_archive/");
  const relative = folder.split("/").slice(1).join("/");
  return !docId.startsWith("_archive/") && docFolder(docId) === relative;
}

export function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

export function headingId(text: string): string {
  return "note-" + text.replace(/[^\w\u4e00-\u9fff]+/g, "-").slice(0, 48);
}

export function slugify(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return ascii || "doc-" + Date.now().toString(36);
}

export const TYPE_META: Record<KnowledgeType, { label: string; dot: string; chip: string; hint: string }> = {
  pitfall: {
    label: "踩坑",
    dot: "bg-rose-400",
    chip: "bg-rose-500/10 text-rose-700",
    hint: "现象、原因、正确做法与验证方式",
  },
  runbook: {
    label: "操作流程",
    dot: "bg-sky-400",
    chip: "bg-sky-500/10 text-sky-700",
    hint: "可复现的步骤清单与命令",
  },
  concept: {
    label: "概念判断",
    dot: "bg-violet-400",
    chip: "bg-violet-500/10 text-violet-700",
    hint: "术语边界与架构判断",
  },
  tool: {
    label: "工具经验",
    dot: "bg-emerald-400",
    chip: "bg-emerald-500/10 text-emerald-700",
    hint: "工具参数、限制与组合用法",
  },
  project: {
    label: "项目约束",
    dot: "bg-amber-400",
    chip: "bg-amber-500/10 text-amber-700",
    hint: "某个项目里长期成立的陷阱",
  },
};

export const STATUS_META: Record<KnowledgeStatus, { label: string; chip: string }> = {
  active: { label: "生效", chip: "bg-emerald-500/10 text-emerald-700" },
  draft: { label: "草稿", chip: "bg-zinc-500/10 text-zinc-600" },
  archived: { label: "归档", chip: "bg-black/[0.05] text-zinc-500" },
};

export const CONFIDENCE_LABEL: Record<KnowledgeConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

export const INDEX_INJECT_LIMIT = 2000;

export function formatWhen(value?: string): string {
  if (!value) return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const elapsed = Date.now() - date.getTime();
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 3_600_000) return Math.floor(elapsed / 60_000) + " 分钟前";
  if (elapsed < 86_400_000) return Math.floor(elapsed / 3_600_000) + " 小时前";
  if (elapsed < 7 * 86_400_000) return Math.floor(elapsed / 86_400_000) + " 天前";
  return date.toLocaleDateString();
}

export function formatDate(value: string, withTime = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

export function formatFull(value?: string): string {
  if (!value) return "未知";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function MenuItem({
  label,
  hint,
  danger = false,
  disabled = false,
  onClick,
}: {
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={
        "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] transition disabled:cursor-not-allowed disabled:opacity-40 " +
        (danger
          ? "text-rose-600 hover:bg-rose-500/10"
          : "text-zinc-700 hover:bg-black/[0.05]")
      }
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint ? <span className="shrink-0 text-[11.5px] text-zinc-400">{hint}</span> : null}
    </button>
  );
}

export function TypeChip({ type }: { type: KnowledgeType }) {
  const meta = TYPE_META[type];
  return (
    <span className={"rounded-full px-1.5 py-px text-[11.5px] " + meta.chip}>{meta.label}</span>
  );
}
