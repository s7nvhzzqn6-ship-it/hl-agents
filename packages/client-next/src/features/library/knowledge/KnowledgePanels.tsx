import { Copy, RefreshCw, Sparkles } from "lucide-react";
import type { KnowledgeSuggestionView } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../../ui/index.ts";
import { INDEX_INJECT_LIMIT, SUGGESTION_META } from "./helpers.ts";

export function KnowledgeIndexPanel({
  indexText,
  onCopy,
  copied,
}: {
  indexText: string;
  onCopy: () => void;
  copied: boolean;
}) {
  const length = indexText.length;
  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0 flex-1">
          <CardTitle>每轮实际注入的 INDEX.md</CardTitle>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
            只有这份索引会进入 system 上下文（最多 {INDEX_INJECT_LIMIT} 字，超出截断）。Bot
            需要细节时再调用 knowledge_search / knowledge_read 读取正文。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded-full bg-[var(--surface-2)] px-2 py-1 font-mono text-[11.5px] text-[var(--text-2)]">
            {length} / {INDEX_INJECT_LIMIT} 字
          </span>
          <Button variant="secondary" size="sm" onClick={onCopy} icon={<Copy size={12} />}>
            {copied ? "已复制" : "复制"}
          </Button>
        </div>
      </CardHeader>
      <div className="h-1 shrink-0 bg-[var(--surface-2)]">
        <div
          className="h-full bg-[var(--accent)]"
          style={{ width: Math.min(100, (length / INDEX_INJECT_LIMIT) * 100) + "%" }}
        />
      </div>
      <pre className="thin-scroll max-h-[60vh] min-h-[280px] overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
        {indexText || "# 知识库索引\n\n（空）"}
      </pre>
    </Card>
  );
}

export function KnowledgeMaintenancePanel({
  suggestions,
  loading,
  error,
  busy,
  onRefresh,
  onApply,
  onOpenDoc,
}: {
  suggestions: KnowledgeSuggestionView[];
  loading: boolean;
  error: string | null;
  busy: boolean;
  onRefresh: () => void;
  onApply: (suggestion: KnowledgeSuggestionView, action: "merge" | "archive" | "delete") => void;
  onOpenDoc: (id: string) => void;
}) {
  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0 flex-1">
          <CardTitle>整理建议 · {suggestions.length} 条</CardTitle>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
            扫描重复主题、过短碎片和长期未更新的文档；只给出建议，合并/归档/删除都要你确认。结果缓存
            6 小时，知识库写入后立即失效。
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onRefresh}
          loading={loading}
          icon={<RefreshCw size={12} />}
        >
          重新扫描
        </Button>
      </CardHeader>
      <CardContent>
        {loading && suggestions.length === 0 ? (
          <LoadingState label="正在扫描知识库…" />
        ) : error && suggestions.length === 0 ? (
          <ErrorState title="扫描失败" message={error} onRetry={onRefresh} />
        ) : suggestions.length === 0 ? (
          <EmptyState
            icon={<Sparkles size={18} />}
            title="暂无整理建议"
            description="知识库目前没有明显重复、碎片或过期内容。"
          />
        ) : (
          <div className="space-y-2">
            {suggestions.map((suggestion) => {
              const meta = SUGGESTION_META[suggestion.kind];
              return (
                <div
                  key={suggestion.id}
                  className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                      {suggestion.title}
                    </span>
                    <div className="flex w-full flex-wrap items-center gap-1 sm:w-auto">
                      <Button
                        variant="primary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onApply(suggestion, "merge")}
                      >
                        合并为草稿
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onApply(suggestion, "archive")}
                      >
                        归档
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => onApply(suggestion, "delete")}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                  <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                    {suggestion.reason}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {suggestion.docIds.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => onOpenDoc(id)}
                        className="rounded-md bg-[var(--surface-1)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-2)] transition hover:text-[var(--accent)]"
                      >
                        {id}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
