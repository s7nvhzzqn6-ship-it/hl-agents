import type {
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeFolderView,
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

export const TYPE_LABEL: Record<KnowledgeType, string> = {
  pitfall: "踩坑",
  runbook: "操作流程",
  concept: "概念判断",
  tool: "工具经验",
  project: "项目约束",
};

export const STATUS_LABEL: Record<KnowledgeStatus, string> = {
  active: "生效",
  draft: "草稿",
  archived: "归档",
};

export const CONFIDENCE_LABEL: Record<KnowledgeConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

export const SUGGESTION_META: Record<
  KnowledgeSuggestionView["kind"],
  { label: string; tone: "warning" | "info" | "brand" }
> = {
  duplicate: { label: "可能重复", tone: "warning" },
  fragment: { label: "碎片知识", tone: "info" },
  stale: { label: "长期未更新", tone: "brand" },
};

export const INDEX_INJECT_LIMIT = 2000;

export function docFolder(id: string): string {
  return id.split("/").slice(1, -1).join("/");
}

export function docParentFolder(doc: KnowledgeDocView): string {
  return doc.id.slice(0, doc.id.lastIndexOf("/"));
}

export function inFolder(docId: string, folderId: string | null): boolean {
  if (!folderId) return true;
  if (folderId === "_archive") return docId.startsWith("_archive/");
  const relative = folderId.split("/").slice(1).join("/");
  return !docId.startsWith("_archive/") && docFolder(docId) === relative;
}

export function folderLabel(folder: KnowledgeFolderView): string {
  return folder.path || folder.id;
}

export function folderParent(folderId: string): string {
  const index = folderId.lastIndexOf("/");
  return index <= 0 ? "" : folderId.slice(0, index);
}

export function folderBasename(folderId: string): string {
  const index = folderId.lastIndexOf("/");
  return index < 0 ? folderId : folderId.slice(index + 1);
}

export function statusTone(status: KnowledgeStatus): "success" | "neutral" | "outline" {
  if (status === "active") return "success";
  if (status === "draft") return "neutral";
  return "outline";
}
