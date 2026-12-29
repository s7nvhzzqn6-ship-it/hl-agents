import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  FileText,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeStatus,
  KnowledgeType,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { MarkdownBody } from "../../ui/patterns/index.ts";
import { BotSwitcher, errorMessage, formatRelative, splitTags, slugify } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";

const TYPES: KnowledgeType[] = ["pitfall", "runbook", "concept", "tool", "project"];
const TYPE_LABEL: Record<KnowledgeType, string> = {
  pitfall: "踩坑",
  runbook: "操作流程",
  concept: "概念判断",
  tool: "工具经验",
  project: "项目约束",
};
const STATUS_LABEL: Record<KnowledgeStatus, string> = {
  active: "生效",
  draft: "草稿",
  archived: "归档",
};
const CONFIDENCE_LABEL: Record<KnowledgeConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

interface EditorState {
  mode: "new" | "edit";
  id?: string;
  title: string;
  type: KnowledgeType;
  status: KnowledgeStatus;
  confidence: KnowledgeConfidence;
  tags: string;
  body: string;
  lockedByUser: boolean;
  folder: string;
}

type ConfirmState = { kind: "archive" | "restore" | "delete"; doc: KnowledgeDocView };

function docFolder(id: string): string {
  return id.split("/").slice(1, -1).join("/");
}

function inFolder(docId: string, folderId: string | null): boolean {
  if (!folderId) return true;
  if (folderId === "_archive") return docId.startsWith("_archive/");
  const relative = folderId.split("/").slice(1).join("/");
  return !docId.startsWith("_archive/") && docFolder(docId) === relative;
}

function statusTone(status: KnowledgeStatus): "success" | "neutral" | "outline" {
  if (status === "active") return "success";
  if (status === "draft") return "neutral";
  return "outline";
}

