import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentView } from "@hl/contracts";
import { api } from "../../../../core/index.ts";
import {
  CheckIcon,
  DownloadIcon,
  FileTextIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from "../../../icons.tsx";
import { Badge, Button, Card, EmptyState, PageContent } from "../../ui/controls.tsx";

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

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

function isEditableText(doc: DocumentView): boolean {
  const lower = doc.name.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function parseTags(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary);
}

export function DocumentsPanel() {
  const [documents, setDocuments] = useState<DocumentView[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<DocumentView | null>(null);
  const [docText, setDocText] = useState("");
  const [draftText, setDraftText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("report.md");
  const [newTitle, setNewTitle] = useState("");
  const [newFormat, setNewFormat] = useState<CreateFormat>("md");
  const [newTags, setNewTags] = useState("");
  const [newText, setNewText] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDocuments = useCallback(async (nextQuery = query, selectId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.documents(nextQuery);
      setDocuments(result.documents);
      const wanted = selectId ?? selectedId;
      if (wanted && !result.documents.some((doc) => doc.id === wanted)) {
        setSelectedId(null);
        setSelected(null);
        setDocText("");
        setDraftText("");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [query, selectedId]);

  useEffect(() => {
    void loadDocuments(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const selectDocument = useCallback(async (id: string) => {
    setSelectedId(id);
    setBusy("load:" + id);
    setError(null);
    try {
      const result = await api.readDocumentText(id);
      setSelected(result.document);
      setDocText(result.text);
      setDraftText(result.text);
      setTruncated(result.truncated);
      setTitleDraft(result.document.title);
      setTagsDraft(result.document.tags.join(", "));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, []);

  async function createDocument(): Promise<void> {
    const name = newName.trim();
    if (!name || busy) return;
    setBusy("create");
    setError(null);
    try {
      const result = await api.saveDocument({
        name,
        ...(newTitle.trim() ? { title: newTitle.trim() } : {}),
        tags: parseTags(newTags),
        format: newFormat,
        text: newText,
      });
      setCreating(false);
      setNewName("report.md");
      setNewTitle("");
      setNewFormat("md");
      setNewTags("");
      setNewText("");
      await loadDocuments(query, result.document.id);
      await selectDocument(result.document.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function uploadFile(file: File): Promise<void> {
    if (busy) return;
    setBusy("upload");
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await api.saveDocument({
        name: file.name,
        title: file.name,
        tags: parseTags(newTags),
        contentBase64: bytesToBase64(bytes),
      });
      setCreating(false);
      setNewTags("");
      await loadDocuments(query, result.document.id);
      await selectDocument(result.document.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function saveMetadata(): Promise<void> {
    if (!selected || busy) return;
    setBusy("meta");
    setError(null);
    try {
      const result = await api.updateDocument(selected.id, {
        title: titleDraft,
        tags: parseTags(tagsDraft),
      });
      setSelected(result.document);
      setTitleDraft(result.document.title);
      setTagsDraft(result.document.tags.join(", "));
      await loadDocuments(query, result.document.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveTextVersion(): Promise<void> {
    if (!selected || busy) return;
    setBusy("text");
    setError(null);
    try {
      const result = await api.updateDocument(selected.id, { text: draftText });
      setSelected(result.document);
      setDocText(draftText);
      setTruncated(false);
      await loadDocuments(query, result.document.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function deleteSelected(): Promise<void> {
    if (!selected || busy) return;
    if (!window.confirm(`删除文档「${selected.title}」？旧版本也会一起删除。`)) return;
    setBusy("delete");
    setError(null);
    try {
      await api.deleteDocument(selected.id);
      setSelectedId(null);
      setSelected(null);
      setDocText("");
      setDraftText("");
      await loadDocuments(query, "");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageContent>
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="relative w-full sm:min-w-[200px] sm:flex-1">
          <SearchIcon size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索文档名称、标题或标签…"
            aria-label="搜索文档"
            className="h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] pl-8 pr-3 text-[12.5px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void loadDocuments(query)}
          disabled={loading}
        >
          {loading ? "刷新中…" : "刷新"}
        </Button>
        <Button size="sm" variant="primary" onClick={() => setCreating((open) => !open)}>
          <PlusIcon size={13} />
          新建文档
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy !== null}
        >
          上传文件
        </Button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          aria-label="上传文档文件"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void uploadFile(file);
          }}
        />
      </div>

      {error ? (
        <div className="mb-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700" role="alert">
          {error}
        </div>
      ) : null}

      {creating ? (
        <Card className="mb-4 p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-1)]">新建文档</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                支持直接生成 Markdown / 文本 / CSV / JSON / Word / Excel；也可以从本地选择文件上传。
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭新建文档"
              onClick={() => setCreating(false)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--surface-2)]"
            >
              <XIcon size={12} />
            </button>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">文件名</span>
              <input
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="例如 report.docx"
                aria-label="新文档文件名"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">标题（可选）</span>
              <input
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="例如 月度开销表"
                aria-label="新文档标题"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">格式</span>
              <select
                value={newFormat}
                onChange={(event) => {
                  const format = event.target.value as CreateFormat;
                  setNewFormat(format);
                  const base = newName.trim().replace(/\.[^./]+$/, "") || "report";
                  setNewName(base + "." + format);
                }}
                aria-label="新文档格式"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              >
                {FORMAT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[11.5px] text-[var(--text-3)]">标签（逗号分隔，可选）</span>
              <input
                value={newTags}
                onChange={(event) => setNewTags(event.target.value)}
                placeholder="例如 工作, 预算"
                aria-label="新文档标签"
                className="mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12.5px] text-[var(--text-1)] focus:outline-none"
              />
            </label>
          </div>
          <label className="mt-2 block">
            <span className="text-[11.5px] text-[var(--text-3)]">
              正文{newFormat === "xlsx" ? "（按行与逗号分列生成表格）" : ""}
            </span>
            <textarea
              value={newText}
              onChange={(event) => setNewText(event.target.value)}
              rows={4}
              placeholder={newFormat === "xlsx" ? "日期,事项,金额\n2026-12-01,房租,3000" : "文档正文…"}
              aria-label="新文档正文"
              className="mt-1 w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 font-mono text-[12px] leading-5 text-[var(--text-1)] focus:outline-none"
            />
          </label>
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || !newName.trim()}
              onClick={() => void createDocument()}
            >
              {busy === "create" ? "保存中…" : "创建文档"}
            </Button>
          </div>
        </Card>
      ) : null}

      {documents.length === 0 && !loading ? (
        <EmptyState
          icon={<FileTextIcon size={18} />}
          title="文档工作区还是空的"
          description="让助手帮你写报告、整理表格，或在这里新建/上传 Word、Excel、PDF、Markdown 等文档。"
          action={
            <Button variant="primary" onClick={() => setCreating(true)}>
              <PlusIcon size={13} />
              新建文档
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-[300px_minmax(0,1fr)]">
          <div className="space-y-2">
            {documents.map((doc) => {
              const active = doc.id === selectedId;
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => void selectDocument(doc.id)}
                  className={
                    "w-full rounded-[var(--radius-lg)] border p-3 text-left transition " +
                    (active
                      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                      : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                  }
                >
                  <div className="flex items-center gap-2">
                    <FileTextIcon size={14} className="shrink-0 text-[var(--text-2)]" />
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-[var(--text-1)]">
                      {doc.title || doc.name}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-3)]">{doc.name}</div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                    <span>{formatBytes(doc.size)}</span>
                    <span>·</span>
                    <span>{formatTime(doc.updatedAt)}</span>
                    {doc.versions.length > 0 ? <Badge tone="neutral">{doc.versions.length} 个旧版本</Badge> : null}
                  </div>
                  {doc.tags.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {doc.tags.map((tag) => (
                        <span key={tag} className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-2)]">
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="min-w-0">
            {selected ? (
              <Card className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-semibold text-[var(--text-1)]">{selected.title || selected.name}</div>
                    <div className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--text-3)]">
                      {selected.name} · {formatBytes(selected.size)} · 更新于 {formatTime(selected.updatedAt)}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <a
                      href={api.documentDownloadUrl(selected.id)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] font-medium text-[var(--text-1)] transition hover:bg-[var(--surface-2)]"
                    >
                      <DownloadIcon size={12} />
                      下载
                    </a>
                    <Button size="sm" variant="ghost" onClick={() => void deleteSelected()} disabled={busy !== null}>
                      <TrashIcon size={12} />
                      删除
                    </Button>
                  </div>
                </div>

                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-[11.5px] text-[var(--text-3)]">标题</span>
                    <input
                      value={titleDraft}
                      onChange={(event) => setTitleDraft(event.target.value)}
                      aria-label="文档标题"
                      className="mt-1 h-8 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11.5px] text-[var(--text-3)]">标签（逗号分隔）</span>
                    <input
                      value={tagsDraft}
                      onChange={(event) => setTagsDraft(event.target.value)}
                      aria-label="文档标签"
                      className="mt-1 h-8 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] focus:outline-none"
                    />
                  </label>
                </div>
                <div className="mt-2 flex justify-end">
                  <Button size="sm" variant="secondary" onClick={() => void saveMetadata()} disabled={busy !== null}>
                    <CheckIcon size={11} />
                    保存标题与标签
                  </Button>
                </div>

                <div className="mt-4 border-t border-[var(--hairline)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-[12.5px] font-semibold text-[var(--text-1)]">正文与版本</div>
                      <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                        {isEditableText(selected)
                          ? "保存正文会自动保留上一个版本，可随时下载旧版。"
                          : "二进制文档可查看提取正文并下载；修改正文请使用支持文本的格式或重新上传。"}
                        {truncated ? " 提取文本过长已截断。" : ""}
                      </div>
                    </div>
                    {isEditableText(selected) ? (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void saveTextVersion()}
                        disabled={busy !== null || draftText === docText}
                      >
                        <CheckIcon size={11} />
                        {busy === "text" ? "保存中…" : "保存为新版本"}
                      </Button>
                    ) : null}
                  </div>
                  {isEditableText(selected) ? (
                    <textarea
                      value={draftText}
                      onChange={(event) => setDraftText(event.target.value)}
                      rows={12}
                      aria-label="文档正文"
                      className="thin-scroll mt-2 w-full resize-y rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5 font-mono text-[12px] leading-5 text-[var(--text-1)] focus:outline-none"
                    />
                  ) : (
                    <pre className="thin-scroll mt-2 max-h-[360px] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-2)] px-3 py-2.5 font-mono text-[12px] leading-5 text-[var(--text-1)]">
                      {docText || "（没有可提取的文本，请下载原文件查看）"}
                    </pre>
                  )}
                </div>

                {selected.versions.length > 0 ? (
                  <div className="mt-4 border-t border-[var(--hairline)] pt-3">
                    <div className="text-[12px] font-semibold text-[var(--text-1)]">历史版本</div>
                    <ul className="mt-2 space-y-1.5">
                      {selected.versions.slice().reverse().map((version) => (
                        <li key={version.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px]">
                          <span className="font-mono text-[var(--text-2)]">{version.id}</span>
                          <span className="text-[var(--text-3)]">{formatBytes(version.size)}</span>
                          <span className="text-[var(--text-3)]">{formatTime(version.createdAt)}</span>
                          <a
                            href={api.documentVersionDownloadUrl(selected.id, version.id)}
                            className="ml-auto inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
                          >
                            <DownloadIcon size={11} />
                            下载
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </Card>
            ) : (
              <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-14 text-center text-[12px] text-[var(--text-3)]">
                {loading ? "正在加载文档…" : "从左侧选择一个文档查看正文、版本与下载。"}
              </div>
            )}
          </div>
        </div>
      )}
    </PageContent>
  );
}
