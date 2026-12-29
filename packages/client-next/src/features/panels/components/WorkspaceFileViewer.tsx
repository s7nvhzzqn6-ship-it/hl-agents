import { useEffect, useRef, useState } from "react";
import { Download, FileText, Pencil, RotateCcw, Save, X } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Button, ErrorState, IconButton, LoadingState } from "../../../ui/kit/index.ts";
import { MarkdownBody } from "../../../ui/patterns/index.ts";
import { baseName, errorMessage, formatBytes, safeResourceUrl } from "../types.ts";
import {
  previewKindOf,
  useWorkspaceText,
  type PreviewKind,
} from "../hooks/use-artifact-preview.ts";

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

/** 工作区 / 产物文件查看器：按扩展名选择预览、文本编辑保存与下载。 */
export function WorkspaceFileViewer({
  botId,
  file,
  onSaved,
  emptyText = "选择左侧文件查看或编辑",
}: {
  botId: string;
  file: ViewerFile | null;
  onSaved?: () => void;
  emptyText?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveRef = useRef<() => void>(() => {});

  const kind = file ? previewKindOf(file.path, file.kindHint) : "text";
  const needsText = kind === "text" || kind === "markdown";
  const textState = useWorkspaceText(botId, file && needsText ? file.path : null);

  useEffect(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [file?.path]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      if (!editing) return;
      event.preventDefault();
      saveRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing]);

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
  const dirty = editing && textState.text !== null && draft !== textState.text;

  async function save(): Promise<void> {
    if (!file || !dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.saveWorkspaceText(botId, file.path, draft);
      setEditing(false);
      textState.reload();
      onSaved?.();
    } catch (caught) {
      setSaveError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }
  saveRef.current = () => {
    void save();
  };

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
        {needsText ? (
          editing ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                icon={<X size={12} />}
                onClick={() => {
                  setEditing(false);
                  setDraft(textState.text ?? "");
                  setSaveError(null);
                }}
                disabled={saving}
              >
                取消
              </Button>
              <Button
                size="xs"
                variant="primary"
                icon={<Save size={12} />}
                loading={saving}
                disabled={!dirty}
                onClick={() => void save()}
              >
                保存
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="secondary"
              icon={<Pencil size={12} />}
              disabled={textState.text === null || textState.loading}
              onClick={() => {
                setDraft(textState.text ?? "");
                setEditing(true);
                setSaveError(null);
              }}
            >
              编辑
            </Button>
          )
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

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {kind === "binary" ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <FileText size={26} className="text-[var(--text-3)]" />
            <p className="text-[13px] font-medium text-[var(--text-1)]">此文件类型不支持预览</p>
            <p className="text-[11.5px] text-[var(--text-3)]">可以下载到本地后使用对应应用打开。</p>
          </div>
        ) : !needsText ? (
          contentUrl ? (
            <PreviewFrame botId={botId} path={file.path} kind={kind} url={contentUrl} />
          ) : (
            <ErrorState title="预览地址不可用" message={file.path} className="my-auto" />
          )
        ) : textState.loading && textState.text === null ? (
          <LoadingState label="正在读取文件…" />
        ) : textState.error ? (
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
        ) : editing ? (
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            spellCheck={false}
            aria-label={`编辑 ${name}`}
            className="thin-scroll min-h-0 flex-1 resize-none bg-[var(--surface-1)] px-4 py-3 font-mono text-[12px] leading-5 text-[var(--text-1)] outline-none"
          />
        ) : textState.text !== null ? (
          <TextPreview text={textState.text} markdown={kind === "markdown"} />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <IconButton
              label="重新读取文件"
              variant="secondary"
              onClick={textState.reload}
            >
              <RotateCcw size={14} />
            </IconButton>
          </div>
        )}
      </div>
    </div>
  );
}
