import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon, DownloadIcon, FileTextIcon, FolderIcon, PencilIcon, PlusIcon, TrashIcon, XIcon } from "./icons.tsx";
import { artifactKind, artifactKindLabel } from "./app/artifact-kinds.ts";
import { artifactRenderers } from "./app/artifact-renderers.tsx";
import { artifactKey, type ArtifactRef } from "./app/artifacts.ts";
import { formatBytes } from "./app/helpers.ts";

const WIDTH_KEY = "hl.artifact.panel.width";
const ZOOM_KEY = "hl.artifact.panel.zoom";
const MIN_WIDTH = 360;
const MIN_CHAT_WIDTH = 380;
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.5;

function maxPanelWidth(reserved: number): number {
  return Math.max(MIN_WIDTH, window.innerWidth - reserved - MIN_CHAT_WIDTH);
}

function clampWidth(value: number, reserved: number): number {
  return Math.max(MIN_WIDTH, Math.min(value, maxPanelWidth(reserved)));
}

function defaultWidth(reserved: number): number {
  return clampWidth(Math.round((window.innerWidth - reserved) * 0.5), reserved);
}

function readWidth(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (!raw) return defaultWidth(reserved);
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampWidth(parsed, reserved) : defaultWidth(reserved);
  } catch {
    return defaultWidth(reserved);
  }
}

function persistWidth(value: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(value.toFixed(2))));
}

function readZoom(): number {
  try {
    const raw = localStorage.getItem(ZOOM_KEY);
    if (!raw) return 1;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampZoom(parsed) : 1;
  } catch {
    return 1;
  }
}

