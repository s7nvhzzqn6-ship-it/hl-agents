import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Download, FileText, Plus, RefreshCw } from "lucide-react";
import type {
  KnowledgeDocView,
  KnowledgeSuggestionView,
  KnowledgeType,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from "../../ui/index.ts";
import { BotSwitcher, errorMessage, splitTags, slugify } from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";
import {
  TYPES,
  TYPE_DIR,
  TYPE_LABEL,
  docParentFolder,
  inFolder,
} from "./knowledge/helpers.ts";
import { KnowledgeDocEditorModal, type EditorState } from "./knowledge/KnowledgeDocEditorModal.tsx";
import { KnowledgeDocPane } from "./knowledge/KnowledgeDocPane.tsx";
import { KnowledgeDocList } from "./knowledge/KnowledgeDocList.tsx";
import {
  KnowledgeDocDialogs,
  type DocConfirmState,
  type SuggestionAction,
  type SuggestionConfirmState,
} from "./knowledge/KnowledgeDocDialogs.tsx";
import { KnowledgeHistoryModal } from "./knowledge/KnowledgeHistoryModal.tsx";
import { KnowledgeFoldersModal } from "./knowledge/KnowledgeFoldersModal.tsx";
import {
  KnowledgeIndexPanel,
  KnowledgeMaintenancePanel,
} from "./knowledge/KnowledgePanels.tsx";

type KnowledgeTab = "docs" | "index" | "maintenance";

export function KnowledgePage() {
  const { bots, activeBot, activeBotId, botsQuery, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<KnowledgeTab>("docs");
  const [filter, setFilter] = useState<KnowledgeType | "all">("all");
  const [showArchived, setShowArchived] = useState(false);
  const [currentFolder, setCurrentFolder] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<DocConfirmState | null>(null);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [renameDoc, setRenameDoc] = useState<{ id: string; title: string } | null>(null);
  const [moveDoc, setMoveDoc] = useState<{ doc: KnowledgeDocView; target: string } | null>(null);
  const [historyDoc, setHistoryDoc] = useState<KnowledgeDocView | null>(null);
  const [suggestionConfirm, setSuggestionConfirm] = useState<SuggestionConfirmState | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    setTab("docs");
    setFilter("all");
    setShowArchived(false);
    setCurrentFolder(null);
    setSearchInput("");
    setSearchQuery("");
    setSelectedId(null);
    setEditor(null);
    setEditorError(null);
    setConfirm(null);
    setFoldersOpen(false);
    setRenameDoc(null);
    setMoveDoc(null);
    setHistoryDoc(null);
    setSuggestionConfirm(null);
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
    enabled: Boolean(activeBotId) && searchQuery.trim().length > 0 && tab === "docs",
  });

  const docQuery = useQuery({
    queryKey: ["knowledge-doc", activeBotId, selectedId],
    queryFn: () => api.knowledgeDoc(activeBotId!, selectedId!),
    enabled: Boolean(activeBotId) && Boolean(selectedId),
  });

  const maintenanceQuery = useQuery({
    queryKey: ["knowledge-maintenance", activeBotId],
    queryFn: () => api.knowledgeMaintenance(activeBotId!),
    enabled: Boolean(activeBotId) && tab === "maintenance",
    staleTime: 0,
  });

  const invalidateKnowledge = () => {
    if (!activeBotId) return;
    void queryClient.invalidateQueries({ queryKey: ["knowledge", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-doc", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-search", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["knowledge-maintenance", activeBotId] });
    void queryClient.invalidateQueries({ queryKey: ["library-count", "knowledge", activeBotId] });
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
    } catch {
      toast.error("复制失败，请手动选中文本");
    }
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
    mutationFn: async ({ kind, doc }: DocConfirmState) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      if (kind === "delete") await api.knowledgeDelete(activeBotId, doc.id);
      else if (kind === "archive") await api.knowledgeArchive(activeBotId, doc.id);
      else await api.knowledgeRestore(activeBotId, doc.id);
    },
    onSuccess: (_, { kind, doc }) => {
      toast.success(kind === "delete" ? "已永久删除" : kind === "archive" ? "已归档" : "已恢复");
      setConfirm(null);
      if (kind === "delete" && selectedId === doc.id) setSelectedId(null);
      invalidateKnowledge();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.knowledgeRenameDoc(activeBotId, id, title);
    },
    onSuccess: (result) => {
      toast.success("文档已重命名");
      setRenameDoc(null);
      setSelectedId(result.doc.id);
      invalidateKnowledge();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const moveMutation = useMutation({
    mutationFn: ({ doc, target }: { doc: KnowledgeDocView; target: string }) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.knowledgeMoveDoc(activeBotId, doc.id, target);
    },
    onSuccess: (result) => {
      toast.success("文档已移动");
      setMoveDoc(null);
      setSelectedId(result.doc.id);
      invalidateKnowledge();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const applySuggestionMutation = useMutation({
    mutationFn: async ({
      suggestion,
      action,
    }: {
      suggestion: KnowledgeSuggestionView;
      action: SuggestionAction;
    }) => {
      if (!activeBotId) throw new Error("未选择 Bot");
      return api.knowledgeApplySuggestion(activeBotId, suggestion.id, action);
    },
    onSuccess: (result, { action }) => {
      toast.success(
        action === "merge"
          ? `已合并 ${result.result.affected} 篇为草稿`
          : action === "archive"
            ? "已归档建议关联文档"
            : "已删除建议关联文档",
      );
      setSuggestionConfirm(null);
      invalidateKnowledge();
    },
    onError: (error) => toast.error(errorMessage(error)),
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
  const suggestions = maintenanceQuery.data?.suggestions ?? [];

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

  const submitSearch = () => setSearchQuery(searchInput.trim());
  const clearSearch = () => {
    setSearchInput("");
    setSearchQuery("");
  };

  const openSuggestionDoc = (id: string) => {
    setTab("docs");
    clearSearch();
    setCurrentFolder(null);
    setShowArchived(true);
    setSelectedId(id);
  };

  const requestApplySuggestion = (
    suggestion: KnowledgeSuggestionView,
    action: SuggestionAction,
  ) => {
    if (action === "merge") {
      applySuggestionMutation.mutate({ suggestion, action });
      return;
    }
    setSuggestionConfirm({ suggestion, action });
  };

  const header = (
    <PageHeader
      icon={<FileText size={16} />}
      title="知识库"
      subtitle="Bot 学到的经验、踩过的坑与验证过的做法 · 与长期记忆独立"
      badges={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      actions={
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="secondary"
                size="sm"
                icon={<Download size={12} />}
                aria-label="导出"
                title="导出"
              >
                <span className="hidden sm:inline">导出</span>
                <ChevronDown size={11} className="hidden sm:inline" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {activeBotId ? (
                <>
                  <DropdownMenuItem asChild>
                    <a
                      href={api.knowledgeExportUrl(activeBotId, { format: "zip", scope: "bot" })}
                      download
                    >
                      当前 Bot · Markdown 包
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <a
                      href={api.knowledgeExportUrl(activeBotId, { format: "json", scope: "bot" })}
                      download
                    >
                      JSON + Markdown 备份
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <a
                      href={api.knowledgeExportUrl(activeBotId, { format: "zip", scope: "all" })}
                      download
                    >
                      全部 Bot 汇总
                    </a>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void viewQuery.refetch()}
            loading={viewQuery.isFetching}
            icon={<RefreshCw size={12} />}
            aria-label="刷新"
            title="刷新"
          >
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={openNew}
            icon={<Plus size={12} />}
            aria-label="新建"
            title="新建"
          >
            <span className="hidden sm:inline">新建</span>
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
        <EmptyState fill title="还没有 Bot" description="知识库按 Bot 组织，请先创建或启用一个 Bot。" />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as KnowledgeTab)}
          className="min-w-0 max-w-full"
        >
          <TabsList
            aria-label="知识库分区"
            className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap"
          >
            <TabsTrigger value="docs" className="shrink-0 whitespace-nowrap">
              知识文档
            </TabsTrigger>
            <TabsTrigger value="index" className="shrink-0 whitespace-nowrap">
              注入索引
            </TabsTrigger>
            <TabsTrigger value="maintenance" className="shrink-0 whitespace-nowrap">
              整理建议
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {TYPES.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setFilter(filter === type ? "all" : type)}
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
          {filter !== "all" ? (
            <button
              type="button"
              onClick={() => setFilter("all")}
              className="text-[11.5px] text-[var(--accent)] hover:underline"
            >
              全部 {summary?.total ?? 0}
            </button>
          ) : null}
        </div>
      </div>

      <Tabs value={tab} onValueChange={(value) => setTab(value as KnowledgeTab)}>
        <TabsContent value="docs">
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
              fill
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
              <KnowledgeDocList
                docs={docs}
                totalDocs={view?.docs.length ?? 0}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onNew={openNew}
                onOpenFolders={() => setFoldersOpen(true)}
                searchInput={searchInput}
                onSearchInputChange={setSearchInput}
                onSubmitSearch={submitSearch}
                onClearSearch={clearSearch}
                isSearching={isSearching}
                searchResults={searchResults}
                searchLoading={searchResultQuery.isLoading}
                searchError={
                  searchResultQuery.isError ? errorMessage(searchResultQuery.error) : null
                }
                onRetrySearch={() => void searchResultQuery.refetch()}
                folders={folders}
                currentFolder={currentFolder}
                onFolderChange={setCurrentFolder}
                showArchived={showArchived}
                onShowArchivedChange={setShowArchived}
                summary={summary}
              />
              <KnowledgeDocPane
                botId={activeBotId}
                selectedDoc={selectedDoc}
                loading={docQuery.isLoading}
                error={docQuery.isError ? errorMessage(docQuery.error) : null}
                onRetry={() => void docQuery.refetch()}
                onEdit={openEdit}
                onArchive={(doc) => setConfirm({ kind: "archive", doc })}
                onRestore={(doc) => setConfirm({ kind: "restore", doc })}
                onDelete={(doc) => setConfirm({ kind: "delete", doc })}
                onRename={(doc) => setRenameDoc({ id: doc.id, title: doc.title })}
                onMove={(doc) =>
                  setMoveDoc({ doc, target: docParentFolder(doc) || TYPE_DIR[doc.type] })
                }
                onHistory={(doc) => setHistoryDoc(doc)}
                onNew={openNew}
                onCopyId={(id) => void copyText("id", id)}
              />
            </div>
          )}
        </TabsContent>

        <TabsContent value="index">
          {viewQuery.isLoading && !view ? (
            <LoadingState label="正在加载索引…" />
          ) : viewQuery.isError && !view ? (
            <ErrorState
              title="索引加载失败"
              message={errorMessage(viewQuery.error)}
              onRetry={() => void viewQuery.refetch()}
            />
          ) : (
            <KnowledgeIndexPanel
              indexText={view?.index ?? ""}
              copied={copied === "index"}
              onCopy={() => void copyText("index", view?.index ?? "")}
            />
          )}
        </TabsContent>

        <TabsContent value="maintenance">
          <KnowledgeMaintenancePanel
            suggestions={suggestions}
            loading={maintenanceQuery.isFetching}
            error={maintenanceQuery.isError ? errorMessage(maintenanceQuery.error) : null}
            busy={applySuggestionMutation.isPending}
            onRefresh={() => void maintenanceQuery.refetch()}
            onApply={requestApplySuggestion}
            onOpenDoc={openSuggestionDoc}
          />
        </TabsContent>
      </Tabs>

      <KnowledgeDocEditorModal
        editor={editor}
        folders={folders}
        error={editorError}
        saving={saveMutation.isPending}
        onClose={() => {
          setEditor(null);
          setEditorError(null);
        }}
        onChange={(updater) => setEditor((current) => (current ? updater(current) : current))}
        onSubmit={submitEditor}
      />

      <KnowledgeFoldersModal
        botId={activeBotId}
        open={foldersOpen}
        folders={folders}
        initialFolderId={currentFolder}
        onClose={() => setFoldersOpen(false)}
        onChanged={() => invalidateKnowledge()}
      />

      <KnowledgeHistoryModal
        botId={activeBotId}
        docId={historyDoc?.id ?? null}
        docTitle={historyDoc?.title}
        open={historyDoc !== null}
        onClose={() => setHistoryDoc(null)}
      />

      <KnowledgeDocDialogs
        renameDoc={renameDoc}
        renameBusy={renameMutation.isPending}
        onRenameChange={(title) =>
          setRenameDoc((current) => (current ? { ...current, title } : current))
        }
        onRenameCancel={() => setRenameDoc(null)}
        onRenameConfirm={() => {
          if (!renameDoc?.title.trim()) return;
          renameMutation.mutate({ id: renameDoc.id, title: renameDoc.title.trim() });
        }}
        moveDoc={moveDoc}
        folders={folders}
        moveBusy={moveMutation.isPending}
        onMoveTargetChange={(target) =>
          setMoveDoc((current) => (current ? { ...current, target } : current))
        }
        onMoveCancel={() => setMoveDoc(null)}
        onMoveConfirm={() => {
          if (moveDoc) moveMutation.mutate(moveDoc);
        }}
        confirm={confirm}
        actionBusy={actionMutation.isPending}
        onConfirmCancel={() => setConfirm(null)}
        onConfirmAction={() => {
          if (confirm) actionMutation.mutate(confirm);
        }}
        suggestionConfirm={suggestionConfirm}
        applyBusy={applySuggestionMutation.isPending}
        onSuggestionCancel={() => setSuggestionConfirm(null)}
        onSuggestionConfirm={() => {
          if (suggestionConfirm) applySuggestionMutation.mutate(suggestionConfirm);
        }}
      />    </PageLayout>
  );
}
