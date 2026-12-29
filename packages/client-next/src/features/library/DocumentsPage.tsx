import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Download,
  FileText,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { DocumentView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import {
  BotSwitcher,
  errorMessage,
  formatBytes,
  formatDateTime,
  splitTags,
} from "./shared.tsx";
import { useActiveBot } from "./useActiveBot.ts";

type CreateFormat = "md" | "txt" | "csv" | "json" | "docx" | "xlsx";

const FORMAT_OPTIONS: Array<{ value: CreateFormat; label: string }> = [
  { value: "md", label: "Markdown (.md)" },
  { value: "txt", label: "纯文本 (.txt)" },
  { value: "csv", label: "表格 (.csv)" },
  { value: "json", label: "JSON (.json)" },
  { value: "docx", label: "Word 文档 (.docx)" },
  { value: "xlsx", label: "Excel 表格 (.xlsx)" },
];

const TEXT_EXTENSIONS = [".md", ".txt", ".csv", ".json", ".html", ".htm"];

function isEditableText(doc: DocumentView): boolean {
  const lower = doc.name.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary);
}

export function DocumentsPage() {
  const { bots, activeBotId, setActiveBot } = useActiveBot();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState("");
  const [textDraft, setTextDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("report.md");
  const [newTitle, setNewTitle] = useState("");
  const [newFormat, setNewFormat] = useState<CreateFormat>("md");
  const [newTags, setNewTags] = useState("");
  const [newText, setNewText] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DocumentView | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryInput.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    setTitleDraft("");
    setTagsDraft("");
    setTextDraft("");
  }, [selectedId]);

  const documentsQuery = useQuery({
    queryKey: ["documents", debouncedQuery],
    queryFn: () => api.documents(debouncedQuery),
  });

  const documentTextQuery = useQuery({
    queryKey: ["document-text", selectedId],
    queryFn: () => api.readDocumentText(selectedId!),
    enabled: Boolean(selectedId),
  });

  useEffect(() => {
    const data = documentTextQuery.data;
    if (!data) return;
    setTitleDraft(data.document.title);
    setTagsDraft(data.document.tags.join(", "));
    setTextDraft(data.text);
  }, [documentTextQuery.data]);

  const createMutation = useMutation({
    mutationFn: () =>
      api.saveDocument({
        name: newName.trim(),
        ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
        tags: splitTags(newTags),
        format: newFormat,
        text: newText,
      }),
    onSuccess: (result) => {
      toast.success("文档已创建");
      setCreating(false);
      setCreateError(null);
      setNewName("report.md");
      setNewTitle("");
      setNewFormat("md");
      setNewTags("");
      setNewText("");
      setSelectedId(result.document.id);
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["library-count", "documents"] });
    },
    onError: (error) => {
      const message = errorMessage(error);
      setCreateError(message);
      toast.error(message);
    },
  });

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      return api.saveDocument({
        name: file.name,
        title: file.name,
        tags: [],
        contentBase64: bytesToBase64(bytes),
      });
    },
    onSuccess: (result) => {
      toast.success("文件已上传");
      setSelectedId(result.document.id);
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["library-count", "documents"] });
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => {
      if (fileInputRef.current) fileInputRef.current.value = "";
    },
  });

  const metadataMutation = useMutation({
    mutationFn: () => {
      if (!selectedId) throw new Error("未选择文档");
      return api.updateDocument(selectedId, {
        title: titleDraft.trim(),
        tags: splitTags(tagsDraft),
      });
    },
    onSuccess: (result) => {
      toast.success("标题与标签已保存");
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["document-text", result.document.id] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const textMutation = useMutation({
    mutationFn: () => {
      if (!selectedId) throw new Error("未选择文档");
      return api.updateDocument(selectedId, { text: textDraft });
    },
    onSuccess: (result) => {
      toast.success("正文已保存为新版本");
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["document-text", result.document.id] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteDocument(id),
    onSuccess: (_, id) => {
      toast.success("文档已删除");
      setDeleteTarget(null);
      if (selectedId === id) setSelectedId(null);
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["library-count", "documents"] });
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });

  const documents = documentsQuery.data?.documents ?? [];
  const selectedDoc =
    documentTextQuery.data?.document ??
    documents.find((doc) => doc.id === selectedId) ??
    null;
  const textData = documentTextQuery.data;
  const editable = selectedDoc ? isEditableText(selectedDoc) : false;
  const metadataDirty =
    Boolean(textData) &&
    (titleDraft !== textData?.document.title ||
      tagsDraft !== (textData?.document.tags ?? []).join(", "));
  const textDirty = Boolean(textData) && textDraft !== textData?.text;

  const resetCreateForm = () => {
    setNewName("report.md");
    setNewTitle("");
    setNewFormat("md");
    setNewTags("");
    setNewText("");
    setCreateError(null);
  };

  const openCreate = () => {
    resetCreateForm();
    setCreating(true);
  };

  const header = (
    <PageHeader
      icon={<FileText size={16} />}
      title="文档"
      subtitle="个人文档工作区：新建或上传 Word、Excel、PDF、Markdown 等文档，查看正文与历史版本。"
      badges={<BotSwitcher bots={bots} activeBotId={activeBotId} onChange={setActiveBot} />}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void documentsQuery.refetch()}
            loading={documentsQuery.isFetching}
            icon={<RefreshCw size={12} />}
          >
            刷新
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            loading={uploadMutation.isPending}
            icon={<Upload size={12} />}
          >
            上传
          </Button>
          <Button variant="primary" size="sm" onClick={openCreate} icon={<Plus size={12} />}>
            新建
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            aria-label="上传文档文件"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) uploadMutation.mutate(file);
            }}
          />
        </>
      }
    />
  );

  return (
    <PageLayout header={header}>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
        <Card className="flex min-h-[420px] flex-col overflow-hidden">
          <CardHeader className="flex-col items-stretch gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold text-[var(--text-1)]">文档列表</span>
              <span className="text-[11.5px] text-[var(--text-3)]">{documents.length} 个</span>
            </div>
            <div className="relative">
              <Search
                size={12}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
              />
              <Input
                value={queryInput}
                onChange={(event) => setQueryInput(event.target.value)}
                placeholder="搜索文档名称、标题或标签…"
                aria-label="搜索文档"
                className="h-8 pl-7 pr-7 text-[12px]"
              />
              {queryInput ? (
                <button
                  type="button"
                  onClick={() => setQueryInput("")}
                  aria-label="清除搜索"
                  className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                >
                  <X size={11} />
                </button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="thin-scroll max-h-[65vh] flex-1 space-y-1.5 overflow-y-auto p-2">
            {documentsQuery.isLoading && !documentsQuery.data ? (
              <LoadingState label="正在加载文档…" />
            ) : documentsQuery.isError && !documentsQuery.data ? (
              <ErrorState
                title="文档加载失败"
                message={errorMessage(documentsQuery.error)}
                onRetry={() => void documentsQuery.refetch()}
              />
            ) : documents.length === 0 ? (
              <p className="px-2 py-8 text-center text-[12px] leading-5 text-[var(--text-3)]">
                {debouncedQuery
                  ? "没有匹配的文档，换个关键词试试。"
                  : "文档工作区还是空的，点击右上角新建或上传文档。"}
              </p>
            ) : (
              documents.map((doc) => {
                const active = doc.id === selectedId;
                return (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => setSelectedId(doc.id)}
                    className={
                      "block w-full rounded-xl border p-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                      (active
                        ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                        : "border-transparent hover:bg-[var(--surface-2)]")
                    }
                  >
                    <div className="flex items-center gap-1.5">
                      <FileText size={13} className="shrink-0 text-[var(--text-3)]" />
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-[var(--text-1)]">
                        {doc.title || doc.name}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-3)]">
                      {doc.name}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-3)]">
                      <span>{formatBytes(doc.size)}</span>
                      <span>·</span>
                      <span>{formatDateTime(doc.updatedAt)}</span>
                      {doc.versions.length > 0 ? (
                        <Badge tone="outline">{doc.versions.length} 个旧版本</Badge>
                      ) : null}
                    </div>
                    {doc.tags.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {doc.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-2)]"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </button>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card className="min-h-[420px] overflow-hidden">
          {!selectedId ? (
            <div className="flex min-h-[420px] items-center justify-center p-6">
              <EmptyState
                icon={<FileText size={18} />}
                title={documents.length === 0 ? "文档工作区还是空的" : "选择一个文档"}
                description="让助手帮你写报告、整理表格，或在这里新建 / 上传 Word、Excel、PDF、Markdown 等文档。"
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button variant="primary" onClick={openCreate} icon={<Plus size={12} />}>
                      新建文档
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => fileInputRef.current?.click()}
                      icon={<Upload size={12} />}
                    >
                      上传文件
                    </Button>
                  </div>
                }
              />
            </div>
          ) : documentTextQuery.isLoading && !selectedDoc ? (
            <div className="flex min-h-[420px] items-center justify-center">
              <LoadingState label="正在读取文档…" />
            </div>
          ) : documentTextQuery.isError && !textData ? (
            <div className="flex min-h-[420px] items-center justify-center p-6">
              <ErrorState
                title="文档读取失败"
                message={errorMessage(documentTextQuery.error)}
                onRetry={() => void documentTextQuery.refetch()}
              />
            </div>
          ) : selectedDoc ? (
            <div className="flex h-full flex-col">
              <div className="flex flex-wrap items-start gap-2 border-b border-[var(--hairline)] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <h2 className="break-words text-[15px] font-semibold text-[var(--text-1)]">
                    {selectedDoc.title || selectedDoc.name}
                  </h2>
                  <div className="mt-0.5 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                    {selectedDoc.name} · {formatBytes(selectedDoc.size)} · 更新于{" "}
                    {formatDateTime(selectedDoc.updatedAt)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <a
                    href={api.documentDownloadUrl(selectedDoc.id)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-2.5 text-[12px] font-medium text-[var(--text-1)] transition hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                  >
                    <Download size={12} />
                    下载
                  </a>
                  <Button
                    variant="danger-ghost"
                    size="sm"
                    onClick={() => setDeleteTarget(selectedDoc)}
                    icon={<Trash2 size={12} />}
                  >
                    删除
                  </Button>
                </div>
              </div>

              <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4">
                {documentTextQuery.isLoading ? (
                  <LoadingState label="正在读取正文…" />
                ) : textData ? (
                  <>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div>
                        <FieldLabel htmlFor="doc-title">标题</FieldLabel>
                        <Input
                          id="doc-title"
                          value={titleDraft}
                          onChange={(event) => setTitleDraft(event.target.value)}
                          disabled={metadataMutation.isPending}
                        />
                      </div>
                      <div>
                        <FieldLabel htmlFor="doc-tags">标签（逗号分隔）</FieldLabel>
                        <Input
                          id="doc-tags"
                          value={tagsDraft}
                          onChange={(event) => setTagsDraft(event.target.value)}
                          placeholder="例如：工作, 预算"
                          disabled={metadataMutation.isPending}
                        />
                      </div>
                    </div>
                    <div className="mt-2 flex justify-end">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => metadataMutation.mutate()}
                        loading={metadataMutation.isPending}
                        disabled={!metadataDirty}
                        icon={<Check size={12} />}
                      >
                        保存标题与标签
                      </Button>
                    </div>

                    <div className="mt-4 border-t border-[var(--hairline)] pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-[12.5px] font-semibold text-[var(--text-1)]">
                            正文与版本
                          </div>
                          <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
                            {editable
                              ? "保存正文会自动保留上一个版本，可随时下载旧版。"
                              : "二进制文档可查看提取正文并下载；修改正文请使用支持文本的格式或重新上传。"}
                            {textData.truncated ? " 提取文本过长已截断。" : ""}
                          </div>
                        </div>
                        {editable ? (
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => textMutation.mutate()}
                            loading={textMutation.isPending}
                            disabled={!textDirty}
                            icon={<Check size={12} />}
                          >
                            保存为新版本
                          </Button>
                        ) : null}
                      </div>
                      {editable ? (
                        <Textarea
                          value={textDraft}
                          onChange={(event) => setTextDraft(event.target.value)}
                          aria-label="文档正文"
                          className="thin-scroll mt-2 min-h-[340px] font-mono text-[12px] leading-5"
                        />
                      ) : (
                        <pre className="thin-scroll mt-2 max-h-[360px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 font-mono text-[12px] leading-5 text-[var(--text-1)]">
                          {textDraft || "（没有可提取的文本，请下载原文件查看）"}
                        </pre>
                      )}
                    </div>

                    {selectedDoc.versions.length > 0 ? (
                      <div className="mt-4 border-t border-[var(--hairline)] pt-3">
                        <div className="text-[12.5px] font-semibold text-[var(--text-1)]">
                          历史版本
                        </div>
                        <ul className="mt-2 space-y-1.5">
                          {selectedDoc.versions
                            .slice()
                            .reverse()
                            .map((version) => (
                              <li
                                key={version.id}
                                className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px]"
                              >
                                <span className="font-mono text-[var(--text-2)]">{version.id}</span>
                                <span className="text-[var(--text-3)]">
                                  {formatBytes(version.size)}
                                </span>
                                <span className="text-[var(--text-3)]">
                                  {formatDateTime(version.createdAt)}
                                </span>
                                <a
                                  href={api.documentVersionDownloadUrl(selectedDoc.id, version.id)}
                                  className="ml-auto inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
                                >
                                  <Download size={11} />
                                  下载
                                </a>
                              </li>
                            ))}
                        </ul>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <EmptyState title="没有可显示的文档内容" />
                )}
              </div>
            </div>
          ) : null}
        </Card>
      </div>

      <Modal
        open={creating}
        onOpenChange={(open) => {
          if (!createMutation.isPending) setCreating(open);
        }}
        title="新建文档"
        description="支持直接生成 Markdown / 文本 / CSV / JSON / Word / Excel；也可以从本地选择文件上传。"
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setCreating(false)}
              disabled={createMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (!newName.trim()) {
                  setCreateError("文件名不能为空");
                  return;
                }
                setCreateError(null);
                createMutation.mutate();
              }}
              loading={createMutation.isPending}
              disabled={!newName.trim()}
            >
              创建文档
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {createError ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
            >
              {createError}
            </div>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="doc-new-name">文件名</FieldLabel>
              <Input
                id="doc-new-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="例如 report.docx"
                autoFocus
              />
            </div>
            <div>
              <FieldLabel htmlFor="doc-new-title">标题（可选）</FieldLabel>
              <Input
                id="doc-new-title"
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="例如 月度开销表"
              />
            </div>
            <div>
              <FieldLabel htmlFor="doc-new-format">格式</FieldLabel>
              <Select
                id="doc-new-format"
                value={newFormat}
                onChange={(event) => {
                  const format = event.target.value as CreateFormat;
                  setNewFormat(format);
                  const base = newName.trim().replace(/\.[^./]+$/, "") || "report";
                  setNewName(base + "." + format);
                }}
              >
                {FORMAT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="doc-new-tags">标签（逗号分隔，可选）</FieldLabel>
              <Input
                id="doc-new-tags"
                value={newTags}
                onChange={(event) => setNewTags(event.target.value)}
                placeholder="例如 工作, 预算"
              />
            </div>
          </div>
          <div>
            <FieldLabel htmlFor="doc-new-text">
              正文{newFormat === "xlsx" ? "（按行与逗号分列生成表格）" : ""}
            </FieldLabel>
            <Textarea
              id="doc-new-text"
              value={newText}
              onChange={(event) => setNewText(event.target.value)}
              placeholder={newFormat === "xlsx" ? "日期,事项,金额\n2026-12-01,房租,3000" : "文档正文…"}
              className="thin-scroll min-h-[180px] font-mono text-[12px] leading-5"
            />
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteTarget(null);
        }}
        title="删除文档？"
        description={
          deleteTarget
            ? `「${deleteTarget.title || deleteTarget.name}」及其历史版本会被一起删除，且无法恢复。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
        }}
      />
    </PageLayout>
  );
}
