import { lazy, Suspense, useEffect, useState } from "react";
import { Download, FileText } from "lucide-react";
import { api } from "../../../core/index.ts";
import { formatBytes } from "../helpers.ts";
import { artifactIsMarkdown, artifactKind, type ArtifactKind } from "./artifact-kinds.ts";
import type { ArtifactRef } from "./artifacts.ts";
import { RichMarkdown } from "./markdown.tsx";

const PcapRenderer = lazy(() =>
  import("./pcap-renderer.tsx").then((module) => ({ default: module.PcapRenderer })),
);

export function loadArtifactText(file: ArtifactRef, kind: ArtifactKind): Promise<string> | null {
  if (kind === "text" || kind === "html") {
    return api.workspaceText(file.botId, file.path);
  }
  if (kind === "pdf" || kind === "docx" || kind === "xlsx") {
    return api.workspaceExtractText(file.botId, file.path);
  }
  return null;
}

function Loading({ text = "正在读取文件…" }: { text?: string }) {
  return (
    <div className="flex h-full items-center justify-center text-[12px] text-[var(--text-3)]">
      {text}
    </div>
  );
}

function ReadError({ file, error }: { file: ArtifactRef; error: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-[12px] text-[var(--danger)]">读取失败：{error}</p>
      <a
        href={file.url}
        download={file.name}
        className="rounded-lg border border-[var(--hairline)] px-3 py-1.5 text-[12px] text-[var(--text-2)] hover:bg-[var(--surface-2)]"
      >
        改为下载
      </a>
    </div>
  );
}

function useArtifactText(file: ArtifactRef, kind: ArtifactKind) {
  const [state, setState] = useState<{ text: string | null; error: string | null }>({
    text: null,
    error: null,
  });
  useEffect(() => {
    const loader = loadArtifactText(file, kind);
    if (!loader) {
      setState({ text: null, error: null });
      return;
    }
    let alive = true;
    setState({ text: null, error: null });
    void loader
      .then((value) => {
        if (alive) setState({ text: value, error: null });
      })
      .catch((caught: unknown) => {
        if (alive) {
          setState({
            text: null,
            error: caught instanceof Error ? caught.message : String(caught),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [file, kind]);
  return state;
}

function ExtractedTextRenderer({
  file,
  note,
  state,
}: {
  file: ArtifactRef;
  note: string;
  state: { text: string | null; error: string | null };
}) {
  if (state.error) return <ReadError file={file} error={state.error} />;
  if (state.text === null) return <Loading text="正在提取文档正文…" />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <p className="shrink-0 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-4 py-1.5 text-[11.5px] text-[var(--text-3)]">
        {note} · 正文提取预览，完整排版请下载原文件
      </p>
      <pre className="thin-scroll min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-5 py-4 font-mono text-[12px] leading-6 text-[var(--text-1)]">
        {state.text || "未提取到正文内容"}
      </pre>
    </div>
  );
}

function TextRenderer({ file, state }: { file: ArtifactRef; state: { text: string | null; error: string | null } }) {
  if (state.error) return <ReadError file={file} error={state.error} />;
  if (state.text === null) return <Loading />;
  if (artifactIsMarkdown(file)) {
    return (
      <div className="thin-scroll h-full overflow-auto px-6 py-5">
        <RichMarkdown text={state.text} botId={file.botId} />
      </div>
    );
  }
  return (
    <pre className="thin-scroll h-full overflow-auto whitespace-pre-wrap break-words px-5 py-4 font-mono text-[12px] leading-6 text-[var(--text-1)]">
      {state.text}
    </pre>
  );
}

function PdfRenderer({ file, state }: { file: ArtifactRef; state: { text: string | null; error: string | null } }) {
  const [showText, setShowText] = useState(false);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-1.5 text-[11.5px] text-[var(--text-3)]">
        <button
          type="button"
          onClick={() => setShowText(false)}
          className={"rounded px-2 py-1 " + (!showText ? "bg-[var(--surface-1)] text-[var(--text-1)]" : "hover:bg-[var(--surface-1)]")}
        >
          页面预览
        </button>
        <button
          type="button"
          onClick={() => setShowText(true)}
          className={"rounded px-2 py-1 " + (showText ? "bg-[var(--surface-1)] text-[var(--text-1)]" : "hover:bg-[var(--surface-1)]")}
        >
          提取文字
        </button>
        <span className="ml-auto">{showText ? "文本可能与排版顺序不同" : "浏览器内嵌 PDF"}</span>
      </div>
      {showText ? (
        <ExtractedTextRenderer file={file} note="PDF" state={state} />
      ) : (
        <iframe
          src={api.workspaceContentUrl(file.botId, file.path)}
          title={file.name}
          className="min-h-0 flex-1 border-0 bg-white"
        />
      )}
    </div>
  );
}

function ImageRenderer({ file }: { file: ArtifactRef }) {
  return (
    <div className="thin-scroll h-full overflow-auto bg-[var(--surface-2)] p-6">
      <div className="flex min-h-full items-center justify-center">
        <img
          src={api.workspaceContentUrl(file.botId, file.path)}
          alt={file.name}
          className="max-h-full max-w-full object-contain shadow-sm"
        />
      </div>
    </div>
  );
}

function HtmlRenderer({ file }: { file: ArtifactRef }) {
  return (
    <iframe
      src={api.workspaceContentUrl(file.botId, file.path)}
      title={file.name}
      sandbox="allow-scripts"
      className="h-full w-full border-0 bg-white"
    />
  );
}

function VideoRenderer({ file }: { file: ArtifactRef }) {
  return (
    <div className="flex h-full items-center justify-center bg-black p-3">
      <video
        src={api.workspaceContentUrl(file.botId, file.path)}
        title={file.name}
        controls
        preload="metadata"
        playsInline
        className="max-h-full max-w-full rounded-lg bg-black shadow-lg"
      />
    </div>
  );
}

function OtherRenderer({ file }: { file: ArtifactRef }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <FileText size={30} className="text-[var(--text-3)]" />
      <p className="text-[12px] text-[var(--text-2)]">
        {artifactKind(file) === "other" ? "这类文件暂不支持在线预览" : "无法预览该文件"}
        {file.size !== undefined ? ` · ${formatBytes(file.size)}` : ""}
      </p>
      <a
        href={file.url}
        download={file.name}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] text-[var(--accent-text)] hover:bg-[var(--accent-hover)]"
      >
        <Download size={12} />
        下载文件
      </a>
    </div>
  );
}

/** 产物预览正文：按类型选择渲染器，PCAP 等重型渲染器按需懒加载。 */
export function ArtifactBody({ file }: { file: ArtifactRef }) {
  const kind = artifactKind(file);
  const state = useArtifactText(file, kind);

  if (kind === "image") return <ImageRenderer file={file} />;
  if (kind === "html") return <HtmlRenderer file={file} />;
  if (kind === "video") return <VideoRenderer file={file} />;
  if (kind === "pdf") return <PdfRenderer file={file} state={state} />;
  if (kind === "docx") return <ExtractedTextRenderer file={file} note="Word 文档" state={state} />;
  if (kind === "xlsx") return <ExtractedTextRenderer file={file} note="Excel 表格" state={state} />;
  if (kind === "text") return <TextRenderer file={file} state={state} />;
  if (kind === "pcap") {
    return (
      <Suspense fallback={<Loading text="正在加载报文渲染器…" />}>
        <PcapRenderer file={file} zoom={1} wrap={false} />
      </Suspense>
    );
  }
  return <OtherRenderer file={file} />;
}
