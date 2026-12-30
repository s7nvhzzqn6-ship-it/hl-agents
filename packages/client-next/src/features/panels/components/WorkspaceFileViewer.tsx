import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, FileText, RotateCcw, Save, Search, WrapText } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Badge, Button, ErrorState, IconButton, LoadingState } from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { MarkdownBody } from "../../../ui/patterns/index.ts";
import { baseName, errorMessage, formatBytes, safeResourceUrl } from "../types.ts";
import {
  previewKindOf,
  useWorkspaceText,
  type PreviewKind,
} from "../hooks/use-artifact-preview.ts";
import { useUnsavedWarning } from "../hooks/use-unsaved-warning.ts";
import type { WorkspaceCodeEditorHandle } from "./WorkspaceCodeEditor.tsx";

const WorkspaceCodeEditor = lazy(() =>
  import("./WorkspaceCodeEditor.tsx").then((module) => ({ default: module.WorkspaceCodeEditor })),
);

const MAX_EDITABLE_BYTES = 1024 * 1024;
const utf8Encoder = new TextEncoder();

export interface ViewerFile {
  path: string;
  name?: string;
  size?: number;
  url?: string;
  kindHint?: string;
}

function PreviewFrame({
  botId,
  path,
  kind,
  url,
}: {
  botId: string;
  path: string;
  kind: PreviewKind;
  url: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [path]);
  if (failed) {
    return (
      <ErrorState
        title="无法预览该文件"
        message="浏览器未能加载此内容，请尝试下载后查看。"
        className="my-auto"
      />
    );
  }
  if (kind === "image") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        <img
          src={url}
          alt={baseName(path)}
          onError={() => setFailed(true)}
          className="max-h-full max-w-full rounded-lg border border-[var(--hairline)] object-contain"
        />
      </div>
    );
  }
  if (kind === "video") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[var(--surface-2)] p-4">
        <video src={url} controls onError={() => setFailed(true)} className="max-h-full max-w-full rounded-lg" />
      </div>
    );
  }
  if (kind === "audio") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <audio src={url} controls onError={() => setFailed(true)} className="w-full max-w-md" />
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 bg-[var(--surface-2)]">
      <iframe
        title={baseName(path)}
        src={url}
        sandbox={kind === "html" ? "allow-scripts allow-forms allow-popups" : undefined}
        className="h-full w-full border-0 bg-[var(--surface-1)]"
      />
    </div>
  );
}

function TextPreview({ text, markdown }: { text: string; markdown: boolean }) {
  if (markdown) {
    return (
      <div className="thin-scroll min-h-0 flex-1 overflow-auto px-4 py-4">
        <MarkdownBody text={text} />
      </div>
    );
  }
  return (
    <pre className="thin-scroll min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-[var(--surface-1)] px-4 py-3 font-mono text-[12px] leading-5 text-[var(--text-1)]">
      {text}
    </pre>
  );
}

