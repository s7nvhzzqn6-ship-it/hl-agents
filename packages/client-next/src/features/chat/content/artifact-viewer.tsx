import { useEffect, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { Button, buttonVariants } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import { formatBytes } from "../helpers.ts";
import { artifactKind, artifactKindLabel } from "./artifact-kinds.ts";
import { ArtifactBody, loadArtifactText } from "./artifact-renderers.tsx";
import type { ArtifactRef } from "./artifacts.ts";

/** 产物预览弹窗：统一承载图片、PDF、文档、PCAP 等渲染器。 */
export function ArtifactViewer({
  file,
  onClose,
}: {
  file: ArtifactRef | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [file?.botId, file?.path]);

  if (!file) return null;
  const kind = artifactKind(file);
  const copyable = kind === "text" || kind === "html" || kind === "pdf" || kind === "docx" || kind === "xlsx";

  const copyText = async (): Promise<void> => {
    const loader = loadArtifactText(file, kind);
    if (!loader) return;
    setBusy(true);
    try {
      const text = await loader;
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时静默失败
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={file.name}
      description={`${artifactKindLabel[kind]}${file.size !== undefined ? ` · ${formatBytes(file.size)}` : ""}`}
      size="xl"
      footer={
        <>
          {copyable ? (
            <Button
              size="sm"
              variant="secondary"
              loading={busy}
              icon={copied ? <Check size={13} className="text-[var(--success)]" /> : <Copy size={13} />}
              onClick={() => void copyText()}
            >
              {copied ? "已复制" : "复制正文"}
            </Button>
          ) : null}
          <a
            href={file.url}
            download={file.name}
            className={buttonVariants({ variant: "primary", size: "sm" })}
          >
            <Download size={13} />
            下载文件
          </a>
        </>
      }
    >
      <div className="h-[min(68dvh,640px)] overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]">
        <ArtifactBody file={file} />
      </div>
    </Modal>
  );
}
