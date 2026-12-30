import { useEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, FileText, Files } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Badge, EmptyState, ErrorState } from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { baseName, formatBytes, safeHttpUrl, type ArtifactFileItem } from "../types.ts";
import { previewKindOf } from "../hooks/use-artifact-preview.ts";
import { WorkspaceFileViewer } from "./WorkspaceFileViewer.tsx";

const KIND_LABEL: Record<string, string> = {
  image: "图片",
  pdf: "PDF",
  html: "网页",
  video: "视频",
  audio: "音频",
  markdown: "Markdown",
  text: "文本",
  binary: "二进制",
};

function normalizeItem(item: ArtifactFileItem): ArtifactFileItem & { path: string } {
  return {
    ...item,
    path: item.path.replace(/\\/g, "/"),
    name: item.name ?? baseName(item.path),
  };
}

/** 产物面板：文件清单 + 预览（图片/PDF/HTML/音视频/文本）+ 下载与安全外链。 */
export function ArtifactPanel({
  botId,
  files,
  path,
  initialPath,
  onSaved,
}: {
  botId: string;
  files?: ArtifactFileItem[];
  path?: string;
  initialPath?: string;
  onSaved?: () => void;
}) {
  const requestedPath = path ?? initialPath ?? null;
  const items = useMemo(() => {
    const seen = new Set<string>();
    const result: Array<ArtifactFileItem & { path: string }> = [];
    for (const raw of files ?? []) {
      if (!raw || typeof raw.path !== "string" || !raw.path.trim()) continue;
      const normalized = normalizeItem(raw);
      if (seen.has(normalized.path)) continue;
      seen.add(normalized.path);
      result.push(normalized);
    }
    if (requestedPath) {
      const normalizedPath = requestedPath.replace(/\\/g, "/");
      if (!seen.has(normalizedPath)) {
        result.unshift({ path: normalizedPath, name: baseName(normalizedPath) });
      }
    }
    return result;
  }, [files, requestedPath]);

  const [activePath, setActivePath] = useState<string | null>(() => requestedPath ?? items[0]?.path ?? null);
  const [dirty, setDirty] = useState(false);
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const previousRequestedRef = useRef<string | null>(requestedPath);

  function handleDirtyChange(next: boolean): void {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    setDirty(next);
  }

  useEffect(() => {
    const requestedChanged = previousRequestedRef.current !== requestedPath;
    previousRequestedRef.current = requestedPath;
    const requestedValid =
      !!requestedPath && items.some((item) => item.path === requestedPath);
    const currentValid = !!activePath && items.some((item) => item.path === activePath);
    if (requestedChanged && requestedValid && requestedPath !== activePath) {
      if (dirtyRef.current) {
        setPendingPath(requestedPath);
        return;
      }
      setActivePath(requestedPath);
      return;
    }
    if (currentValid) return;
    const fallback = requestedValid ? requestedPath : items[0]?.path ?? null;
    if (fallback === activePath) return;
    if (fallback && dirtyRef.current && activePath) {
      setPendingPath(fallback);
      return;
    }
    setActivePath(fallback);
  }, [activePath, items, requestedPath]);

  useEffect(() => {
    dirtyRef.current = false;
    setDirty(false);
    setPendingPath(null);
  }, [botId]);

  function requestSwitchPath(target: string | null): void {
    if (!target || target === activePath) return;
    if (dirty || dirtyRef.current) {
      setPendingPath(target);
      return;
    }
    setActivePath(target);
  }

  function confirmDiscardPending(): void {
    const target = pendingPath;
    setPendingPath(null);
    if (!target) return;
    handleDirtyChange(false);
    setActivePath(target);
  }

  if (!botId) {
    return <ErrorState title="未选择 Bot" message="请先选择 Bot 后再查看产物。" className="m-4" />;
  }

  if (items.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-5">
        <EmptyState
          icon={<Files size={24} />}
          title="暂无产物"
          description="对话中生成的文件会显示在这里；也可以通过面板 API 传入文件路径直接预览。"
        />
      </div>
    );
  }

  const active = items.find((item) => item.path === activePath) ?? items[0]!;
  const kind = previewKindOf(active.path, active.kind);
  const downloadUrl = api.workspaceDownloadUrl(botId, active.path);
  const externalUrl = safeHttpUrl(active.url);
  const contentUrl = api.workspaceContentUrl(botId, active.path);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface-1)] text-[var(--text-1)]">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--hairline)] px-3 py-2">
        <Files size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="text-[12px] font-semibold">产物</span>
        <Badge tone="neutral">{items.length}</Badge>
        <span className="ml-auto flex items-center gap-1">
          <a
            href={downloadUrl}
            download={active.name ?? baseName(active.path)}
            title="下载当前文件"
            aria-label="下载当前文件"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            <Download size={14} />
          </a>
          {externalUrl ? (
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer nofollow"
              title="在外部打开（安全链接）"
              aria-label="在外部打开"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            >
              <ExternalLink size={14} />
            </a>
          ) : null}
        </span>
      </div>

      <div className="thin-scroll flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--hairline)] px-2 py-1.5">
        {items.map((item) => {
          const selected = item.path === active.path;
          return (
            <button
              key={item.path}
              type="button"
              onClick={() => requestSwitchPath(item.path)}
              title={item.path}
              className={`flex h-7 max-w-[200px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-left text-[11.5px] transition ${
                selected
                  ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)]"
                  : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
              }`}
            >
              <FileText size={12} className="shrink-0 text-[var(--text-3)]" />
              <span className="truncate">{item.name ?? baseName(item.path)}</span>
              {selected ? <Badge tone="outline">{KIND_LABEL[kind] ?? kind}</Badge> : null}
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {active.path ? (
          <WorkspaceFileViewer
            botId={botId}
            file={{
              path: active.path,
              name: active.name ?? baseName(active.path),
              size: active.size,
              kindHint: active.kind,
            }}
            onSaved={onSaved}
            onDirtyChange={handleDirtyChange}
          />
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-[var(--hairline)] px-3 py-1.5 text-[10.5px] text-[var(--text-3)]">
        <span className="min-w-0 flex-1 truncate font-mono" title={active.path}>
          {active.path}
        </span>
        {active.size !== undefined ? <span className="shrink-0">{formatBytes(active.size)}</span> : null}
        {kind === "html" || kind === "pdf" ? (
          <a
            href={contentUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 text-[var(--link)] hover:underline"
          >
            新窗口打开
          </a>
        ) : null}
      </div>

      <ConfirmDialog
        open={pendingPath !== null}
        onOpenChange={(open) => {
          if (!open) setPendingPath(null);
        }}
        title="放弃未保存的修改？"
        description={
          pendingPath
            ? `切换到 ${baseName(pendingPath)} 将丢弃当前尚未保存的修改。`
            : undefined
        }
        confirmLabel="放弃修改"
        destructive
        onConfirm={confirmDiscardPending}
      />
    </div>
  );
}
