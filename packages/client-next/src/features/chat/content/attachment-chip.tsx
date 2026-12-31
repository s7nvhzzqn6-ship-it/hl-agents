import { useState } from "react";
import { FileText, Play, X } from "lucide-react";
import { api } from "../../../core/index.ts";
import { ImageLightbox } from "../../../ui/overlays/index.ts";
import { formatBytes, type PendingAttachment } from "../helpers.ts";

/** 附件卡片：输入框草稿用紧凑样式，消息里图片/视频直接大图展示 */
export function AttachmentChip({
  botId,
  attachment,
  pending = false,
  expanded = false,
  onRemove,
}: {
  botId: string;
  attachment: PendingAttachment;
  pending?: boolean;
  expanded?: boolean;
  onRemove?: () => void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const isImage = attachment.mime.startsWith("image/");
  const isVideo = attachment.mime.startsWith("video/");
  const url =
    attachment.previewUrl ??
    (attachment.path ? api.attachmentUrl(botId, attachment.path) : undefined);

  if (expanded && isVideo && url) {
    return (
      <div className="w-fit max-w-full space-y-1 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-1.5 shadow-[var(--shadow-1)]">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          className="block max-h-[360px] max-w-full rounded-lg bg-black"
        />
        <div className="truncate px-1 pb-0.5 text-[12px] text-[var(--text-2)]" title={attachment.name}>
          {attachment.name}
        </div>
      </div>
    );
  }
  if (expanded && isImage && url) {
    return (
      <>
        <div className="w-fit max-w-full space-y-1 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-1.5 shadow-[var(--shadow-1)]">
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            title="点击放大查看"
            aria-label={`放大查看 ${attachment.name}`}
            className="block cursor-zoom-in overflow-hidden rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
          >
            <img
              src={url}
              alt={attachment.name}
              className="max-h-[420px] max-w-full rounded-lg object-contain transition hover:brightness-95"
            />
          </button>
          <div className="truncate px-1 pb-0.5 text-[12px] text-[var(--text-2)]" title={attachment.name}>
            {attachment.name}
          </div>
        </div>
        <ImageLightbox
          open={previewOpen}
          src={url}
          alt={attachment.name}
          caption={pending || attachment.uploading ? attachment.name : `${attachment.name} · ${formatBytes(attachment.size)}`}
          onClose={() => setPreviewOpen(false)}
        />
      </>
    );
  }
  const content = (
    <>
      {isImage && url ? (
        <img
          src={url}
          alt={attachment.name}
          className="h-9 w-9 shrink-0 rounded-lg object-cover"
        />
      ) : (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-3)]">
          {isVideo ? <Play size={15} /> : <FileText size={15} />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] leading-4 text-[var(--text-1)]" title={attachment.name}>
          {attachment.name}
        </span>
        <span className="block text-[11px] leading-4 text-[var(--text-3)]">
          {pending || attachment.uploading ? "上传中…" : formatBytes(attachment.size)}
        </span>
      </span>
    </>
  );
  const shellClass =
    "flex max-w-[240px] items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-1 shadow-[var(--shadow-1)]";
  if (!onRemove && attachment.path) {
    if (isImage && url) {
      return (
        <>
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className={`${shellClass} cursor-zoom-in text-left`}
            title={`点击放大查看 ${attachment.name}`}
          >
            {content}
          </button>
          <ImageLightbox
            open={previewOpen}
            src={url}
            alt={attachment.name}
            caption={attachment.name}
            onClose={() => setPreviewOpen(false)}
          />
        </>
      );
    }
    return (
      <a
        href={api.attachmentUrl(botId, attachment.path)}
        target="_blank"
        rel="noreferrer noopener"
        className={shellClass}
        title={attachment.name}
      >
        {content}
      </a>
    );
  }
  return (
    <div className={shellClass}>
      {content}
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          aria-label={"移除 " + attachment.name}
        >
          <X size={12} />
        </button>
      ) : null}
    </div>
  );
}