/** 工作区 / 产物文件查看器：按扩展名选择预览、文本直接编辑保存与下载。 */
export function WorkspaceFileViewer({
  botId,
  file,
  onSaved,
  onDirtyChange,
  emptyText = "选择左侧文件查看或编辑",
}: {
  botId: string;
  file: ViewerFile | null;
  onSaved?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  emptyText?: string;
}) {
  const kind = file ? previewKindOf(file.path, file.kindHint) : "text";
  const needsText = kind === "text" || kind === "markdown";
  const isMarkdown = kind === "markdown";
  const textState = useWorkspaceText(botId, file && needsText ? file.path : null);
  const fileKey = file ? `${botId}\0${file.path}` : "";
  const fileKeyRef = useRef(fileKey);
  fileKeyRef.current = fileKey;

  const [baseline, setBaseline] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"source" | "preview">("source");
  const [previewText, setPreviewText] = useState("");
  const [lineWrapping, setLineWrapping] = useState(false);
  const [editorVersion, setEditorVersion] = useState(0);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);

  const editorRef = useRef<WorkspaceCodeEditorHandle | null>(null);
  const baselineRef = useRef<string | null>(null);
  const draftRef = useRef("");
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveRef = useRef<() => void>(() => {});

  const setDirtyFlag = useCallback((next: boolean) => {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  useUnsavedWarning(dirty, onDirtyChange);

  // 切换文件或 Bot 时彻底重置编辑状态。
  useEffect(() => {
    baselineRef.current = null;
    draftRef.current = "";
    savingRef.current = false;
    setBaseline(null);
    setPreviewText("");
    setDirtyFlag(false);
    setSaving(false);
    setSaveError(null);
    setViewMode("source");
    setLineWrapping(false);
    setEditorVersion((value) => value + 1);
    setReloadConfirmOpen(false);
  }, [botId, file?.path, setDirtyFlag]);

  const applyText = useCallback(
    (text: string) => {
      baselineRef.current = text;
      draftRef.current = text;
      setBaseline(text);
      setPreviewText(text);
      setSaveError(null);
      setDirtyFlag(false);
    },
    [setDirtyFlag],
  );

  // 仅在加载完成且没有未保存编辑时应用服务端文本；用户主动重载前已清除脏标记。
  useEffect(() => {
    if (textState.loading || textState.text === null) return;
    if (dirtyRef.current) return;
    applyText(textState.text);
  }, [applyText, textState.loading, textState.text]);

  const byteSize = useMemo(
    () => (baseline === null ? 0 : utf8Encoder.encode(baseline).length),
    [baseline],
  );
  const tooLarge = baseline !== null && byteSize > MAX_EDITABLE_BYTES;
  const editable = needsText && baseline !== null && !tooLarge;

  useEffect(() => {
    if (!editable) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      saveRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editable]);

  if (!file) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <FileText size={26} className="text-[var(--text-3)]" />
        <p className="text-[13px] font-medium text-[var(--text-1)]">{emptyText}</p>
        <p className="text-[11.5px] text-[var(--text-3)]">点击文件夹展开，点击文件打开</p>
      </div>
    );
  }

  const contentUrl = safeResourceUrl(api.workspaceContentUrl(botId, file.path));
  const downloadUrl = api.workspaceDownloadUrl(botId, file.path);
  const name = file.name ?? baseName(file.path);

  function handleChange(value: string): void {
    draftRef.current = value;
    setDirtyFlag(value !== (baselineRef.current ?? ""));
  }

  async function save(): Promise<void> {
    if (!file || !editable || savingRef.current) return;
    const value = editorRef.current?.getValue() ?? draftRef.current;
    if (value === baselineRef.current) {
      setDirtyFlag(false);
      return;
    }
    const key = fileKey;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await api.saveWorkspaceText(botId, file.path, value);
      if (fileKeyRef.current !== key) return;
      baselineRef.current = value;
      draftRef.current = value;
      setBaseline(value);
      setPreviewText(value);
      setDirtyFlag(false);
      onSaved?.();
      textState.reload();
    } catch (caught) {
      if (fileKeyRef.current === key) setSaveError(errorMessage(caught));
    } finally {
      if (fileKeyRef.current === key) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  }

  saveRef.current = () => {
    void save();
  };

  function performReload(): void {
    setReloadConfirmOpen(false);
    setSaveError(null);
    if (dirtyRef.current) {
      draftRef.current = baselineRef.current ?? "";
      setPreviewText(baselineRef.current ?? "");
      setDirtyFlag(false);
      setEditorVersion((value) => value + 1);
    }
    textState.reload();
  }

  function requestReload(): void {
    if (dirtyRef.current) {
      setReloadConfirmOpen(true);
      return;
    }
    performReload();
  }

  function switchMarkdownView(next: "source" | "preview"): void {
    if (!isMarkdown || next === viewMode) return;
    if (next === "preview") {
      setPreviewText(editorRef.current?.getValue() ?? draftRef.current);
      setViewMode("preview");
      return;
    }
    setViewMode("source");
    window.setTimeout(() => {
      window.dispatchEvent(new Event("resize"));
      editorRef.current?.focus();
    }, 0);
  }

  function openSearch(): void {
    if (isMarkdown && viewMode === "preview") {
      setViewMode("source");
      window.setTimeout(() => {
        window.dispatchEvent(new Event("resize"));
        editorRef.current?.openSearch();
      }, 0);
      return;
    }
    editorRef.current?.openSearch();
  }

  let body: ReactNode;
  if (kind === "binary") {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <FileText size={26} className="text-[var(--text-3)]" />
        <p className="text-[13px] font-medium text-[var(--text-1)]">此文件类型不支持预览</p>
        <p className="text-[11.5px] text-[var(--text-3)]">可以下载到本地后使用对应应用打开。</p>
      </div>
    );
  } else if (!needsText) {
    body = contentUrl ? (
      <PreviewFrame botId={botId} path={file.path} kind={kind} url={contentUrl} />
    ) : (
      <ErrorState title="预览地址不可用" message={file.path} className="my-auto" />
    );
  } else if (textState.error && textState.text === null) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4">
        <ErrorState
          title="读取文件失败"
          message={textState.error}
          onRetry={textState.reload}
        />
        <a href={downloadUrl} download={name} className="text-[11.5px] text-[var(--link)] hover:underline">
          下载文件
        </a>
      </div>
    );
  } else if (textState.text === null || baseline === null) {
    body = <LoadingState label="正在读取文件…" className="h-full" />;
  } else if (tooLarge) {
    body = (
      <>
        <div
          role="note"
          className="flex shrink-0 items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300"
        >
          <FileText size={12} className="shrink-0" />
          文件超过 1 MB，仅支持预览和下载
        </div>
        <TextPreview text={baseline} markdown={isMarkdown} />
      </>
    );
  } else {
    const editorHidden = isMarkdown && viewMode === "preview";
    body = (
      <>
        <div
          className={
            editorHidden
              ? "hidden"
              : "flex min-h-0 flex-1 flex-col overflow-hidden"
          }
        >
          <Suspense fallback={<LoadingState label="正在加载编辑器…" className="h-full" />}>
            <WorkspaceCodeEditor
              key={editorVersion}
              ref={editorRef}
              value={baseline}
              onChange={handleChange}
              onSave={() => void save()}
              path={file.path}
              lineWrapping={lineWrapping}
              ariaLabel={`编辑 ${name}`}
            />
          </Suspense>
        </div>
        {editorHidden ? (
          <div className="thin-scroll min-h-0 flex-1 overflow-auto px-4 py-4">
            <MarkdownBody text={previewText} />
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface-1)]">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--hairline)] px-3 py-2">
        <FileText size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-1)]" title={file.path}>
          {name}
        </span>
        {file.size !== undefined ? (
          <span className="shrink-0 text-[11px] text-[var(--text-3)]">{formatBytes(file.size)}</span>
        ) : null}
        {editable ? (
          <>
            <Badge tone={dirty ? "warning" : "neutral"} role="status" aria-live="polite">
              {dirty ? "● 未保存" : "已保存"}
            </Badge>
            <Button
              size="xs"
              variant="primary"
              icon={<Save size={12} />}
              loading={saving}
              disabled={!dirty}
              onClick={() => void save()}
              aria-label="保存"
              title="保存 (Ctrl/Cmd+S)"
            >
              保存
            </Button>
            <IconButton
              label="搜索"
              tooltip="在文件中搜索"
              size="sm"
              onClick={openSearch}
            >
              <Search size={13} />
            </IconButton>
            <IconButton
              label={lineWrapping ? "关闭自动换行" : "开启自动换行"}
              tooltip="切换自动换行"
              size="sm"
              variant={lineWrapping ? "secondary" : "ghost"}
              aria-pressed={lineWrapping}
              onClick={() => setLineWrapping((value) => !value)}
            >
              <WrapText size={13} />
            </IconButton>
            {isMarkdown ? (
              <div
                role="group"
                aria-label="Markdown 视图"
                className="flex shrink-0 items-center rounded-lg border border-[var(--hairline)] p-0.5"
              >
                <Button
                  size="xs"
                  variant={viewMode === "source" ? "secondary" : "ghost"}
                  className="h-6"
                  aria-pressed={viewMode === "source"}
                  onClick={() => switchMarkdownView("source")}
                >
                  源码
                </Button>
                <Button
                  size="xs"
                  variant={viewMode === "preview" ? "secondary" : "ghost"}
                  className="h-6"
                  aria-pressed={viewMode === "preview"}
                  onClick={() => switchMarkdownView("preview")}
                >
                  预览
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
        {needsText && baseline !== null ? (
          <IconButton
            label="重新加载文件"
            tooltip="重新加载文件"
            size="sm"
            onClick={requestReload}
            disabled={textState.loading}
          >
            <RotateCcw size={13} />
          </IconButton>
        ) : null}
        {contentUrl && kind !== "binary" ? (
          <a
            href={contentUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在新窗口打开"
            aria-label="在新窗口打开"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            ↗
          </a>
        ) : null}
        <a
          href={downloadUrl}
          download={name}
          title="下载文件"
          aria-label={`下载${name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
        >
          <Download size={14} />
        </a>
      </div>

      {saveError ? (
        <div role="alert" className="shrink-0 border-b border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--danger)]">
          保存失败：{saveError}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{body}</div>

      <ConfirmDialog
        open={reloadConfirmOpen}
        onOpenChange={setReloadConfirmOpen}
        title="放弃未保存的修改？"
        description="重新加载文件将丢弃当前尚未保存的修改。"
        confirmLabel="放弃修改"
        destructive
        onConfirm={performReload}
      />
    </div>
  );
}
