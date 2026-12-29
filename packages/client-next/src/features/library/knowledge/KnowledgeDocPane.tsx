import {
  Archive,
  ArchiveRestore,
  Download,
  FileText,
  FolderInput,
  History,
  Lock,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import type { KnowledgeDocView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../../ui/index.ts";
import { MarkdownBody } from "../../../ui/patterns/index.ts";
import { formatRelative } from "../shared.tsx";
import {
  CONFIDENCE_LABEL,
  STATUS_LABEL,
  TYPE_LABEL,
  statusTone,
} from "./helpers.ts";

export function KnowledgeDocPane({
  botId,
  selectedDoc,
  loading,
  error,
  onRetry,
  onEdit,
  onArchive,
  onRestore,
  onDelete,
  onRename,
  onMove,
  onHistory,
  onNew,
  onCopyId,
}: {
  botId: string;
  selectedDoc: KnowledgeDocView | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onEdit: (doc: KnowledgeDocView) => void;
  onArchive: (doc: KnowledgeDocView) => void;
  onRestore: (doc: KnowledgeDocView) => void;
  onDelete: (doc: KnowledgeDocView) => void;
  onRename: (doc: KnowledgeDocView) => void;
  onMove: (doc: KnowledgeDocView) => void;
  onHistory: (doc: KnowledgeDocView) => void;
  onNew: () => void;
  onCopyId: (id: string) => void;
}) {
  return (
    <Card className="min-h-[420px] overflow-hidden">
      {!selectedDoc ? (
        <div className="flex min-h-[420px] items-center justify-center p-6">
          <EmptyState
            icon={<FileText size={18} />}
            title="选择一篇知识"
            description="从左侧选择文档查看正文，或新建一篇记录经验与操作流程。"
            action={
              <Button variant="primary" onClick={onNew} icon={<Plus size={12} />}>
                新建知识
              </Button>
            }
          />
        </div>
      ) : (
        <div className="flex h-full flex-col">
          <div className="flex flex-wrap items-start gap-2 border-b border-[var(--hairline)] px-4 py-3">
            <div className="min-w-0 flex-1">
              <h2 className="break-words text-[15px] font-semibold text-[var(--text-1)]">
                {selectedDoc.title}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                <Badge tone="neutral">{TYPE_LABEL[selectedDoc.type]}</Badge>
                <Badge tone={statusTone(selectedDoc.status)}>
                  {STATUS_LABEL[selectedDoc.status]}
                </Badge>
                <Badge tone="outline">置信度 {CONFIDENCE_LABEL[selectedDoc.confidence]}</Badge>
                {selectedDoc.lockedByUser ? (
                  <Badge tone="warning">
                    <Lock size={10} />
                    已锁定
                  </Badge>
                ) : null}
                {selectedDoc.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)]"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
              <button
                type="button"
                onClick={() => onCopyId(selectedDoc.id)}
                title="点击复制文档 ID"
                className="mt-1 block max-w-full break-all text-left font-mono text-[10.5px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                {selectedDoc.id} · 更新于 {formatRelative(selectedDoc.updatedAt)} ·{" "}
                {selectedDoc.updatedBy === "bot" ? "Bot" : "用户"}更新
              </button>
            </div>
            <div className="flex w-full flex-wrap items-center gap-1 sm:w-auto sm:shrink-0">
              <Button variant="secondary" size="sm" onClick={() => onEdit(selectedDoc)} icon={<Pencil size={12} />}>
                编辑
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onRename(selectedDoc)} icon={<Pencil size={12} />}>
                重命名
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onMove(selectedDoc)} icon={<FolderInput size={12} />}>
                移动
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onHistory(selectedDoc)} icon={<History size={12} />}>
                历史
              </Button>
              <a
                href={api.knowledgeExportUrl(botId, { format: "md", doc: selectedDoc.id })}
                download
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-2.5 text-[12px] font-medium text-[var(--text-1)] transition hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
              >
                <Download size={12} />
                导出 MD
              </a>
              {selectedDoc.status === "archived" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onRestore(selectedDoc)}
                  icon={<ArchiveRestore size={12} />}
                >
                  恢复
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onArchive(selectedDoc)}
                  icon={<Archive size={12} />}
                >
                  归档
                </Button>
              )}
              <Button
                variant="danger-ghost"
                size="sm"
                onClick={() => onDelete(selectedDoc)}
                icon={<Trash2 size={12} />}
              >
                删除
              </Button>
            </div>
          </div>
          <div className="thin-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4">
            {loading && !selectedDoc.body ? (
              <LoadingState label="正在读取正文…" />
            ) : error && !selectedDoc.body ? (
              <ErrorState title="正文加载失败" message={error} onRetry={onRetry} />
            ) : selectedDoc.body.trim() ? (
              <div className="thin-scroll min-w-0 max-w-full overflow-x-auto">
                <MarkdownBody text={selectedDoc.body} />
              </div>
            ) : (
              <p className="text-[12.5px] text-[var(--text-3)]">这篇知识还没有正文。</p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
