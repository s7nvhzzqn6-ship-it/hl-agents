import {
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  KnowledgeCommitView,
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeSearchResultView,
  KnowledgeSuggestionView,
  KnowledgeFolderView,
  KnowledgeStatus,
  KnowledgeType,
  KnowledgeView as KnowledgeSnapshot,
} from "@hl/protocol";
import { api } from "../core/index.ts";
import {
  ChevronDownIcon,
  FileTextIcon,
  FolderIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  XIcon,
} from "./icons.tsx";

const TYPES: KnowledgeType[] = ["pitfall", "runbook", "concept", "tool", "project"];

const TYPE_DIR: Record<KnowledgeType, string> = {
  pitfall: "pitfalls",
  runbook: "runbooks",
  concept: "concepts",
  tool: "tools",
  project: "projects",
};

const SUGGESTION_META: Record<
  KnowledgeSuggestionView["kind"],
  { label: string; chip: string }
> = {
  duplicate: { label: "可能重复", chip: "bg-amber-500/10 text-amber-700" },
  fragment: { label: "碎片知识", chip: "bg-sky-500/10 text-sky-700" },
  stale: { label: "长期未更新", chip: "bg-violet-500/10 text-violet-700" },
};

function docFolder(id: string): string {
  return id.split("/").slice(1, -1).join("/");
}