function persistZoom(value: number): void {
  try {
    localStorage.setItem(ZOOM_KEY, String(value));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

/** 面板统一读取正文，渲染器保持无状态；seq 递增可强制重新读取（保存后刷新） */
function useRendererText(
  file: ArtifactRef | null,
  load: ((file: ArtifactRef) => Promise<string>) | undefined,
  seq: number,
  fileKey: string,
): { text: string | null; error: string | null } {
  const [state, setState] = useState<{ text: string | null; error: string | null }>({ text: null, error: null });
  useEffect(() => {
    if (!file || !load) {
      setState({ text: null, error: null });
      return;
    }
    let alive = true;
    setState({ text: null, error: null });
    void load(file)
      .then((value) => {
        if (alive) setState({ text: value, error: null });
      })
      .catch((caught: unknown) => {
        if (alive) setState({ text: null, error: caught instanceof Error ? caught.message : String(caught) });
      });
    return () => {
      alive = false;
    };
  }, [fileKey, load, seq]);
  return state;
}

/** 与聊天区分栏的产物预览面板：可拖拽分隔条、多 Tab、按类型展示、统一缩放 */
export function ArtifactPanel({
  files,
  allFiles,
  activeKey,
  listView,
  onShowList,
  onOpenFile,
  onDelete,
  onSelect,
  onCloseTab,
  onAdd,
  onClose,
  onSaved,
  onAgentEdit,
  reservedWidth = 0,
}: {
  files: ArtifactRef[];
  allFiles: ArtifactRef[];
  activeKey: string | null;
  /** true 时先展示全部产物清单，点具体文件才打开预览 */
  listView: boolean;
  onShowList: () => void;
  onOpenFile: (file: ArtifactRef) => void;
  /** 从会话记录中移除产物引用，磁盘文件保留 */
  onDelete: (file: ArtifactRef) => void | Promise<void>;
  onSelect: (key: string) => void;
  onCloseTab: (key: string) => void;
  onAdd: (file: ArtifactRef) => void;
  onClose: () => void;
  /** 保存成功后通知外层刷新会话快照 */
  onSaved?: () => void;
  /** 请求 Agent 修改当前文件（二进制格式用） */
  onAgentEdit?: (file: ArtifactRef) => void;
  /** 左侧导航占用的宽度，用于保证聊天区始终可用 */
  reservedWidth?: number;
}) {
  const [width, setWidth] = useState<number>(() => readWidth(reservedWidth));
  const [zoom, setZoom] = useState<number>(readZoom);
  const [wrap, setWrap] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 768);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [original, setOriginal] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const reservedRef = useRef(reservedWidth);
  reservedRef.current = reservedWidth;
  const pickerRef = useRef(pickerOpen);
  pickerRef.current = pickerOpen;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onResize = (): void => {
      setNarrow(window.innerWidth < 768);
      setWidth((current) => clampWidth(current, reservedRef.current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setWidth((current) => clampWidth(current, reservedWidth));
  }, [reservedWidth]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && editingRef.current) {
        event.stopPropagation();
        setEditing(false);
        setDraft(original);
        return;
      }
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (pickerRef.current) setPickerOpen(false);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, original]);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom((current) => clampZoom(current + (event.deltaY < 0 ? 0.08 : -0.08)));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    persistZoom(zoom);
  }, [zoom]);

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = widthRef.current;
    let next = startWidth;
    setResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampWidth(startWidth - (moveEvent.clientX - startX), reservedRef.current);
      setWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      setResizing(false);
      persistWidth(next);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function nudgeWidth(delta: number): void {
    const next = clampWidth(widthRef.current + delta, reservedRef.current);
    widthRef.current = next;
    setWidth(next);
    persistWidth(next);
  }

  function changeZoom(value: number): void {
    setZoom(clampZoom(value));
  }

  const activeFile = listView ? null : files.find((file) => artifactKey(file) === activeKey) ?? files[0] ?? null;
  const activeKind = activeFile ? artifactKind(activeFile) : null;
  const renderer = activeKind ? artifactRenderers[activeKind] : null;
  const showZoom = renderer?.zoomable ?? false;
  const showWrap = renderer?.wrap ?? false;
  const activeFileKey = activeFile ? artifactKey(activeFile) : "";
  const { text, error: textError } = useRendererText(activeFile, renderer?.loadText, reloadSeq, activeFileKey);
  const dirty = editing && draft !== original;

  function confirmLeave(): boolean {
    if (!dirty) return true;
    return window.confirm("当前文件有未保存的修改，确定离开吗？");
  }

  function handleCloseTab(key: string): void {
    if (!confirmLeave()) return;
    setEditing(false);
    setSaveError(null);
    onCloseTab(key);
  }

  function handleShowList(): void {
    if (!confirmLeave()) return;
    setEditing(false);
    setSaveError(null);
    onShowList();
  }

  function handleOpenFile(file: ArtifactRef): void {
    if (!confirmLeave()) return;
    setEditing(false);
    setSaveError(null);
    onOpenFile(file);
  }

  async function handleDelete(file: ArtifactRef): Promise<void> {
    if (deletingKey) return;
    if (!window.confirm(`从界面移除产物「${file.name}」？工作区里的文件本身不会删除。`)) return;
    setDeletingKey(artifactKey(file));
    try {
      await onDelete(file);
    } finally {
      setDeletingKey(null);
    }
  }

  function handleSelect(key: string): void {
    // 清单视图下点当前 Tab 也要退回预览，不能被早退拦住
    if (key === activeKey && !listView) return;
    if (!confirmLeave()) return;
    setEditing(false);
    setSaveError(null);
    onSelect(key);
  }

  function handleClose(): void {
    if (!confirmLeave()) return;
    setEditing(false);
    onClose();
  }

  function startEdit(): void {
    if (!renderer?.editable || text === null || text === undefined) return;
    setOriginal(text);
    setDraft(text);
    setSaveError(null);
    setEditing(true);
  }

  function cancelEdit(): void {
    setEditing(false);
    setDraft(original);
    setSaveError(null);
  }

  async function saveEdit(): Promise<void> {
    if (!activeFile || !renderer?.saveText || !dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await renderer.saveText(activeFile, draft);
      setOriginal(draft);
      setEditing(false);
      setReloadSeq((current) => current + 1);
      onSaved?.();
    } catch (caught: unknown) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "s" || !(event.ctrlKey || event.metaKey) || !editing) return;
      event.preventDefault();
      void saveEdit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function copyText(): Promise<void> {
    if (!activeFile || !renderer?.copy) return;
    try {
      const value = await renderer.copy(activeFile);
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  const iconButton =
    "flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900";

  return (
    <section
      data-testid="artifact-window"
      aria-label="产物预览"
      className="mobile-fullscreen relative flex h-full shrink-0 flex-col border-l border-black/[0.08] bg-white"
      style={{ width: narrow ? "100%" : width }}
    >
      {!narrow ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整产物预览宽度"
          aria-valuenow={width}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxPanelWidth(reservedWidth)}
          tabIndex={0}
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={startResize}
          onDoubleClick={() => nudgeWidth(defaultWidth(reservedWidth) - widthRef.current)}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              nudgeWidth(16);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              nudgeWidth(-16);
            }
          }}
          className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none focus:outline-none"
        >
          <span
            className={
              "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors " +
              (resizing ? "bg-black/30" : "bg-transparent group-hover:bg-black/20 group-focus-visible:bg-black/20")
            }
          />
        </div>
      ) : null}

      <header className="shrink-0 border-b border-black/[0.06] bg-[#fbfbfa]">
        <div className="flex h-[52px] items-center justify-between gap-2 px-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderIcon size={14} className="shrink-0 text-zinc-500" />
            <span className="truncate text-[13px] font-semibold text-zinc-900">产物</span>
            <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 text-[11px] leading-5 tabular-nums text-zinc-500">
              {allFiles.length}
            </span>
          </div>
          <button
            type="button"
            className={iconButton + " shrink-0"}
            title="关闭产物预览"
            aria-label="关闭产物预览"
            onClick={handleClose}
          >
            <XIcon size={14} />
          </button>
        </div>
        <div className="flex items-center gap-1 px-2 pt-1.5">
          <button
            type="button"
            onClick={handleShowList}
            title="查看全部产物清单"
            className={
              "flex h-7 shrink-0 items-center gap-1 rounded-t-lg border-b-2 px-2 text-[12px] " +
              (listView
                ? "border-zinc-800 bg-white font-medium text-zinc-900"
                : "border-transparent text-zinc-500 hover:bg-black/[0.04]")
            }
          >
            <FolderIcon size={13} />
            全部产物
          </button>
          <div className="thin-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {files.map((file) => {
              const key = artifactKey(file);
              const active = key === (activeFile ? artifactKey(activeFile) : null);
              return (
                <div
                  key={key}
                  className={
                    "group flex h-7 shrink-0 items-center gap-1 rounded-t-lg border-b-2 px-2 text-[12px] " +
                    (active
                      ? "border-zinc-800 bg-white font-medium text-zinc-900"
                      : "border-transparent text-zinc-500 hover:bg-black/[0.04]")
                  }
                >
                  <button type="button" onClick={() => handleSelect(key)} className="flex min-w-0 items-center gap-1.5">
                    <FileTextIcon size={12} />
                    <span className="max-w-[150px] truncate">{file.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={"关闭 " + file.name}
                    onClick={() => handleCloseTab(key)}
                    className="rounded p-0.5 text-zinc-400 hover:bg-black/[0.06] hover:text-zinc-800"
                  >
                    <XIcon size={10} />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="relative shrink-0">
            <button
              type="button"
              className={iconButton + " shrink-0"}
              title="添加产物"
              aria-label="添加产物"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((value) => !value)}
            >
              <PlusIcon size={13} />
            </button>
            {pickerOpen ? (
              <div className="thin-scroll absolute right-0 top-full z-10 mt-1 max-h-64 w-72 overflow-auto rounded-xl border border-black/[0.08] bg-white p-1.5 shadow-xl">
                {allFiles.length === 0 ? (
                  <p className="px-2 py-3 text-center text-[12px] text-zinc-400">当前会话还没有产物</p>
                ) : (
                  allFiles.map((file) => {
                    const key = artifactKey(file);
                    return (
                      <button
                        type="button"
                        key={key}
                        onClick={() => {
                          onAdd(file);
                          setPickerOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-black/[0.04]"
                      >
                        <FileTextIcon size={13} />
                        <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-700">{file.path}</span>
                        <span className="shrink-0 text-[11.5px] text-zinc-400">
                          {artifactKindLabel[artifactKind(file)]}
                          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-2 px-4 py-2 text-[12px] text-zinc-600">
          <span className="min-w-0 flex-1 truncate" title={activeFile?.path}>
            {listView
              ? `共 ${allFiles.length} 个产物 · 点击文件打开预览`
              : activeFile
                ? activeFile.name
                : "未选择产物"}
          </span>
          {activeFile && renderer?.editable && !editing ? (
            <button
              type="button"
              onClick={startEdit}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              title="编辑文件正文"
            >
              <PencilIcon size={12} />
              编辑
            </button>
          ) : null}
          {activeFile && editing ? (
            <>
              <button
                type="button"
                onClick={() => void saveEdit()}
                disabled={!dirty || saving}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2 py-1 text-[12px] text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                title="保存（Ctrl+S）"
              >
                {saving ? "保存中…" : dirty ? "保存*" : "已保存"}
              </button>
              <button
                type="button"
                onClick={cancelEdit}
                className="rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              >
                取消
              </button>
            </>
          ) : null}
          {activeFile && !renderer?.editable && onAgentEdit && activeKind !== "other" ? (
            <button
              type="button"
              onClick={() => onAgentEdit(activeFile)}
              className="rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              title="在对话中让 Agent 修改这个文件"
            >
              让 Agent 修改
            </button>
          ) : null}
          {activeFile && renderer?.copy && !editing ? (
            <button
              type="button"
              onClick={() => void copyText()}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              title="复制文件正文"
            >
              {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              {copied ? "已复制" : "复制"}
            </button>
          ) : null}
          {activeFile && showWrap ? (
            <button
              type="button"
              onClick={() => setWrap((value) => !value)}
              className={
                "rounded-lg px-2 py-1 text-[12px] hover:bg-black/[0.05] " +
                (wrap ? "bg-black/[0.06] text-zinc-900" : "text-zinc-600")
              }
              title="切换自动换行"
            >
              自动换行
            </button>
          ) : null}
          {activeFile ? (
            <a
              href={activeFile.url}
              download={activeFile.name}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              title="下载当前文件"
            >
              <DownloadIcon size={12} />
              下载
            </a>
          ) : null}
          {activeFile && !editing ? (
            <button
              type="button"
              onClick={() => void handleDelete(activeFile)}
              disabled={deletingKey === artifactKey(activeFile)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-zinc-600 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40"
              title="从界面移除此产物（不删除磁盘文件）"
            >
              <TrashIcon size={12} />
              {deletingKey === artifactKey(activeFile) ? "移除中" : "移除"}
            </button>
          ) : null}
          <span className="shrink-0 text-[11.5px] text-zinc-400">
            {activeFile && activeFile.size !== undefined ? formatBytes(activeFile.size) : ""}
          </span>
        </div>
        {saveError ? (
          <p className="border-t border-rose-100 bg-rose-50 px-4 py-1.5 text-[11.5px] text-rose-700">
            保存失败：{saveError}
          </p>
        ) : null}
      </header>

      <div ref={contentRef} className="min-h-0 flex-1 overflow-hidden">
        {listView ? (
          <div className="thin-scroll h-full overflow-auto px-3 py-3">
            {allFiles.length === 0 ? (
              <div className="flex h-full items-center justify-center text-center text-[12px] text-zinc-400">
                当前会话还没有产物
              </div>
            ) : (
              <div className="space-y-1.5">
                {allFiles.map((file) => {
                  const key = artifactKey(file);
                  const opened = files.some((entry) => artifactKey(entry) === key);
                  return (
                    <div
                      key={key}
                      className="flex items-center gap-1 rounded-xl border border-black/[0.06] px-3 py-2 hover:border-black/15 hover:bg-black/[0.03]"
                    >
                      <button
                        type="button"
                        onClick={() => handleOpenFile(file)}
                        title={`打开 ${file.path}`}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <FileTextIcon size={15} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12px] text-zinc-800">{file.name}</span>
                          <span className="block truncate text-[11.5px] text-zinc-400" title={file.path}>
                            {file.path}
                          </span>
                        </span>
                        <span className="shrink-0 text-right text-[11.5px] text-zinc-400">
                          {artifactKindLabel[artifactKind(file)]}
                          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
                        </span>
                      </button>
                      {opened ? (
                        <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                          已打开
                        </span>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`移除 ${file.name}`}
                        title="从界面移除此产物（不删除磁盘文件）"
                        disabled={deletingKey === key}
                        onClick={() => void handleDelete(file)}
                        className="shrink-0 rounded-lg p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40"
                      >
                        <TrashIcon size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeFile && renderer ? (
          <renderer.Component
            file={activeFile}
            zoom={zoom}
            wrap={wrap}
            text={text}
            error={textError}
            editing={editing}
            draft={draft}
            onDraftChange={(value) => {
              setDraft(value);
              setSaveError(null);
            }}
          />
        ) : (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px] text-zinc-400">
            点击消息中的产物卡片，或点 “全部产物” 选择文件
          </div>
        )}
      </div>

      {showZoom ? (
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-black/[0.06] bg-[#fbfbfa] px-4 py-1.5 text-[11.5px] text-zinc-500">
          <button
            type="button"
            onClick={() => changeZoom(zoom - 0.1)}
            className="h-6 w-6 rounded-md text-[14px] hover:bg-black/[0.05]"
            aria-label="缩小"
            title="缩小（Ctrl+滚轮）"
          >
            −
          </button>
          <input
            type="range"
            min={ZOOM_MIN * 100}
            max={ZOOM_MAX * 100}
            step={5}
            value={Math.round(zoom * 100)}
            onChange={(event) => changeZoom(Number(event.target.value) / 100)}
            aria-label="拖动调整显示比例"
            className="h-1 w-28 cursor-pointer accent-zinc-800"
          />
          <button
            type="button"
            onClick={() => changeZoom(zoom + 0.1)}
            className="h-6 w-6 rounded-md text-[14px] hover:bg-black/[0.05]"
            aria-label="放大"
            title="放大（Ctrl+滚轮）"
          >
            +
          </button>
          <span className="w-10 text-right tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => changeZoom(1)}
            className="rounded-md px-2 py-1 hover:bg-black/[0.05]"
            title="恢复 100%"
          >
            适应
          </button>
        </footer>
      ) : null}
    </section>
  );
}
