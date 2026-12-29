import type { KeyboardEvent } from "react";
import { FileText, FolderCog, Lock, Plus, Search, X } from "lucide-react";
import type {
  KnowledgeDocView,
  KnowledgeFolderView,
  KnowledgeSearchResultView,
  KnowledgeSummaryView,
} from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  ErrorState,
  Input,
  LoadingState,
  Select,
} from "../../../ui/index.ts";
import { formatRelative } from "../shared.tsx";
import {
  STATUS_LABEL,
  TYPE_LABEL,
  folderLabel,
  statusTone,
} from "./helpers.ts";

export function KnowledgeDocList({
  docs,
  totalDocs,
  selectedId,
  onSelect,
  onNew,
  onOpenFolders,
  searchInput,
  onSearchInputChange,
  onSubmitSearch,
  onClearSearch,
  isSearching,
  searchResults,
  searchLoading,
  searchError,
  onRetrySearch,
  folders,
  currentFolder,
  onFolderChange,
  showArchived,
  onShowArchivedChange,
  summary,
}: {
  docs: KnowledgeDocView[];
  totalDocs: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onOpenFolders: () => void;
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  onSubmitSearch: () => void;
  onClearSearch: () => void;
  isSearching: boolean;
  searchResults: KnowledgeSearchResultView[];
  searchLoading: boolean;
  searchError: string | null;
  onRetrySearch: () => void;
  folders: KnowledgeFolderView[];
  currentFolder: string | null;
  onFolderChange: (folder: string | null) => void;
  showArchived: boolean;
  onShowArchivedChange: (value: boolean) => void;
  summary: KnowledgeSummaryView | undefined;
}) {
  const itemClass = (active: boolean) =>
    "block w-full rounded-xl border px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
    (active
      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
      : "border-transparent hover:bg-[var(--surface-2)]");

  return (
    <Card className="flex min-h-[420px] flex-col overflow-hidden">
      <CardHeader className="flex-col items-stretch gap-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>文档</CardTitle>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="xs" onClick={onOpenFolders} icon={<FolderCog size={11} />}>
              目录
            </Button>
            <Button variant="ghost" size="xs" onClick={onNew} icon={<Plus size={11} />}>
              新建
            </Button>
          </div>
        </div>
        <div className="relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
          />
          <Input
            value={searchInput}
            onChange={(event) => onSearchInputChange(event.target.value)}
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onSubmitSearch();
              }
            }}
            placeholder="搜索标题、正文或标签，回车搜索…"
            aria-label="搜索知识库"
            className="h-8 pl-7 pr-7 text-[12px]"
          />
          {searchInput ? (
            <button
              type="button"
              onClick={onClearSearch}
              aria-label="清除搜索"
              className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            >
              <X size={11} />
            </button>
          ) : null}
        </div>
        {isSearching ? (
          <div className="flex items-center justify-between text-[11.5px] text-[var(--text-3)]">
            <span>{searchLoading ? "搜索中…" : `找到 ${searchResults.length} 篇匹配文档`}</span>
            <button type="button" onClick={onClearSearch} className="text-[var(--accent)] hover:underline">
              查看全部
            </button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={currentFolder ?? ""}
                onChange={(event) => onFolderChange(event.target.value || null)}
                aria-label="按目录筛选"
                className="h-8 min-w-0 flex-1 text-[12px]"
              >
                <option value="">全部目录</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folderLabel(folder)}（{folder.docCount}）
                  </option>
                ))}
              </Select>
              <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--text-2)]">
                <Checkbox
                  checked={showArchived}
                  onCheckedChange={(checked) => onShowArchivedChange(checked === true)}
                  aria-label="显示归档文档"
                />
                显示归档
              </label>
            </div>
            {summary ? (
              <span className="text-[11px] text-[var(--text-3)]">
                生效 {summary.active} · 草稿 {summary.draft} · 归档 {summary.archived}
                {summary.updatedAt ? ` · 更新于 ${formatRelative(summary.updatedAt)}` : ""}
              </span>
            ) : null}
          </>
        )}
      </CardHeader>
      <CardContent className="thin-scroll max-h-[65vh] flex-1 space-y-1 overflow-y-auto p-2">
        {isSearching ? (
          searchLoading ? (
            <LoadingState label="搜索中…" />
          ) : searchError ? (
            <ErrorState title="搜索失败" message={searchError} onRetry={onRetrySearch} />
          ) : searchResults.length === 0 ? (
            <p className="px-2 py-8 text-center text-[12px] text-[var(--text-3)]">
              没有匹配的知识文档
            </p>
          ) : (
            searchResults.map((result) => (
              <button
                key={result.id}
                type="button"
                onClick={() => onSelect(result.id)}
                className={itemClass(selectedId === result.id)}
              >
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                    {result.title}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-3)]">
                    {result.score.toFixed(1)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                  <Badge tone="outline">{TYPE_LABEL[result.type]}</Badge>
                  <span className="truncate">{result.snippet || result.id}</span>
                </div>
              </button>
            ))
          )
        ) : docs.length === 0 ? (
          <p className="px-2 py-8 text-center text-[12px] text-[var(--text-3)]">
            {totalDocs > 0 ? "没有符合筛选条件的知识" : "还没有知识文档"}
          </p>
        ) : (
          docs.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => onSelect(doc.id)}
              title={doc.id}
              className={itemClass(selectedId === doc.id)}
            >
              <div className="flex items-center gap-1.5">
                <FileText size={12} className="shrink-0 text-[var(--text-3)]" />
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                  {doc.title}
                </span>
                {doc.lockedByUser ? (
                  <Lock size={11} className="shrink-0 text-[var(--warning)]" aria-label="用户锁定" />
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px] text-[var(--text-3)]">
                <Badge tone="neutral">{TYPE_LABEL[doc.type]}</Badge>
                <Badge tone={statusTone(doc.status)}>{STATUS_LABEL[doc.status]}</Badge>
                <span className="truncate">{doc.id}</span>
                <span className="ml-auto shrink-0">{formatRelative(doc.updatedAt)}</span>
              </div>
            </button>
          ))
        )}
      </CardContent>
    </Card>
  );
}