function inFolder(docId: string, folder: string | null): boolean {
  if (!folder) return true;
  if (folder === "_archive") return docId.startsWith("_archive/");
  const relative = folder.split("/").slice(1).join("/");
  return !docId.startsWith("_archive/") && docFolder(docId) === relative;
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function headingId(text: string): string {
  return "note-" + text.replace(/[^\w\u4e00-\u9fff]+/g, "-").slice(0, 48);
}

function slugify(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return ascii || "doc-" + Date.now().toString(36);
}

const TYPE_META: Record<KnowledgeType, { label: string; dot: string; chip: string; hint: string }> = {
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

const STATUS_META: Record<KnowledgeStatus, { label: string; chip: string }> = {
  active: { label: "生效", chip: "bg-emerald-500/10 text-emerald-700" },
  draft: { label: "草稿", chip: "bg-zinc-500/10 text-zinc-600" },
  archived: { label: "归档", chip: "bg-black/[0.05] text-zinc-500" },
};

const CONFIDENCE_LABEL: Record<KnowledgeConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

const INDEX_INJECT_LIMIT = 2000;

function formatWhen(value?: string): string {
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

function formatDate(value: string, withTime = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

function formatFull(value?: string): string {
  if (!value) return "未知";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function MenuItem({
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
      {hint ? <span className="shrink-0 text-[10px] text-zinc-400">{hint}</span> : null}
    </button>
  );
}

function TypeChip({ type }: { type: KnowledgeType }) {
  const meta = TYPE_META[type];
  return (
    <span className={"rounded-full px-1.5 py-px text-[10px] " + meta.chip}>{meta.label}</span>
  );
}

/**
 * Bot 专属知识库：独立于长期记忆的“踩坑经验库”。
 * 这里不把全文塞进上下文——每轮只注入索引，正文由 Bot 检索后按需读取。
 */
export function KnowledgePage({
  botId,
  botName,
  onClose,
  onError,
}: {
  botId: string;
  botName: string;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [view, setView] = useState<KnowledgeSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"docs" | "index" | "maintenance">("docs");
  const [filter, setFilter] = useState<KnowledgeType | "all">("all");
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [results, setResults] = useState<KnowledgeSearchResultView[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [mode, setMode] = useState<"read" | "edit" | "new">("read");
  const [commits, setCommits] = useState<KnowledgeCommitView[]>([]);
  const [diff, setDiff] = useState<{ hash: string; text: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<"files" | "note">("files");
  const [dragItem, setDragItem] = useState<{ kind: "doc" | "folder"; id: string } | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    kind: "doc" | "folder" | "root";
    id: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<{
    kind: "doc" | "folder";
    id: string;
    value: string;
  } | null>(null);
  const [currentFolder, setCurrentFolder] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<string[]>([]);
  const [folderForm, setFolderForm] = useState<{ parent: string; name: string } | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<KnowledgeSuggestionView[]>([]);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);

  const [dTitle, setDTitle] = useState("");
  const [dType, setDType] = useState<KnowledgeType>("pitfall");
  const [dTags, setDTags] = useState("");
  const [dStatus, setDStatus] = useState<KnowledgeStatus>("draft");
  const [dConfidence, setDConfidence] = useState<KnowledgeConfidence>("medium");
  const [dLocked, setDLocked] = useState(false);
  const [dBody, setDBody] = useState("");
  const [dFolder, setDFolder] = useState("");
  const [preview, setPreview] = useState(false);

  const detailRef = useRef<HTMLDivElement | null>(null);

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async (): Promise<KnowledgeSnapshot | null> => {
    setLoading(true);
    try {
      const next = await api.knowledge(botId);
      setView(next);
      return next;
    } catch (error) {
      fail(error);
      return null;
    } finally {
      setLoading(false);
    }
  }, [botId, fail]);

  useEffect(() => {
    setSelectedId(null);
    setOpenTabs([]);
    setMobilePane("files");
    setMode("read");
    setResults(null);
    setSubmittedQuery("");
    setQuery("");
    setDiff(null);
    setCommits([]);
    setTab("docs");
    setCurrentFolder(null);
    setCollapsedFolders([]);
    setSuggestions([]);
    void load();
  }, [botId, load]);

  const loadMaintenance = useCallback(async () => {
    setMaintenanceLoading(true);
    try {
      const next = await api.knowledgeMaintenance(botId);
      setSuggestions(next.suggestions);
    } catch (error) {
      fail(error);
    } finally {
      setMaintenanceLoading(false);
    }
  }, [botId, fail]);

  useEffect(() => {
    if (tab === "maintenance") void loadMaintenance();
  }, [tab, loadMaintenance]);

  const selected = (view?.docs ?? []).find((doc) => doc.id === selectedId) ?? null;
  const docTitle = (id: string): string =>
    view?.docs.find((doc) => doc.id === id)?.title ?? id.split("/").pop() ?? id;

  function closeTab(id: string): void {
    const next = openTabs.filter((entry) => entry !== id);
    setOpenTabs(next);
    if (selectedId === id) {
      setSelectedId(next[next.length - 1] ?? null);
      setMode("read");
      if (next.length === 0) setMobilePane("files");
    }
  }

  const loadCommits = useCallback(
    (id: string) => {
      void api
        .knowledgeCommits(botId, id)
        .then((next) => setCommits(next.commits))
        .catch(() => setCommits([]));
    },
    [botId],
  );

  const selectDoc = useCallback(
    async (id: string) => {
      try {
        const full = await api.knowledgeDoc(botId, id);
        setSelectedId(full.id);
        setOpenTabs((prev) => (prev.includes(full.id) ? prev : [...prev, full.id]));
        setMobilePane("note");
        setMode("read");
        setMoveOpen(false);
        setDiff(null);
        setHistoryOpen(false);
        loadCommits(full.id);
        if (detailRef.current) detailRef.current.scrollTop = 0;
      } catch (error) {
        fail(error);
      }
    },
    [botId, fail, loadCommits],
  );

  function startEdit(): void {
    if (!selected) return;
    setDTitle(selected.title);
    setDType(selected.type);
    setDTags(selected.tags.join(", "));
    setDStatus(selected.status);
    setDConfidence(selected.confidence);
    setDLocked(selected.lockedByUser);
    setDBody(selected.body);
    setPreview(false);
    setMoveOpen(false);
    setMode("edit");
  }

  function startNew(type: KnowledgeType, folder?: string): void {
    setMobilePane("note");
    setSelectedId(null);
    setDTitle("");
    setDType(type);
    setDFolder(folder ?? currentFolder ?? "");
    setDTags("");
    setDStatus("draft");
    setDConfidence("medium");
    setDLocked(false);
    setDBody("");
    setPreview(false);
    setCommits([]);
    setDiff(null);
    setMoveOpen(false);
    setMode("new");
  }

  const save = useCallback(async () => {
    if (!dTitle.trim() || !dBody.trim()) {
      onError("标题和正文不能为空");
      return;
    }
    setBusy(true);
    try {
      const tags = dTags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
      const doc =
        mode === "new"
          ? await api.knowledgeCreate(botId, {
              id: dFolder ? dFolder + "/" + slugify(dTitle) : undefined,
              title: dTitle,
              type: dType,
              tags,
              body: dBody,
              status: dStatus,
              confidence: dConfidence,
            })
          : await api.knowledgeUpdate(botId, selectedId!, {
              title: dTitle,
              type: dType,
              tags,
              body: dBody,
              status: dStatus,
              confidence: dConfidence,
              lockedByUser: dLocked,
            });
      await load();
      setSelectedId(doc.id);
      setOpenTabs((prev) => (prev.includes(doc.id) ? prev : [...prev, doc.id]));
      setMobilePane("note");
      setMode("read");
      loadCommits(doc.id);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, dBody, dConfidence, dFolder, dLocked, dStatus, dTags, dTitle, dType, fail, load, loadCommits, mode, onError, selectedId]);

  const archiveDoc = useCallback(
    async (doc: KnowledgeDocView) => {
      const restoring = doc.status === "archived";
      if (!restoring && !window.confirm("归档这篇知识？归档后不再参与检索与索引。")) return;
      setBusy(true);
      try {
        if (restoring) await api.knowledgeRestore(botId, doc.id);
        else await api.knowledgeArchive(botId, doc.id);
        await load();
        setSelectedId(null);
        setOpenTabs((prev) => prev.filter((id) => id !== doc.id));
        setMobilePane("files");
        setMode("read");
        setCommits([]);
        setDiff(null);
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [botId, fail, load],
  );

  const archive = useCallback(async () => {
    if (selected) await archiveDoc(selected);
  }, [archiveDoc, selected]);

  const toggleLock = useCallback(async () => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const doc = await api.knowledgeUpdate(botId, selected.id, {
        lockedByUser: !selected.lockedByUser,
      });
      await load();
      setSelectedId(doc.id);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, busy, fail, load, selected]);

  const deleteDoc = useCallback(
    async (doc: KnowledgeDocView) => {
      if (busy) return;
      if (!window.confirm("彻底删除这篇知识？物理文件会移除，但知识库 Git 历史仍可恢复。")) return;
      setBusy(true);
      try {
        await api.knowledgeDelete(botId, doc.id);
        await load();
        setSelectedId(null);
        setOpenTabs((prev) => prev.filter((id) => id !== doc.id));
        setMobilePane("files");
        setMode("read");
        setCommits([]);
        setDiff(null);
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [botId, busy, fail, load],
  );

  const hardDelete = useCallback(async () => {
    if (selected) await deleteDoc(selected);
  }, [deleteDoc, selected]);

  const moveDoc = useCallback(
    async (folder: string) => {
      if (!selected || busy) return;
      setBusy(true);
      try {
        const next = await api.knowledgeMoveDoc(botId, selected.id, folder);
        await load();
        setSelectedId(next.doc.id);
        setMoveOpen(false);
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [botId, busy, fail, load, selected],
  );

  const createFolder = useCallback(async () => {
    if (!folderForm?.name.trim() || busy) return;
    setBusy(true);
    try {
      await api.knowledgeFolders.create(botId, folderForm.parent + "/" + slugify(folderForm.name));
      await load();
      setCollapsedFolders((prev) => prev.filter((id) => id !== folderForm.parent));
      setFolderForm(null);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, busy, fail, folderForm, load]);

  const removeFolder = useCallback(
    async (folder: KnowledgeFolderView) => {
      if (!window.confirm("删除空目录「" + folder.path + "」？非空目录需要先移走文档。")) return;
      setBusy(true);
      try {
        await api.knowledgeFolders.delete(botId, folder.id);
        await load();
        if (currentFolder === folder.id) setCurrentFolder(null);
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [botId, currentFolder, fail, load],
  );

  function beginDrag(event: DragEvent, kind: "doc" | "folder", id: string): void {
    setDragItem({ kind, id });
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", kind + ":" + id);
  }

  function endDrag(): void {
    setDragItem(null);
    setDropFolder(null);
  }

  function canDropHere(parentId: string): boolean {
    if (!dragItem || parentId === "_archive") return false;
    if (dragItem.kind === "doc") return true;
    const parentOfDrag = dragItem.id.split("/").slice(0, -1).join("/");
    if (parentId === parentOfDrag) return false;
    return parentId !== dragItem.id && !parentId.startsWith(dragItem.id + "/");
  }

  async function dropOn(parentId: string): Promise<void> {
    if (!dragItem || !canDropHere(parentId)) return;
    const item = dragItem;
    setDragItem(null);
    setDropFolder(null);
    setBusy(true);
    try {
      if (item.kind === "doc") {
        const doc = view?.docs.find((entry) => entry.id === item.id);
        if (!doc) return;
        const relative = parentId.split("/").slice(1).join("/");
        if (docFolder(doc.id) === relative) return;
        const next = await api.knowledgeMoveDoc(botId, item.id, parentId);
        await load();
        setSelectedId(next.doc.id);
        setOpenTabs((prev) => prev.map((id) => (id === item.id ? next.doc.id : id)));
        setCurrentFolder(parentId);
        setMobilePane("note");
        return;
      }
      const result = await api.knowledgeFolders.move(botId, item.id, parentId);
      const oldPrefix = item.id + "/";
      const newPrefix = result.folder.id + "/";
      setSelectedId((prev) =>
        prev && prev.startsWith(oldPrefix) ? newPrefix + prev.slice(oldPrefix.length) : prev,
      );
      setOpenTabs((prev) =>
        prev.map((id) => (id.startsWith(oldPrefix) ? newPrefix + id.slice(oldPrefix.length) : id)),
      );
      setCurrentFolder((prev) =>
        prev && (prev === item.id || prev.startsWith(oldPrefix))
          ? newPrefix + prev.slice(oldPrefix.length)
          : prev,
      );
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!contextMenu) return;
    const close = (): void => setContextMenu(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  function openContextMenu(
    event: ReactMouseEvent,
    kind: "doc" | "folder" | "root",
    id: string,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const width = 208;
    const height = kind === "doc" ? 320 : 240;
    setContextMenu({
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)),
      kind,
      id,
    });
  }

  function startRename(kind: "doc" | "folder", id: string, value: string): void {
    setContextMenu(null);
    setRenaming({ kind, id, value });
  }

  async function commitRename(): Promise<void> {
    if (!renaming || busy) return;
    const value = renaming.value.trim();
    if (!value) return;
    const { kind, id } = renaming;
    setRenaming(null);
    setBusy(true);
    try {
      if (kind === "doc") {
        const result = await api.knowledgeRenameDoc(botId, id, value);
        await load();
        setSelectedId(result.doc.id);
        setOpenTabs((prev) => prev.map((entry) => (entry === id ? result.doc.id : entry)));
      } else {
        const parent = id.split("/").slice(0, -1).join("/");
        const result = await api.knowledgeFolders.move(botId, id, parent, value);
        const oldPrefix = id + "/";
        const newPrefix = result.folder.id + "/";
        setSelectedId((prev) =>
          prev && prev.startsWith(oldPrefix) ? newPrefix + prev.slice(oldPrefix.length) : prev,
        );
        setOpenTabs((prev) =>
          prev.map((entry) =>
            entry.startsWith(oldPrefix) ? newPrefix + entry.slice(oldPrefix.length) : entry,
          ),
        );
        setCurrentFolder((prev) =>
          prev && (prev === id || prev.startsWith(oldPrefix))
            ? newPrefix + prev.slice(oldPrefix.length)
            : prev,
        );
        await load();
      }
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  const applySuggestion = useCallback(
    async (suggestionId: string, action: "merge" | "archive" | "delete") => {
      if (action === "delete" && !window.confirm("彻底删除建议里的文档？Git 历史仍可恢复。")) return;
      setBusy(true);
      try {
        await api.knowledgeApplySuggestion(botId, suggestionId, action);
        await load();
        await loadMaintenance();
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [botId, fail, load, loadMaintenance],
  );

  const search = useCallback(async () => {
    const value = query.trim();
    if (!value) {
      setResults(null);
      setSubmittedQuery("");
      return;
    }
    setBusy(true);
    try {
      const next = await api.knowledgeSearch(botId, value, {
        limit: 20,
        type: filter === "all" ? undefined : filter,
      });
      setResults(next.results);
      setSubmittedQuery(value);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, fail, filter, query]);

  function clearSearch(): void {
    setQuery("");
    setSubmittedQuery("");
    setResults(null);
  }

  const copy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      onError("复制失败，请手动选中文本");
    }
  }, [onError]);

  const summary = view?.summary;
  function newType(): KnowledgeType {
    if (currentFolder && currentFolder !== "_archive") {
      const root = currentFolder.split("/")[0];
      const found = TYPES.find((type) => TYPE_DIR[type] === root);
      if (found) return found;
    }
    return filter === "all" ? "pitfall" : filter;
  }
  const docs = useMemo(
    () =>
      (view?.docs ?? []).filter(
        (doc) =>
          (showArchived || doc.status !== "archived") &&
          (filter === "all" || doc.type === filter),
      ),
    [filter, showArchived, view],
  );
  const folders = view?.folders ?? [];
  const folderDocs = docs.filter((doc) => inFolder(doc.id, currentFolder));
  const displayed = results ?? folderDocs;

  function childFolders(parent: string): KnowledgeFolderView[] {
    return folders.filter(
      (folder) =>
        folder.id.startsWith(parent + "/") &&
        !folder.id.slice(parent.length + 1).includes("/"),
    );
  }

  function folderFormRow(parent: string, depth: number): ReactNode {
    if (folderForm?.parent !== parent) return null;
    return (
      <div className="flex items-center gap-1 py-1" style={{ paddingLeft: 18 + depth * 12 }}>
        <input
          autoFocus
          value={folderForm.name}
          onChange={(event) => setFolderForm({ parent, name: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void createFolder();
            }
            if (event.key === "Escape") setFolderForm(null);
          }}
          placeholder="子目录名"
          aria-label="新目录名"
          className="h-7 min-w-0 flex-1 rounded border border-black/10 bg-white px-2 text-[11px] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void createFolder()}
          disabled={busy || !folderForm.name.trim()}
          className="h-7 rounded bg-zinc-900 px-2 text-[10px] text-white disabled:opacity-40"
        >
          建
        </button>
        <button
          type="button"
          onClick={() => setFolderForm(null)}
          aria-label="取消新建目录"
          className="flex h-7 w-6 items-center justify-center rounded text-zinc-500 hover:bg-black/[0.05]"
        >
          <XIcon size={10} />
        </button>
      </div>
    );
  }

  function renderDoc(doc: KnowledgeDocView, depth: number): ReactNode {
    if (renaming?.kind === "doc" && renaming.id === doc.id) {
      return (
        <div
          key={doc.id}
          className="flex items-center gap-1.5 py-1"
          style={{ paddingLeft: 10 + depth * 12 }}
        >
          <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
          <input
            autoFocus
            value={renaming.value}
            onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void commitRename();
              }
              if (event.key === "Escape") setRenaming(null);
            }}
            onFocus={(event) => event.currentTarget.select()}
            aria-label="重命名文档"
            className="h-7 min-w-0 flex-1 rounded border border-sky-400 bg-white px-1.5 text-[12px] focus:outline-none"
          />
        </div>
      );
    }
    return (
      <button
        key={doc.id}
        type="button"
        onClick={() => void selectDoc(doc.id)}
        onContextMenu={(event) => {
          void selectDoc(doc.id);
          openContextMenu(event, "doc", doc.id);
        }}
        draggable
        onDragStart={(event) => beginDrag(event, "doc", doc.id)}
        onDragEnd={endDrag}
        title={doc.id + "（右键操作，可拖动到其他目录）"}
        className={
          "flex w-full items-center gap-1.5 rounded-lg py-2 pr-1 text-left text-[12px] sm:py-1.5 sm:text-[11.5px] transition " +
          (dragItem?.kind === "doc" && dragItem.id === doc.id ? "opacity-40 " : "") +
          (selectedId === doc.id
            ? "bg-white font-medium text-zinc-900 shadow-sm"
            : "text-zinc-600 hover:bg-black/[0.035]")
        }
        style={{ paddingLeft: 10 + depth * 12 }}
      >
        <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
        <span className="min-w-0 flex-1 truncate">{doc.title}</span>
        {doc.lockedByUser ? <LockIcon size={9} className="shrink-0 text-amber-600" /> : null}
      </button>
    );
  }

  function renderFolder(folder: KnowledgeFolderView, depth: number): ReactNode {
    const children = childFolders(folder.id);
    const collapsed = collapsedFolders.includes(folder.id);
    const folderDocs = docs.filter((doc) =>
      folder.type === "_archive"
        ? doc.id.startsWith("_archive/") && docFolder(doc.id) === folder.path
        : !doc.id.startsWith("_archive/") && docFolder(doc.id) === folder.path,
    );
    const type = folder.type === "_archive" ? null : folder.type;
    return (
      <div key={folder.id}>
        <div
          onDragOver={(event) => {
            if (!canDropHere(folder.id)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropFolder(folder.id);
          }}
          onDragLeave={() => setDropFolder((prev) => (prev === folder.id ? null : prev))}
          onDrop={(event) => {
            event.preventDefault();
            void dropOn(folder.id);
          }}
          className={
            "flex items-center gap-0.5 rounded-lg pr-1 transition " +
            (dropFolder === folder.id ? "bg-sky-500/10 ring-1 ring-sky-400/70 " : "") +
            (currentFolder === folder.id ? "bg-white shadow-sm" : "hover:bg-black/[0.035]")
          }
          style={{ paddingLeft: 2 + depth * 12 }}
        >
          <button
            type="button"
            onClick={() =>
              setCollapsedFolders((prev) =>
                prev.includes(folder.id)
                  ? prev.filter((id) => id !== folder.id)
                  : [...prev, folder.id],
              )
            }
            aria-label={collapsed ? "展开目录" : "收起目录"}
            className="flex h-8 w-6 shrink-0 items-center justify-center sm:h-6 sm:w-4 text-zinc-400"
          >
            <ChevronDownIcon size={9} className={collapsed ? "-rotate-90" : ""} />
          </button>
          {renaming?.kind === "folder" && renaming.id === folder.id ? (
            <div className="flex min-w-0 flex-1 items-center gap-1 py-1">
              <FolderIcon size={11} className="shrink-0 text-zinc-400" />
              <input
                autoFocus
                value={renaming.value}
                onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitRename();
                  }
                  if (event.key === "Escape") setRenaming(null);
                }}
                onFocus={(event) => event.currentTarget.select()}
                aria-label="重命名目录"
                className="h-7 min-w-0 flex-1 rounded border border-sky-400 bg-white px-1.5 text-[11.5px] focus:outline-none"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setCurrentFolder(folder.id);
                if (collapsed) setCollapsedFolders((prev) => prev.filter((id) => id !== folder.id));
              }}
              onContextMenu={(event) => openContextMenu(event, "folder", folder.id)}
              draggable
              onDragStart={(event) => beginDrag(event, "folder", folder.id)}
              onDragEnd={endDrag}
              title={folder.id + "（右键操作，可拖动到其他目录）"}
              className="flex min-w-0 flex-1 items-center py-1.5 text-left text-[11.5px] text-zinc-700"
            >
              <FolderIcon size={11} className="mr-1 shrink-0 text-zinc-400" />
              <span className="truncate">{folder.path.split("/").pop()}</span>
              <span className="ml-auto pl-1 text-[10px] text-zinc-400">{folder.docCount}</span>
            </button>
          )}
          {type ? (
            <button
              type="button"
              onClick={() => startNew(type, folder.id)}
              aria-label="在此新建文档"
              title="在此新建文档"
              className="flex h-8 w-7 items-center justify-center sm:h-6 sm:w-5 rounded text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
            >
              <FileTextIcon size={10} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setFolderForm({ parent: folder.id, name: "" })}
            aria-label="新建子目录"
            title="新建子目录"
            className="flex h-8 w-7 items-center justify-center sm:h-6 sm:w-5 rounded text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
          >
            <FolderIcon size={10} />
          </button>
          <button
            type="button"
            onClick={() => void removeFolder(folder)}
            aria-label="删除目录"
            title="删除空目录"
            className="flex h-8 w-7 items-center justify-center sm:h-6 sm:w-5 rounded text-zinc-400 hover:bg-rose-500/10 hover:text-rose-600"
          >
            <XIcon size={10} />
          </button>
        </div>
        {folderFormRow(folder.id, depth)}
        {collapsed ? null : (
          <>
            {folderDocs.map((doc) => renderDoc(doc, depth + 1))}
            {children.map((child) => renderFolder(child, depth + 1))}
          </>
        )}
      </div>
    );
  }

  const outline = useMemo(() => {
    if (!selected) return [] as Array<{ level: number; text: string }>;
    const items: Array<{ level: number; text: string }> = [];
    for (const line of selected.body.split("\n")) {
      const match = /^(#{1,3})\s+(.+)$/.exec(line.trim());
      if (match) items.push({ level: match[1]!.length, text: match[2]!.trim() });
    }
    return items;
  }, [selected]);

  const headingComponents = {
    h1: ({ children }: { children?: ReactNode }) => (
      <h1 id={headingId(nodeText(children))}>{children}</h1>
    ),
    h2: ({ children }: { children?: ReactNode }) => (
      <h2 id={headingId(nodeText(children))}>{children}</h2>
    ),
    h3: ({ children }: { children?: ReactNode }) => (
      <h3 id={headingId(nodeText(children))}>{children}</h3>
    ),
  };

  const indexText = view?.index ?? "";
  const indexLength = indexText.length;

  const menuDoc =
    contextMenu?.kind === "doc"
      ? (view?.docs.find((doc) => doc.id === contextMenu.id) ?? null)
      : null;
  const menuFolder =
    contextMenu?.kind === "folder"
      ? (folders.find((folder) => folder.id === contextMenu.id) ?? null)
      : null;
  const menuRootType =
    contextMenu?.kind === "root"
      ? TYPES.find((type) => TYPE_DIR[type] === contextMenu.id)
      : undefined;

  function downloadDoc(id: string): void {
    const link = document.createElement("a");
    link.href = api.knowledgeExportUrl(botId, { format: "md", doc: id });
    link.download = "";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white" data-testid="knowledge-page">
      <header className="shrink-0 border-b border-black/[0.06] px-3 pb-3 pt-3 sm:px-6 sm:pt-4">
        <div className="mx-auto w-full max-w-6xl 2xl:max-w-[1400px]">
          <div className="flex flex-wrap items-start gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-black/10 px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.04]"
            >
              <ChevronDownIcon size={12} className="rotate-90" />
              对话
            </button>
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-600">
              <FileTextIcon size={15} />
            </span>
            <div className="min-w-0 flex-1 basis-full sm:basis-auto">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[18px] font-semibold tracking-tight text-zinc-900">知识库</h1>
                <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] text-zinc-600">
                  {botName}
                </span>
                <div className="flex rounded-lg bg-black/[0.04] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setTab("docs")}
                    className={
                      "whitespace-nowrap rounded-md px-2 py-1 transition " +
                      (tab === "docs" ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800")
                    }
                  >
                    知识文档
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("index")}
                    className={
                      "whitespace-nowrap rounded-md px-2 py-1 transition " +
                      (tab === "index" ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800")
                    }
                  >
                    注入索引
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("maintenance")}
                    className={
                      "whitespace-nowrap rounded-md px-2 py-1 transition " +
                      (tab === "maintenance"
                        ? "bg-white text-zinc-900 shadow-sm"
                        : "text-zinc-500 hover:text-zinc-800")
                    }
                  >
                    整理建议
                  </button>
                </div>
              </div>
              <p className="mt-0.5 text-[11.5px] text-zinc-500">
                Bot 学到的经验、踩过的坑与验证过的做法 · 与长期记忆独立
              </p>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <details className="relative">
                <summary className="flex h-8 cursor-pointer list-none items-center gap-1 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]">
                  导出
                  <ChevronDownIcon size={11} />
                </summary>
                <div className="absolute right-0 top-full z-20 mt-1 w-44 overflow-hidden rounded-xl border border-black/[0.08] bg-white py-1 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.25)]">
                  <a
                    href={api.knowledgeExportUrl(botId, { format: "zip", scope: "bot" })}
                    download
                    className="block px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
                  >
                    当前 Bot · Markdown 包
                  </a>
                  <a
                    href={api.knowledgeExportUrl(botId, { format: "json", scope: "bot" })}
                    download
                    className="block px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
                  >
                    JSON + Markdown 备份
                  </a>
                  <a
                    href={api.knowledgeExportUrl(botId, { format: "zip", scope: "all" })}
                    download
                    className="block px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
                  >
                    全部 Bot 汇总
                  </a>
                </div>
              </details>
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading}
                className="h-8 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
              >
                {loading ? "刷新中" : "刷新"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab("docs");
                  startNew(newType());
                }}
                className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700"
              >
                <PlusIcon size={12} />
                新建
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilter("all")}
              className={
                "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition " +
                (filter === "all"
                  ? "border-black/15 bg-black/[0.07] font-medium text-zinc-900"
                  : "border-black/[0.07] text-zinc-600 hover:bg-black/[0.03]")
              }
            >
              全部 <span className="tabular-nums opacity-60">{summary?.total ?? 0}</span>
            </button>
            {TYPES.map((type) => (
              <button
                key={type}
                type="button"
                title={TYPE_META[type].hint}
                onClick={() => setFilter(type)}
                className={
                  "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition " +
                  (filter === type
                    ? "border-black/15 bg-black/[0.07] font-medium text-zinc-900"
                    : "border-black/[0.07] text-zinc-600 hover:bg-black/[0.03]")
                }
              >
                <span className={"h-1.5 w-1.5 rounded-full " + TYPE_META[type].dot} />
                {TYPE_META[type].label}
                <span className="tabular-nums opacity-60">{summary?.byType[type] ?? 0}</span>
              </button>
            ))}
            <span className="ml-auto text-[11px] text-zinc-500">
              生效 {summary?.active ?? 0} · 草稿 {summary?.draft ?? 0} · 归档 {summary?.archived ?? 0}
              {summary?.updatedAt ? " · 更新于 " + formatWhen(summary.updatedAt) : ""}
            </span>
          </div>
        </div>
      </header>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto lg:overflow-hidden">
        <div className="mx-auto flex h-full w-full max-w-6xl 2xl:max-w-[1400px] flex-col gap-3 px-3 py-3 sm:px-6 sm:py-4">
          {tab === "index" ? (
            <section className="min-h-0 flex-1 rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">每轮实际注入的 INDEX.md</div>
                  <div className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                    只有这份索引会进入 system 上下文（最多 {INDEX_INJECT_LIMIT} 字，超出截断）。Bot 需要细节时再调用
                    knowledge_search / knowledge_read 读取正文。
                  </div>
                </div>
                <span className="rounded-full bg-black/[0.04] px-2 py-1 font-mono text-[11px] text-zinc-600">
                  {indexLength} / {INDEX_INJECT_LIMIT} 字
                </span>
                <button
                  type="button"
                  onClick={() => void copy("index", indexText)}
                  className="h-8 rounded-lg border border-black/10 px-2.5 text-[11px] text-zinc-700 transition hover:bg-black/[0.04]"
                >
                  {copied === "index" ? "已复制" : "复制"}
                </button>
              </div>
              <div className="h-1 shrink-0 bg-black/[0.04]">
                <div
                  className="h-full bg-zinc-700"
                  style={{ width: Math.min(100, (indexLength / INDEX_INJECT_LIMIT) * 100) + "%" }}
                />
              </div>
              <pre className="thin-scroll max-h-[65dvh] min-h-[280px] overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[11.5px] leading-5 text-zinc-700">
                {indexText || "# 知识库索引\n\n（空）"}
              </pre>
            </section>
          ) : tab === "maintenance" ? (
            <section className="min-h-0 flex-1 rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">
                    整理建议 · {suggestions.length} 条
                  </div>
                  <div className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                    扫描重复主题、过短碎片和长期未更新的文档；只给出建议，合并/归档/删除都要你确认。结果缓存 6 小时，知识库写入后立即失效。
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void loadMaintenance()}
                  disabled={maintenanceLoading}
                  className="h-8 rounded-lg border border-black/10 px-2.5 text-[11px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                >
                  {maintenanceLoading ? "扫描中…" : "重新扫描"}
                </button>
              </div>
              <div className="thin-scroll max-h-[68dvh] min-h-[280px] overflow-y-auto p-3 sm:p-4">
                {suggestions.length === 0 ? (
                  <div className="rounded-xl bg-black/[0.03] px-4 py-14 text-center">
                    <p className="text-[13px] font-medium text-zinc-700">暂无整理建议</p>
                    <p className="mt-1 text-[11.5px] text-zinc-500">
                      知识库目前没有明显重复、碎片或过期内容。
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {suggestions.map((suggestion) => {
                      const meta = SUGGESTION_META[suggestion.kind];
                      return (
                        <div
                          key={suggestion.id}
                          className="rounded-xl border border-black/[0.07] bg-[#fcfcfc] p-3"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={"rounded-full px-1.5 py-px text-[10px] " + meta.chip}>
                              {meta.label}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-zinc-900">
                              {suggestion.title}
                            </span>
                            <div className="flex w-full items-center gap-1 sm:w-auto">
                              <button
                                type="button"
                                onClick={() => void applySuggestion(suggestion.id, "merge")}
                                disabled={busy}
                                className="h-7 rounded-lg bg-zinc-900 px-2 text-[10.5px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
                              >
                                合并为草稿
                              </button>
                              <button
                                type="button"
                                onClick={() => void applySuggestion(suggestion.id, "archive")}
                                disabled={busy}
                                className="h-7 rounded-lg border border-black/10 px-2 text-[10.5px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                              >
                                归档
                              </button>
                              <button
                                type="button"
                                onClick={() => void applySuggestion(suggestion.id, "delete")}
                                disabled={busy}
                                className="h-7 rounded-lg border border-black/10 px-2 text-[10.5px] text-zinc-700 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                              >
                                删除
                              </button>
                            </div>
                          </div>
                          <p className="mt-1 text-[11px] leading-5 text-zinc-500">{suggestion.reason}</p>
                          <div className="mt-2 flex flex-wrap gap-1">
                            {suggestion.docIds.map((id) => (
                              <button
                                key={id}
                                type="button"
                                onClick={() => {
                                  void selectDoc(id);
                                  setTab("docs");
                                }}
                                className="rounded-md bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 hover:bg-black/[0.08]"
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
              </div>
            </section>
          ) : (
            <>
              <section className="shrink-0 rounded-2xl border border-black/[0.06] bg-black/[0.02] px-3 py-2">
                <button
                  type="button"
                  onClick={() => setGuideOpen((open) => !open)}
                  className="flex w-full items-center gap-2 text-left"
                >
                  <SparkleIcon size={13} className="shrink-0 text-zinc-500" />
                  <span className="shrink-0 text-[12px] font-medium text-zinc-700">Bot 怎么用知识库</span>
                  <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                    先查自己的经验，没命中再去外部查找；有复用价值才写回来
                  </span>
                  <span className="shrink-0 text-[11px] text-zinc-500">{guideOpen ? "收起" : "展开"}</span>
                </button>
                {guideOpen ? (
                  <div className="mt-2 grid gap-2 border-t border-black/[0.05] pt-2 sm:grid-cols-2 xl:grid-cols-4">
                    {[
                      { n: "01", title: "踩坑与验证", body: "排障成功、发现工具限制或项目约束后，先判断是否值得沉淀。" },
                      { n: "02", title: "先检索自己的库", body: "遇到相似问题时先 knowledge_search，命中即可直接复用做法。" },
                      { n: "03", title: "没有才去外部查", body: "知识库里找不到，再用工具、文档或联网查找，不凭空猜测。" },
                      { n: "04", title: "写回经验", body: "验证过的做法写回知识库；只注入索引，正文不会全量进上下文。" },
                    ].map((step) => (
                      <div key={step.n} className="flex gap-2">
                        <span className="mt-0.5 font-mono text-[10px] text-zinc-400">{step.n}</span>
                        <div className="min-w-0">
                          <div className="text-[11.5px] font-medium text-zinc-800">{step.title}</div>
                          <div className="mt-0.5 text-[10.5px] leading-4 text-zinc-500">{step.body}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>

              <div className="grid min-h-0 flex-1 gap-2 lg:grid-cols-[250px_minmax(0,1fr)] xl:grid-cols-[250px_minmax(0,1fr)_220px]">
                {/* 文件树 */}
                <aside
                  className={
                    (mobilePane === "note" ? "hidden lg:flex" : "flex") +
                    " min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-[#fbfbfa]"
                  }
                >
                  <div className="shrink-0 border-b border-black/[0.06] px-3 py-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                        文件
                      </span>
                      <button
                        type="button"
                        onClick={() => startNew(newType())}
                        aria-label="新建文档"
                        title="新建文档"
                        className="flex h-6 w-6 items-center justify-center rounded text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
                      >
                        <PlusIcon size={12} />
                      </button>
                    </div>
                    <div className="relative mt-2">
                      <SearchIcon
                        size={12}
                        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                      />
                      <input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void search();
                          }
                        }}
                        placeholder="搜索文件…"
                        aria-label="搜索知识库"
                        className="h-7 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2 text-[11px] focus:outline-none"
                      />
                    </div>
                    {results ? (
                      <div className="mt-1 flex items-center text-[10px] text-zinc-500">
                        <span className="min-w-0 flex-1 truncate">命中 {results.length} 篇</span>
                        <button type="button" onClick={clearSearch} className="hover:text-zinc-800">
                          清除
                        </button>
                      </div>
                    ) : (
                      <label className="mt-1 flex items-center gap-1 text-[10px] text-zinc-500">
                        <input
                          type="checkbox"
                          checked={showArchived}
                          onChange={(event) => setShowArchived(event.target.checked)}
                        />
                        显示归档
                        <span className="ml-auto">{filter === "all" ? "全部类型" : TYPE_META[filter].label}</span>
                      </label>
                    )}
                  </div>

                  <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
                    {results ? (
                      <div className="space-y-0.5">
                        {results.length === 0 ? (
                          <p className="px-2 py-6 text-center text-[11px] text-zinc-500">没有匹配的知识</p>
                        ) : null}
                        {results.map((result) => (
                          <button
                            key={result.id}
                            type="button"
                            onClick={() => void selectDoc(result.id)}
                            title={result.id}
                            className={
                              "flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition " +
                              (selectedId === result.id
                                ? "bg-white shadow-sm"
                                : "hover:bg-black/[0.035]")
                            }
                          >
                            <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
                            <span className="min-w-0 flex-1 truncate text-[11.5px] text-zinc-700">
                              {result.title}
                            </span>
                            <span className="shrink-0 font-mono text-[9px] text-zinc-400">
                              {result.score.toFixed(1)}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <>
                        {TYPES.filter((type) => filter === "all" || filter === type).map((type) => {
                          const root = TYPE_DIR[type];
                          const collapsed = collapsedFolders.includes(root);
                          const rootDocs = docs.filter(
                            (doc) => doc.type === type && docFolder(doc.id) === "",
                          );
                          const rootFolders = childFolders(root);
                          return (
                            <div key={root} className="mb-1">
                              <div
                                onDragOver={(event) => {
                                  if (!canDropHere(root)) return;
                                  event.preventDefault();
                                  event.dataTransfer.dropEffect = "move";
                                  setDropFolder(root);
                                }}
                                onDragLeave={() =>
                                  setDropFolder((prev) => (prev === root ? null : prev))
                                }
                                onDrop={(event) => {
                                  event.preventDefault();
                                  void dropOn(root);
                                }}
                                className={
                                  "group flex items-center gap-0.5 rounded-lg pr-1 transition " +
                                  (dropFolder === root ? "bg-sky-500/10 ring-1 ring-sky-400/70 " : "") +
                                  "hover:bg-black/[0.035]"
                                }
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCollapsedFolders((prev) =>
                                      prev.includes(root)
                                        ? prev.filter((id) => id !== root)
                                        : [...prev, root],
                                    )
                                  }
                                  aria-label={collapsed ? "展开目录" : "收起目录"}
                                  className="flex h-8 w-6 shrink-0 items-center justify-center sm:h-6 sm:w-4 text-zinc-400"
                                >
                                  <ChevronDownIcon size={9} className={collapsed ? "-rotate-90" : ""} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setCurrentFolder(root)}
                                  onContextMenu={(event) => openContextMenu(event, "root", root)}
                                  title={root + "（右键操作）"}
                                  className="flex min-w-0 flex-1 items-center py-1.5 text-left text-[11.5px] font-medium text-zinc-700"
                                >
                                  <span className={"mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full " + TYPE_META[type].dot} />
                                  <span className="truncate">{TYPE_META[type].label}</span>
                                  <span className="ml-auto pl-1 text-[10px] text-zinc-400">
                                    {docs.filter((doc) => doc.type === type).length}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => startNew(type, root)}
                                  aria-label="在此新建文档"
                                  title="在此新建文档"
                                  className="flex h-8 w-7 items-center justify-center sm:h-6 sm:w-5 rounded text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
                                >
                                  <FileTextIcon size={10} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setFolderForm({ parent: root, name: "" })}
                                  aria-label="新建子目录"
                                  title="新建子目录"
                                  className="flex h-8 w-7 items-center justify-center sm:h-6 sm:w-5 rounded text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
                                >
                                  <FolderIcon size={10} />
                                </button>
                              </div>
                              {folderFormRow(root, 1)}
                              {collapsed ? null : (
                                <>
                                  {rootDocs.map((doc) => renderDoc(doc, 1))}
                                  {rootFolders.map((folder) => renderFolder(folder, 1))}
                                </>
                              )}
                            </div>
                          );
                        })}
                        {showArchived && filter === "all" ? (
                          <div className="mt-2 border-t border-black/[0.06] pt-2">
                            <div className="px-2 py-1 text-[10px] uppercase tracking-[0.12em] text-zinc-400">
                              归档
                            </div>
                            {docs
                              .filter((doc) => doc.status === "archived")
                              .map((doc) => renderDoc(doc, 1))}
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                  <div className="shrink-0 border-t border-black/[0.06] px-3 py-1.5 text-[10px] leading-4 text-zinc-400">
                    {displayed.length} 篇文档 · {folders.length} 个目录
                    <span className="hidden sm:block">拖动文档或目录到其他目录即可移动</span>
                  </div>
                </aside>

                {/* 笔记区 */}
                <section
                  className={
                    (mobilePane === "files" ? "hidden lg:flex" : "flex") +
                    " min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-white"
                  }
                >
                  <div className="flex h-10 shrink-0 items-stretch gap-0.5 overflow-x-auto border-b border-black/[0.06] bg-[#fafafa] px-1.5 sm:h-9">
                    <button
                      type="button"
                      onClick={() => setMobilePane("files")}
                      aria-label="返回文件列表"
                      className="flex shrink-0 items-center gap-1 px-2 text-[11px] text-zinc-500 lg:hidden"
                    >
                      <ChevronDownIcon size={12} className="rotate-90" />
                      文件
                    </button>
                    {openTabs.length === 0 ? (
                      <span className="flex items-center px-2 text-[11px] text-zinc-400">未打开文档</span>
                    ) : null}
                    {openTabs.map((id) => (
                      <div
                        key={id}
                        className={
                          "group flex max-w-[180px] items-center gap-1 rounded-t-md border-b-2 px-2 text-[11px] transition " +
                          (selectedId === id
                            ? "border-zinc-800 bg-white text-zinc-900"
                            : "border-transparent text-zinc-500 hover:bg-black/[0.03]")
                        }
                      >
                        <button
                          type="button"
                          onClick={() => void selectDoc(id)}
                          className="min-w-0 flex-1 truncate py-1.5 text-left"
                        >
                          {docTitle(id)}
                        </button>
                        <button
                          type="button"
                          onClick={() => closeTab(id)}
                          aria-label={"关闭 " + docTitle(id)}
                          className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-black/[0.06] hover:text-zinc-700"
                        >
                          <XIcon size={9} />
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-zinc-500">
                    <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
                    <span className="min-w-0 truncate">
                      {selected ? selected.id.split("/").join(" / ") : "知识库"}
                    </span>
                    {selected ? (
                      <span className="ml-auto flex shrink-0 items-center gap-0.5">
                        <button type="button" onClick={startEdit} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800">编辑</button>
                        <button type="button" onClick={() => setMoveOpen((open) => !open)} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800">移动</button>
                        <button type="button" onClick={() => void toggleLock()} disabled={busy} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40">
                          {selected.lockedByUser ? "解锁" : "锁定"}
                        </button>
                        <a
                          href={api.knowledgeExportUrl(botId, { format: "md", doc: selected.id })}
                          download
                          className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800"
                        >
                          导出
                        </a>
                        <button type="button" onClick={() => void archive()} disabled={busy} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40">
                          {selected.status === "archived" ? "恢复" : "归档"}
                        </button>
                        <button type="button" onClick={() => void hardDelete()} disabled={busy} className="rounded px-1.5 py-1 text-rose-600 hover:bg-rose-500/10 disabled:opacity-40">
                          删除
                        </button>
                      </span>
                    ) : null}
                  </div>

                  {moveOpen && selected ? (
                    <div className="shrink-0 border-b border-black/[0.06] bg-black/[0.02] px-3 py-2">
                      <div className="mb-1 text-[10px] text-zinc-500">
                        移动到目录 · 当前：{docFolder(selected.id) || "根目录"}
                      </div>
                      <div className="thin-scroll flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                        {[
                          TYPE_DIR[selected.type],
                          ...folders
                            .filter((folder) => folder.type === selected.type)
                            .map((folder) => folder.id),
                        ].map((folderId) => (
                          <button
                            key={folderId}
                            type="button"
                            onClick={() => void moveDoc(folderId)}
                            disabled={busy || folderId === selected.id.slice(0, selected.id.lastIndexOf("/"))}
                            className="rounded-md border border-black/10 bg-white px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 hover:bg-black/[0.04] disabled:opacity-40"
                          >
                            {folderId}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {mode === "new" || mode === "edit" ? (
                    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
                      <div className="mx-auto w-full max-w-[720px] space-y-4 px-5 py-6">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-medium text-zinc-900">
                            {mode === "new" ? "新建知识文档" : "编辑知识文档"}
                          </span>
                          {selected ? (
                            <code className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                              {selected.id}
                            </code>
                          ) : null}
                          <span className="ml-auto flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                setMode("read");
                                if (!selected) setSelectedId(null);
                              }}
                              className="h-7 rounded-lg px-2 text-[11px] text-zinc-500 hover:bg-black/[0.04]"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void save()}
                              disabled={busy || !dTitle.trim() || !dBody.trim()}
                              className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
                            >
                              {busy ? "保存中…" : mode === "new" ? "创建" : "保存"}
                            </button>
                          </span>
                        </div>
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          <label className="block sm:col-span-2">
                            <span className="text-[11px] text-zinc-500">标题</span>
                            <input
                              value={dTitle}
                              onChange={(event) => setDTitle(event.target.value)}
                              placeholder="一句话说清这个坑或做法"
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
                            />
                          </label>
                          <label className="block">
                            <span className="text-[11px] text-zinc-500">类型</span>
                            <select
                              value={dType}
                              onChange={(event) => setDType(event.target.value as KnowledgeType)}
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
                            >
                              {TYPES.map((type) => (
                                <option key={type} value={type}>{TYPE_META[type].label}</option>
                              ))}
                            </select>
                          </label>
                          <label className="block">
                            <span className="text-[11px] text-zinc-500">标签（逗号分隔）</span>
                            <input
                              value={dTags}
                              onChange={(event) => setDTags(event.target.value)}
                              placeholder="deepseek, sse, abort"
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
                            />
                          </label>
                          <label className="block">
                            <span className="text-[11px] text-zinc-500">状态</span>
                            <select
                              value={dStatus}
                              onChange={(event) => setDStatus(event.target.value as KnowledgeStatus)}
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
                            >
                              <option value="draft">草稿（不参与检索）</option>
                              <option value="active">生效</option>
                              {selected?.status === "archived" ? <option value="archived">归档</option> : null}
                            </select>
                          </label>
                          <label className="block">
                            <span className="text-[11px] text-zinc-500">置信度</span>
                            <select
                              value={dConfidence}
                              onChange={(event) => setDConfidence(event.target.value as KnowledgeConfidence)}
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
                            >
                              <option value="high">高 — 已反复验证</option>
                              <option value="medium">中 — 验证过一次</option>
                              <option value="low">低 — 待确认</option>
                            </select>
                          </label>
                        </div>
                        <label className="flex items-center gap-2 text-[11px] text-zinc-600">
                          <input
                            type="checkbox"
                            checked={dLocked}
                            onChange={(event) => setDLocked(event.target.checked)}
                          />
                          用户锁定：Bot 之后只读，不会覆盖正文
                        </label>
                        <div>
                          <div className="mb-1 flex items-center justify-between">
                            <span className="text-[11px] text-zinc-500">
                              Markdown 正文 · 保存到 {dFolder || TYPE_DIR[dType]}
                            </span>
                            <button
                              type="button"
                              onClick={() => setPreview((value) => !value)}
                              className="text-[11px] text-zinc-500 hover:text-zinc-800"
                            >
                              {preview ? "编辑" : "预览"}
                            </button>
                          </div>
                          {preview ? (
                            <div className="markdown markdown-note thin-scroll min-h-[320px] rounded-lg border border-black/[0.08] bg-[#fcfcfc] px-4 py-3">
                              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                                {dBody || "_空文档_"}
                              </ReactMarkdown>
                            </div>
                          ) : (
                            <textarea
                              value={dBody}
                              onChange={(event) => setDBody(event.target.value)}
                              aria-label="知识库正文"
                              placeholder={"## 结论\n\n## 做法\n\n## 验证"}
                              className="thin-scroll min-h-[320px] w-full resize-y rounded-lg border border-black/[0.08] px-3 py-2 font-mono text-[12px] leading-5 focus:outline-none"
                            />
                          )}
                        </div>
                        <p className="text-[10.5px] text-zinc-500">
                          建议保留「结论 / 做法 / 验证」三段；每次保存都会在这个知识库自己的 Git 仓库留一条提交。
                        </p>
                      </div>
                    </div>
                  ) : selected ? (
                    <div ref={detailRef} className="thin-scroll min-h-0 flex-1 overflow-y-auto">
                      <article className="mx-auto w-full max-w-[720px] px-6 py-7 sm:px-8">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <TypeChip type={selected.type} />
                          <span className={"rounded-full px-1.5 py-px text-[10px] " + STATUS_META[selected.status].chip}>
                            {STATUS_META[selected.status].label}
                          </span>
                          <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-[10px] text-zinc-600">
                            置信 {CONFIDENCE_LABEL[selected.confidence]}
                          </span>
                          {selected.lockedByUser ? (
                            <span className="flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-700">
                              <LockIcon size={9} /> 用户锁定
                            </span>
                          ) : null}
                        </div>
                        <h1 className="mt-3 text-[24px] font-semibold leading-tight tracking-tight text-zinc-900">
                          {selected.title}
                        </h1>
                        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-zinc-400">
                          <code className="font-mono">{selected.id}</code>
                          <span>·</span>
                          <span>更新于 {formatFull(selected.updatedAt)}</span>
                          <span>·</span>
                          <span>{selected.updatedBy === "bot" ? "Bot 维护" : "我维护"}</span>
                          {selected.userEdited ? <span>· 我改过</span> : null}
                        </div>
                        {selected.tags.length > 0 ? (
                          <div className="mt-3 flex flex-wrap gap-1">
                            {selected.tags.map((tag) => (
                              <span key={tag} className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-[10.5px] text-zinc-600">
                                # {tag}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <div className="markdown markdown-note mt-5 border-t border-black/[0.06] pt-5">
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            components={headingComponents}
                          >
                            {selected.body}
                          </ReactMarkdown>
                        </div>

                        {selected.sourceTurns.length > 0 || selected.sourceTools.length > 0 ? (
                          <div className="mt-8 flex flex-wrap items-center gap-1.5 border-t border-black/[0.06] pt-3 text-[10.5px] text-zinc-400">
                            <span>来源</span>
                            {selected.sourceTurns.slice(0, 4).map((turn) => (
                              <code key={turn} className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10px]">{turn.slice(0, 16)}</code>
                            ))}
                            {selected.sourceTools.slice(0, 4).map((tool) => (
                              <code key={tool} className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10px]">{tool.slice(0, 16)}</code>
                            ))}
                          </div>
                        ) : null}

                        <section className="mt-6 border-t border-black/[0.06] pt-3">
                          <button
                            type="button"
                            onClick={() => setHistoryOpen((open) => !open)}
                            className="flex w-full items-center gap-2 text-left"
                          >
                            <span className="text-[12px] font-medium text-zinc-700">变更历史</span>
                            <span className="text-[10.5px] text-zinc-400">{commits.length} 次提交</span>
                            <span className="ml-auto text-[11px] text-zinc-400">{historyOpen ? "收起" : "展开"}</span>
                          </button>
                          {historyOpen ? (
                            <div className="mt-2 space-y-1">
                              {commits.length === 0 ? (
                                <p className="text-[11px] text-zinc-500">暂无提交</p>
                              ) : null}
                              {commits.map((commit) => (
                                <div key={commit.hash}>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (diff?.hash === commit.hash) {
                                        setDiff(null);
                                        return;
                                      }
                                      void api
                                        .knowledgeDiff(botId, commit.hash)
                                        .then((next) => setDiff({ hash: next.hash, text: next.diff }))
                                        .catch(fail);
                                    }}
                                    className={
                                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] hover:bg-black/[0.035] " +
                                      (diff?.hash === commit.hash ? "bg-black/[0.04]" : "")
                                    }
                                  >
                                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">{commit.hash.slice(0, 7)}</span>
                                    <span className="min-w-0 flex-1 truncate text-zinc-700">{commit.subject}</span>
                                    <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(commit.date)}</span>
                                  </button>
                                  {diff?.hash === commit.hash ? (
                                    <div className="relative">
                                      <button
                                        type="button"
                                        onClick={() => void copy("diff", diff.text)}
                                        className="absolute right-2 top-2 rounded bg-white/80 px-1.5 py-0.5 text-[10px] text-zinc-500 hover:text-zinc-800"
                                      >
                                        {copied === "diff" ? "已复制" : "复制"}
                                      </button>
                                      <pre className="thin-scroll max-h-64 overflow-auto rounded-lg bg-black/[0.03] p-2.5 pr-14 font-mono text-[10.5px] leading-4 text-zinc-600">{diff.text}</pre>
                                    </div>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </section>
                      </article>
                    </div>
                  ) : (
                    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
                      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.04] text-zinc-400">
                        <FileTextIcon size={20} />
                      </span>
                      <p className="mt-3 text-[14px] font-medium text-zinc-700">打开一篇笔记</p>
                      <p className="mt-1 max-w-sm text-[11.5px] leading-5 text-zinc-500">
                        从左侧目录树点开文档，或在新目录里直接新建。只有索引会进上下文，正文按需检索。
                      </p>
                      {displayed.length > 0 ? (
                        <div className="mt-5 w-full max-w-md space-y-1 text-left">
                          <div className="px-2 pb-1 text-[10px] uppercase tracking-[0.12em] text-zinc-400">最近文档</div>
                          {folderDocs.slice(0, 5).map((doc) => (
                            <button
                              key={doc.id}
                              type="button"
                              onClick={() => void selectDoc(doc.id)}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-zinc-600 hover:bg-black/[0.04]"
                            >
                              <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
                              <span className="min-w-0 flex-1 truncate">{doc.title}</span>
                              <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(doc.updatedAt)}</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                          {TYPES.map((type) => (
                            <button
                              key={type}
                              type="button"
                              onClick={() => startNew(type)}
                              className="rounded-full border border-black/10 px-2.5 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.04]"
                            >
                              + {TYPE_META[type].label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* 属性与大纲 */}
                <aside className="hidden min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-white xl:flex">
                  <div className="shrink-0 border-b border-black/[0.06] px-3 py-2 text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                    属性 / 大纲
                  </div>
                  <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
                    {selected ? (
                      <>
                        <div className="space-y-2 text-[11px]">
                          {[
                            { label: "类型", value: TYPE_META[selected.type].label },
                            { label: "状态", value: STATUS_META[selected.status].label },
                            { label: "置信度", value: CONFIDENCE_LABEL[selected.confidence] },
                            { label: "创建", value: selected.createdBy === "bot" ? "Bot" : "我" },
                            { label: "更新", value: selected.updatedBy === "bot" ? "Bot" : "我" },
                            { label: "创建于", value: formatDate(selected.createdAt, true) },
                            { label: "更新于", value: formatDate(selected.updatedAt, true) },
                          ].map((item) => (
                            <div key={item.label} className="flex items-start gap-2">
                              <span className="w-12 shrink-0 text-zinc-400">{item.label}</span>
                              <span className="min-w-0 flex-1 text-zinc-700">{item.value}</span>
                            </div>
                          ))}
                        </div>
                        <div className="mt-4 border-t border-black/[0.06] pt-3">
                          <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-400">
                            大纲
                          </div>
                          {outline.length === 0 ? (
                            <p className="text-[11px] text-zinc-400">正文没有标题</p>
                          ) : (
                            <div className="space-y-0.5">
                              {outline.map((item, index) => (
                                <button
                                  key={index}
                                  type="button"
                                  onClick={() => {
                                    const id = headingId(item.text);
                                    detailRef.current
                                      ?.querySelector("#" + id)
                                      ?.scrollIntoView({ behavior: "smooth", block: "start" });
                                  }}
                                  className={
                                    "block w-full truncate rounded px-1.5 py-1 text-left text-[11px] text-zinc-600 hover:bg-black/[0.04] " +
                                    (item.level === 2 ? "pl-3" : item.level === 3 ? "pl-5" : "")
                                  }
                                >
                                  {item.text}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    ) : (
                      <p className="text-[11px] leading-5 text-zinc-400">
                        打开文档后显示属性与标题大纲。
                      </p>
                    )}
                  </div>
                </aside>
              </div>
            </>
          )}
        </div>
      </div>
      {contextMenu ? (
        <div
          className="fixed z-[60] w-52 overflow-hidden rounded-xl border border-black/[0.08] bg-white py-1 shadow-[0_18px_50px_-18px_rgba(0,0,0,0.35)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {contextMenu.kind === "doc" && menuDoc ? (
            <>
              <MenuItem label="打开" onClick={() => { setContextMenu(null); void selectDoc(menuDoc.id); }} />
              <MenuItem label="重命名" onClick={() => startRename("doc", menuDoc.id, menuDoc.title)} />
              <MenuItem label="移动到…" onClick={() => { setContextMenu(null); void selectDoc(menuDoc.id); setMoveOpen(true); setMobilePane("note"); }} />
              <div className="my-1 h-px bg-black/[0.06]" />
              <MenuItem label="复制 ID" onClick={() => { setContextMenu(null); void copy("menu", menuDoc.id); }} />
              <MenuItem label="导出 Markdown" onClick={() => { setContextMenu(null); downloadDoc(menuDoc.id); }} />
              <div className="my-1 h-px bg-black/[0.06]" />
              <MenuItem label={menuDoc.status === "archived" ? "恢复" : "归档"} onClick={() => { setContextMenu(null); void archiveDoc(menuDoc); }} />
              <MenuItem label="删除" danger onClick={() => { setContextMenu(null); void deleteDoc(menuDoc); }} />
            </>
          ) : contextMenu.kind === "folder" && menuFolder ? (
            <>
              {menuFolder.type !== "_archive" ? (
                <MenuItem label="新建文档" onClick={() => { setContextMenu(null); startNew(menuFolder.type as KnowledgeType, menuFolder.id); }} />
              ) : null}
              <MenuItem label="新建子目录" onClick={() => { setContextMenu(null); setCollapsedFolders((prev) => prev.filter((id) => id !== menuFolder.id)); setFolderForm({ parent: menuFolder.id, name: "" }); }} />
              <MenuItem label="重命名" onClick={() => startRename("folder", menuFolder.id, menuFolder.path.split("/").pop() ?? "")} />
              <MenuItem label="复制路径" onClick={() => { setContextMenu(null); void copy("menu", menuFolder.id); }} />
              <div className="my-1 h-px bg-black/[0.06]" />
              <MenuItem label="删除空目录" danger onClick={() => { setContextMenu(null); void removeFolder(menuFolder); }} />
            </>
          ) : contextMenu.kind === "root" ? (
            <>
              <MenuItem label="新建文档" onClick={() => { setContextMenu(null); startNew(menuRootType ?? "pitfall", contextMenu.id); }} />
              <MenuItem label="新建子目录" onClick={() => { setContextMenu(null); setCollapsedFolders((prev) => prev.filter((id) => id !== contextMenu.id)); setFolderForm({ parent: contextMenu.id, name: "" }); }} />
              <MenuItem label="复制路径" onClick={() => { setContextMenu(null); void copy("menu", contextMenu.id); }} />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