export function KnowledgePage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<KnowledgeType | "all">("all");
  const [showArchived, setShowArchived] = useState(false);
  const [currentFolder, setCurrentFolder] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);

  useEffect(() => {
    setFilter("all");
    setShowArchived(false);
    setCurrentFolder(null);
    setSearchInput("");
    setSearchQuery("");
    setSelectedId(null);
    setEditor(null);
    setEditorError(null);
    setConfirm(null);
  }, [activeBotId]);

  const viewQuery = useQuery({
    queryKey: ["knowledge", activeBotId],
    queryFn: () => api.knowledge(activeBotId!),
    enabled: Boolean(activeBotId),
  });

  const searchResultQuery = useQuery({
    queryKey: ["knowledge-search", activeBotId, searchQuery, filter],
    queryFn: () =>
      api.knowledgeSearch(activeBotId!, searchQuery, {
        limit: 30,
        type: filter === "all" ? undefined : filter,
      }),
    enabled: Boolean(activeBotId) && searchQuery.trim().length > 0,
  });

  const docQuery = useQuery({
    queryKey: ["knowledge-doc", activeBotId, selectedId],
    queryFn: () => api.knowledgeDoc(activeBotId!, selectedId!),
    enabled: Boolean(activeBotId) && Boolean(selectedId),
  });

  const invalidateKnowledge = () => {
    if (!activeBotId) return;
    void queryClient.invalidateQueries({ queryKey: ["knowledge", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-doc", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["library-count", "knowledge", activeBotId] });
  };

  const saveMutation = useMutation({
    mutationFn: async (state: EditorState) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      const payload = {
        title: state.title.trim(),
        type: state.type,
        tags: splitTags(state.tags),
        body: state.body,
        status: state.status,
        confidence: state.confidence,
        lockedByUser: state.lockedByUser,
      };
      if (state.mode === "new") {
        return api.knowledgeCreate(activeBotId, {
          id: state.folder ? `${state.folder}/${slugify(state.title)}` : undefined,
          ...payload,
        });
      }
      return api.knowledgeUpdate(activeBotId, state.id!, payload);
    },
    onSuccess: (doc, state) => {
      toast.success(state.mode === "new" ? "知识文档已创建" : "知识文档已保存");
      setEditor(null);
      setEditorError(null);
      setSelectedId(doc.id);
      invalidateKnowledge();
    },
    onError: (error) => {
      const message = errorMessage(error);
      setEditorError(message);
      toast.error(message);
    },
  });

  const actionMutation = useMutation({
    mutationFn: async ({ kind, doc }: ConfirmState) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      if (kind === "delete") {
        await api.knowledgeDelete(activeBotId, doc.id);
      } else if (kind === "archive") {
        await api.knowledgeArchive(activeBotId, doc.id);
      } else {
        await api.knowledgeRestore(activeBotId, doc.id);
      }
    },
    onSuccess: (_, { kind, doc }) => {
      toast.success(
        kind === "delete" ? "已永久删除" : kind === "archive" ? "已归档" : "已恢复",
      );
      setConfirm(null);
      if (kind !== "restore" && selectedId === doc.id) setSelectedId(null);
      invalidateKnowledge();
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });

  const view = viewQuery.data;
  const selectedDoc = useMemo<KnowledgeDocView | null>(() => {
    if (!selectedId) return null;
    const fromQuery = docQuery.data && docQuery.data.id === selectedId ? docQuery.data : null;
    return fromQuery ?? view?.docs.find((doc) => doc.id === selectedId) ?? null;
  }, [docQuery.data, selectedId, view]);

  const docs = useMemo(() => {
    const all = view?.docs ?? [];
    return all.filter(
      (doc) =>
        (showArchived || doc.status !== "archived") &&
        (filter === "all" || doc.type === filter) &&
        inFolder(doc.id, currentFolder),
    );
  }, [currentFolder, filter, showArchived, view]);

  const folders = view?.folders ?? [];
  const summary = view?.summary;
  const isSearching = searchQuery.trim().length > 0;
  const searchResults = searchResultQuery.data?.results ?? [];

  const openNew = () => {
    setEditor({
      mode: "new",
      title: "",
      type: filter === "all" ? "pitfall" : filter,
      status: "draft",
      confidence: "medium",
      tags: "",
      body: "",
      lockedByUser: false,
      folder: currentFolder && currentFolder !== "_archive" ? currentFolder : "",
    });
    setEditorError(null);
  };

  const openEdit = (doc: KnowledgeDocView) => {
    setEditor({
      mode: "edit",
      id: doc.id,
      title: doc.title,
      type: doc.type,
      status: doc.status,
      confidence: doc.confidence,
      tags: doc.tags.join(", "),
      body: doc.body,
      lockedByUser: doc.lockedByUser,
      folder: "",
    });
    setEditorError(null);
  };

  const submitEditor = () => {
    if (!editor || saveMutation.isPending) return;
    if (!editor.title.trim() || !editor.body.trim()) {
      setEditorError("标题和正文不能为空");
      return;
    }
    setEditorError(null);
    saveMutation.mutate(editor);
  };

  const submitSearch = () => {
    setSearchQuery(searchInput.trim());
  };

  const clearSearch = () => {
    setSearchInput("");
    setSearchQuery("");
  };

  const header = (
    <PageHeader
      icon={<FileText size={16} />}
      title="知识库"
      subtitle="Bot 学到的经验、踩过的坑与验证过的做法 · 与长期记忆独立"
      badges={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void viewQuery.refetch()}
            loading={viewQuery.isFetching}
            icon={<RefreshCw size={12} />}
          >
            刷新
          </Button>
          <Button variant="primary" size="sm" onClick={openNew} icon={<Plus size={12} />}>
            新建
          </Button>
        </>
      }
    />
  );

  if (botsQuery.isLoading && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载 Bot…" />
      </PageLayout>
    );
  }

  if (botsQuery.isError && !botsQuery.data) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="无法加载 Bot 列表"
          message={errorMessage(botsQuery.error)}
          onRetry={() => void botsQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!activeBot || !activeBotId) {
    return (
      <PageLayout header={header}>
        <EmptyState title="还没有 Bot" description="知识库按 Bot 组织，请先创建或启用一个 Bot。" />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setFilter("all")}
          className={
            "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
            (filter === "all"
              ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] font-medium text-[var(--text-1)]"
              : "border-[var(--hairline)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
          }
        >
          全部
          <span className="tabular-nums text-[var(--text-3)]">{summary?.total ?? 0}</span>
        </button>
        {TYPES.map((type) => (
          <button
            key={type}
            type="button"
            onClick={() => setFilter(type)}
            className={
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
              (filter === type
                ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] font-medium text-[var(--text-1)]"
                : "border-[var(--hairline)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
            }
          >
            {TYPE_LABEL[type]}
            <span className="tabular-nums text-[var(--text-3)]">{summary?.byType[type] ?? 0}</span>
          </button>
        ))}
        {summary ? (
          <span className="ml-auto text-[11.5px] text-[var(--text-3)]">
            生效 {summary.active} · 草稿 {summary.draft} · 归档 {summary.archived}
            {summary.updatedAt ? ` · 更新于 ${formatRelative(summary.updatedAt)}` : ""}
          </span>
        ) : null}
      </div>

      {viewQuery.isLoading && !view ? (
        <LoadingState label="正在加载知识库…" />
      ) : viewQuery.isError && !view ? (
        <ErrorState
          title="知识库加载失败"
          message={errorMessage(viewQuery.error)}
          onRetry={() => void viewQuery.refetch()}
        />
      ) : view && view.docs.length === 0 && !isSearching ? (
        <EmptyState
          icon={<FileText size={18} />}
          title="知识库还是空的"
          description="把验证过的做法、踩坑记录和操作流程沉淀下来，之后 Bot 遇到相似问题就能直接复用。"
          action={
            <Button variant="primary" onClick={openNew} icon={<Plus size={12} />}>
              新建第一篇知识
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,330px)_minmax(0,1fr)]">
          <Card className="flex min-h-[420px] flex-col overflow-hidden">
            <CardHeader className="flex-col items-stretch gap-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle>文档</CardTitle>
                <Button variant="ghost" size="xs" onClick={openNew} icon={<Plus size={11} />}>
                  新建
                </Button>
              </div>
              <div className="relative">
                <Search
                  size={12}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                />
                <Input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      submitSearch();
                    }
                  }}
                  placeholder="搜索标题、正文或标签，回车搜索…"
                  aria-label="搜索知识库"
                  className="h-8 pl-7 pr-7 text-[12px]"
                />
                {searchInput ? (
                  <button
                    type="button"
                    onClick={clearSearch}
                    aria-label="清除搜索"
                    className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                  >
                    <X size={11} />
                  </button>
                ) : null}
              </div>
              {isSearching ? (
                <div className="flex items-center justify-between text-[11.5px] text-[var(--text-3)]">
                  <span>
                    {searchResultQuery.isLoading
                      ? "搜索中…"
                      : `找到 ${searchResults.length} 篇匹配文档`}
                  </span>
                  <button
                    type="button"
                    onClick={clearSearch}
                    className="text-[var(--accent)] hover:underline"
                  >
                    查看全部
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={currentFolder ?? ""}
                    onChange={(event) => setCurrentFolder(event.target.value || null)}
                    aria-label="按目录筛选"
                    className="h-8 min-w-0 flex-1 text-[12px]"
                  >
                    <option value="">全部目录</option>
                    {folders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.path || folder.id}（{folder.docCount}）
                      </option>
                    ))}
                  </Select>
                  <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--text-2)]">
                    <Checkbox
                      checked={showArchived}
                      onCheckedChange={(checked) => setShowArchived(checked === true)}
                      aria-label="显示归档文档"
                    />
                    显示归档
                  </label>
                </div>
              )}
            </CardHeader>
            <CardContent className="thin-scroll max-h-[65vh] flex-1 space-y-1 overflow-y-auto p-2">
              {isSearching ? (
                searchResultQuery.isLoading ? (
                  <LoadingState label="搜索中…" />
                ) : searchResultQuery.isError ? (
                  <ErrorState
                    title="搜索失败"
                    message={errorMessage(searchResultQuery.error)}
                    onRetry={() => void searchResultQuery.refetch()}
                  />
                ) : searchResults.length === 0 ? (
                  <p className="px-2 py-8 text-center text-[12px] text-[var(--text-3)]">
                    没有匹配的知识文档
                  </p>
                ) : (
                  searchResults.map((result) => (
                    <button
                      key={result.id}
                      type="button"
                      onClick={() => setSelectedId(result.id)}
                      className={
                        "block w-full rounded-xl border px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                        (selectedId === result.id
                          ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                          : "border-transparent hover:bg-[var(--surface-2)]")
                      }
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
                  {view && view.docs.length > 0 ? "没有符合筛选条件的知识" : "还没有知识文档"}
                </p>
              ) : (
                docs.map((doc) => {
                  const folder = docFolder(doc.id);
                  return (
                    <button
                      key={doc.id}
                      type="button"
                      onClick={() => setSelectedId(doc.id)}
                      title={doc.id}
                      className={
                        "block w-full rounded-xl border px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                        (selectedId === doc.id
                          ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                          : "border-transparent hover:bg-[var(--surface-2)]")
                      }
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
                        {folder ? <span className="truncate">/{folder}</span> : null}
                        <span className="ml-auto shrink-0">{formatRelative(doc.updatedAt)}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </CardContent>
          </Card>

          <Card className="min-h-[420px] overflow-hidden">
            {!selectedDoc ? (
              <div className="flex min-h-[420px] items-center justify-center p-6">
                <EmptyState
                  icon={<FileText size={18} />}
                  title="选择一篇知识"
                  description="从左侧选择文档查看正文，或新建一篇记录经验与操作流程。"
                  action={
                    <Button variant="primary" onClick={openNew} icon={<Plus size={12} />}>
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
                      {selectedDoc.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)]"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                    <div className="mt-1 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                      {selectedDoc.id} · 更新于 {formatRelative(selectedDoc.updatedAt)} ·{" "}
                      {selectedDoc.updatedBy === "bot" ? "Bot" : "用户"}更新
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openEdit(selectedDoc)}
                      icon={<Pencil size={12} />}
                    >
                      编辑
                    </Button>
                    {selectedDoc.status === "archived" ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setConfirm({ kind: "restore", doc: selectedDoc })}
                        icon={<ArchiveRestore size={12} />}
                      >
                        恢复
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setConfirm({ kind: "archive", doc: selectedDoc })}
                        icon={<Archive size={12} />}
                      >
                        归档
                      </Button>
                    )}
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      onClick={() => setConfirm({ kind: "delete", doc: selectedDoc })}
                      icon={<Trash2 size={12} />}
                    >
                      删除
                    </Button>
                  </div>
                </div>
                <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4">
                  {docQuery.isLoading && !view?.docs.find((doc) => doc.id === selectedId)?.body ? (
                    <LoadingState label="正在读取正文…" />
                  ) : docQuery.isError && !selectedDoc.body ? (
                    <ErrorState
                      title="正文加载失败"
                      message={errorMessage(docQuery.error)}
                      onRetry={() => void docQuery.refetch()}
                    />
                  ) : selectedDoc.body.trim() ? (
                    <MarkdownBody text={selectedDoc.body} />
                  ) : (
                    <p className="text-[12.5px] text-[var(--text-3)]">这篇知识还没有正文。</p>
                  )}
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      <Modal
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open && !saveMutation.isPending) {
            setEditor(null);
            setEditorError(null);
          }
        }}
        title={editor?.mode === "new" ? "新建知识" : "编辑知识"}
        description="标题和正文必填；标签用逗号分隔。"
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setEditor(null);
                setEditorError(null);
              }}
              disabled={saveMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant="primary"
              onClick={submitEditor}
              loading={saveMutation.isPending}
              disabled={!editor?.title.trim() || !editor?.body.trim()}
            >
              保存
            </Button>
          </>
        }
      >
        {editor ? (
          <div className="space-y-3">
            {editorError ? (
              <div
                role="alert"
                className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
              >
                {editorError}
              </div>
            ) : null}
            <div>
              <FieldLabel htmlFor="knowledge-title">标题</FieldLabel>
              <Input
                id="knowledge-title"
                value={editor.title}
                onChange={(event) =>
                  setEditor((current) => (current ? { ...current, title: event.target.value } : current))
                }
                placeholder="例如：DeepSeek SSE 流式响应解析踩坑"
                autoFocus
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <FieldLabel htmlFor="knowledge-type">类型</FieldLabel>
                <Select
                  id="knowledge-type"
                  value={editor.type}
                  onChange={(event) =>
                    setEditor((current) =>
                      current ? { ...current, type: event.target.value as KnowledgeType } : current,
                    )
                  }
                >
                  {TYPES.map((type) => (
                    <option key={type} value={type}>
                      {TYPE_LABEL[type]}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="knowledge-status">状态</FieldLabel>
                <Select
                  id="knowledge-status"
                  value={editor.status}
                  onChange={(event) =>
                    setEditor((current) =>
                      current
                        ? { ...current, status: event.target.value as KnowledgeStatus }
                        : current,
                    )
                  }
                >
                  <option value="draft">草稿</option>
                  <option value="active">生效</option>
                  <option value="archived">归档</option>
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="knowledge-confidence">置信度</FieldLabel>
                <Select
                  id="knowledge-confidence"
                  value={editor.confidence}
                  onChange={(event) =>
                    setEditor((current) =>
                      current
                        ? { ...current, confidence: event.target.value as KnowledgeConfidence }
                        : current,
                    )
                  }
                >
                  <option value="high">高</option>
                  <option value="medium">中</option>
                  <option value="low">低</option>
                </Select>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="knowledge-tags">标签（逗号分隔）</FieldLabel>
                <Input
                  id="knowledge-tags"
                  value={editor.tags}
                  onChange={(event) =>
                    setEditor((current) =>
                      current ? { ...current, tags: event.target.value } : current,
                    )
                  }
                  placeholder="例如：sse, 网络, 排障"
                />
              </div>
              {editor.mode === "new" ? (
                <div>
                  <FieldLabel htmlFor="knowledge-folder">目录（可选）</FieldLabel>
                  <Select
                    id="knowledge-folder"
                    value={editor.folder}
                    onChange={(event) =>
                      setEditor((current) =>
                        current ? { ...current, folder: event.target.value } : current,
                      )
                    }
                  >
                    <option value="">默认根目录</option>
                    {folders
                      .filter((folder) => folder.id !== "_archive")
                      .map((folder) => (
                        <option key={folder.id} value={folder.id}>
                          {folder.path || folder.id}
                        </option>
                      ))}
                  </Select>
                </div>
              ) : (
                <div className="flex items-end pb-1">
                  <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
                    <Checkbox
                      checked={editor.lockedByUser}
                      onCheckedChange={(checked) =>
                        setEditor((current) =>
                          current ? { ...current, lockedByUser: checked === true } : current,
                        )
                      }
                    />
                    锁定，不允许自动改写
                  </label>
                </div>
              )}
            </div>
            {editor.mode === "new" ? (
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
                <Checkbox
                  checked={editor.lockedByUser}
                  onCheckedChange={(checked) =>
                    setEditor((current) =>
                      current ? { ...current, lockedByUser: checked === true } : current,
                    )
                  }
                />
                锁定，不允许自动改写
              </label>
            ) : null}
            <div>
              <FieldLabel htmlFor="knowledge-body">正文（Markdown）</FieldLabel>
              <Textarea
                id="knowledge-body"
                value={editor.body}
                onChange={(event) =>
                  setEditor((current) =>
                    current ? { ...current, body: event.target.value } : current,
                  )
                }
                placeholder="记录现象、原因、正确做法与验证方式…"
                className="thin-scroll min-h-[280px] font-mono text-[12px] leading-5"
              />
            </div>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !actionMutation.isPending) setConfirm(null);
        }}
        title={
          confirm?.kind === "delete"
            ? "永久删除这篇知识？"
            : confirm?.kind === "archive"
              ? "归档这篇知识？"
              : "恢复这篇知识？"
        }
        description={
          confirm?.kind === "delete"
            ? `「${confirm.doc.title}」的物理文件会被移除，知识库 Git 历史仍可恢复。`
            : confirm?.kind === "archive"
              ? `「${confirm.doc.title}」归档后不再参与检索与索引。`
              : `「${confirm?.doc.title ?? ""}」将重新参与检索与索引。`
        }
        confirmLabel={confirm?.kind === "delete" ? "删除" : confirm?.kind === "archive" ? "归档" : "恢复"}
        destructive={confirm?.kind === "delete"}
        busy={actionMutation.isPending}
        onConfirm={() => {
          if (confirm) actionMutation.mutate(confirm);
        }}
      />
    </PageLayout>
  );
}
