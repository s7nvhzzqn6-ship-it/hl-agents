import { useState } from "react";
import { Download, Eye, FileText, Play } from "lucide-react";
import { api } from "../../../core/index.ts";
import { ImageLightbox } from "../../../ui/overlays/index.ts";
import { formatBytes } from "../helpers.ts";
import { artifactCanPreview, artifactKind, artifactKindLabel } from "./artifact-kinds.ts";
import type { ArtifactRef } from "./artifacts.ts";

const actionClass =
  "inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--hairline)] px-2 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]";

/** 消息里的产物卡片：每个文件都有独立的预览 / 下载入口 */
export function ArtifactCard({
  file,
  onPreview,
}: {
  file: ArtifactRef;
  onPreview?: (file: ArtifactRef) => void;
}) {
  const kind = artifactKind(file);
  const [imageBroken, setImageBroken] = useState(false);
  const [videoBroken, setVideoBroken] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const imageUrl = api.workspaceContentUrl(file.botId, file.path);
  const inlineImage = kind === "image" && !imageBroken;
  const inlineVideo = kind === "video" && !videoBroken;

  if (inlineVideo) {
    return (
      <div className="w-fit max-w-full space-y-1.5 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-1.5 shadow-[var(--shadow-1)]">
        <video
          src={imageUrl}
          controls
          preload="metadata"
          playsInline
          onError={() => setVideoBroken(true)}
          className="block max-h-[360px] max-w-full rounded-lg bg-black"
        />
        <div className="flex flex-wrap items-center gap-2 px-1 pb-0.5">
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-2)]" title={file.path}>
            {file.name}
            {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
          </span>
          {onPreview ? (
            <button type="button" className={actionClass} onClick={() => onPreview(file)} title="在预览窗口打开">
              <Eye size={13} />
              预览
            </button>
          ) : null}
          <a className={actionClass} href={file.url} download={file.name} title="下载文件">
            <Download size={13} />
            下载
          </a>
        </div>
      </div>
    );
  }

  if (inlineImage) {
    return (
      <>
        <div className="w-fit max-w-full space-y-1.5 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-1.5 shadow-[var(--shadow-1)]">
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            title="点击放大查看"
            aria-label={`放大查看 ${file.name}`}
            className="block cursor-zoom-in overflow-hidden rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <img
              src={imageUrl}
              alt={file.name}
              className="max-h-[420px] max-w-full rounded-lg object-contain transition hover:brightness-95"
              onError={() => setImageBroken(true)}
            />
          </button>
          <div className="flex flex-wrap items-center gap-2 px-1 pb-0.5">
            <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-2)]" title={file.path}>
              {file.name}
              {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
            </span>
            {onPreview ? (
              <button type="button" className={actionClass} onClick={() => onPreview(file)} title="在预览窗口打开">
                <Eye size={13} />
                预览
              </button>
            ) : null}
            <a className={actionClass} href={file.url} download={file.name} title="下载文件">
              <Download size={13} />
              下载
            </a>
          </div>
        </div>
        <ImageLightbox
          open={previewOpen}
          src={imageUrl}
          alt={file.name}
          caption={
            file.size !== undefined ? `${file.name} · ${formatBytes(file.size)}` : file.name
          }
          onClose={() => setPreviewOpen(false)}
        />
      </>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-1)] text-[var(--text-3)] shadow-[var(--shadow-1)]">
        {kind === "video" ? <Play size={16} /> : <FileText size={16} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12px] font-medium text-[var(--text-1)]" title={file.path}>
          {file.name}
        </div>
        <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
          {artifactKindLabel[kind]}
          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {onPreview && artifactCanPreview(kind) ? (
          <button type="button" className={actionClass} onClick={() => onPreview(file)} title="在预览窗口打开">
            <Eye size={13} />
            预览
          </button>
        ) : null}
        <a className={actionClass} href={file.url} download={file.name} title="下载文件">
          <Download size={13} />
          下载
        </a>
      </div>
    </div>
  );
}
