import { useState } from "react";
import { api } from "../../core/index.ts";
import { DownloadIcon, EyeIcon, FileTextIcon } from "../icons.tsx";
import { artifactCanPreview, artifactKind, artifactKindLabel } from "./artifact-kinds.ts";
import type { ArtifactRef } from "./artifacts.ts";
import { formatBytes } from "./helpers.ts";

/** 消息里的产物卡片：每个文件都有独立的预览 / 下载入口 */
export function ArtifactCard({
  file,
  onPreview,
}: {
  file: ArtifactRef;
  onPreview: (file: ArtifactRef) => void;
}) {
  const kind = artifactKind(file);
  const [thumbBroken, setThumbBroken] = useState(false);
  const actionClass =
    "inline-flex h-7 items-center gap-1 rounded-lg border border-black/[0.07] px-2 text-[11px] text-zinc-600 transition hover:border-black/15 hover:bg-black/[0.04] hover:text-zinc-900";

  return (
    <div className="flex items-center gap-3 rounded-xl border border-black/[0.07] bg-black/[0.02] px-3 py-2.5">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white text-zinc-500 shadow-sm">
        {kind === "image" && !thumbBroken ? (
          <img
            src={api.workspaceContentUrl(file.botId, file.path)}
            alt=""
            className="h-full w-full object-cover"
            onError={() => setThumbBroken(true)}
          />
        ) : (
          <FileTextIcon size={17} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12px] font-medium text-zinc-800" title={file.path}>
          {file.name}
        </div>
        <div className="mt-0.5 text-[10px] text-zinc-500">
          {artifactKindLabel[kind]}
          {file.size !== undefined ? " · " + formatBytes(file.size) : ""}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {artifactCanPreview(kind) ? (
          <button type="button" className={actionClass} onClick={() => onPreview(file)} title="在预览窗口打开">
            <EyeIcon size={13} />
            预览
          </button>
        ) : null}
        <a
          className={actionClass}
          href={file.url}
          download={file.name}
          title="下载文件"
        >
          <DownloadIcon size={13} />
          下载
        </a>
      </div>
    </div>
  );
}
