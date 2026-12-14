import { useMemo, useState, type ComponentType } from "react";
import hljs from "highlight.js/lib/common";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { api } from "../../core/index.ts";
import { DownloadIcon, FileTextIcon } from "../icons.tsx";
import type { ArtifactRef } from "./artifacts.ts";
import type { ArtifactRendererProps } from "./artifact-renderer-types.ts";
import { artifactIsJson, artifactIsMarkdown, artifactKind, artifactLanguage, type ArtifactKind } from "./artifact-kinds.ts";
import { PcapRenderer } from "./pcap-renderer.tsx";

export type { ArtifactRendererProps } from "./artifact-renderer-types.ts";

type TextLoader = (file: ArtifactRef) => Promise<string>;
type TextSaver = (file: ArtifactRef, content: string) => Promise<{ path: string; bytes: number }>;

/** 每种产物的渲染器：展示组件 + 工具栏能力，新增格式只需在这里注册 */
export interface ArtifactRenderer {
  label: string;
  Component: ComponentType<ArtifactRendererProps>;
  /** 底部缩放控件是否生效 */
  zoomable: boolean;
  /** 是否显示自动换行开关 */
  wrap: boolean;
  /** 复制到剪贴板时读取正文的方法；未配置则不显示复制按钮 */
  copy?: (file: ArtifactRef) => Promise<string>;
  /** 是否允许在面板内编辑正文 */
  editable?: boolean;
  /** 编辑/查看用的正文读取方法 */
  loadText?: TextLoader;
  /** 正文保存方法；未提供时只读 */
  saveText?: TextSaver;
}

function Loading({ text = "正在读取文件…" }: { text?: string }) {
  return <div className="flex h-full items-center justify-center text-[12px] text-zinc-400">{text}</div>;
}

function ReadError({ file, error }: { file: ArtifactRef; error: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-[12px] text-rose-600">读取失败：{error}</p>
      <a href={file.url} download={file.name} className="rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-600 hover:bg-black/[0.04]">
        改为下载
      </a>
    </div>
  );
}

const loadWorkspaceText: TextLoader = (file) => api.workspaceText(file.botId, file.path);
const loadExtractedText: TextLoader = (file) => api.workspaceExtractText(file.botId, file.path);
const saveWorkspaceText: TextSaver = (file, content) => api.saveWorkspaceText(file.botId, file.path, content);

/** 编辑态输入框：草稿由面板持有，切换 Tab 不会丢失未保存内容 */
function TextEditor({ zoom, wrap, draft, onDraftChange }: Pick<ArtifactRendererProps, "zoom" | "wrap" | "draft" | "onDraftChange">) {
  return (
    <textarea
      aria-label="文件正文编辑"
      value={draft ?? ""}
      onChange={(event) => onDraftChange?.(event.target.value)}
      spellCheck={false}
      className="thin-scroll h-full w-full resize-none bg-white px-5 py-4 font-mono leading-7 text-zinc-800 outline-none"
      style={{
        fontSize: `${12 * zoom}px`,
        whiteSpace: wrap ? "pre-wrap" : "pre",
        overflowWrap: wrap ? "anywhere" : "normal",
        tabSize: 2,
      }}
    />
  );
}

function TextRenderer({ file, zoom, wrap, text, error, editing, draft, onDraftChange }: ArtifactRendererProps) {
  const markdown = file ? artifactIsMarkdown(file) : false;
  const language = file ? artifactLanguage(file) : null;
  const isJson = file ? artifactIsJson(file) : false;

  // 代码/配置类文件：语法高亮；结果缓存，避免每次渲染重复解析
  const highlighted = useMemo(() => {
    if (markdown || editing || text === null || text === undefined) return null;
    let source = text;
    if (isJson) {
      try {
        source = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // 非法 JSON 保持原样展示
      }
    }
    if (!language || !hljs.getLanguage(language)) return { html: null, source };
    try {
      return { html: hljs.highlight(source, { language, ignoreIllegals: true }).value, source: null };
    } catch {
      return { html: null, source };
    }
  }, [markdown, editing, text, isJson, language]);

  if (editing) return <TextEditor zoom={zoom} wrap={wrap} draft={draft} onDraftChange={onDraftChange} />;
  if (error) return <ReadError file={file} error={error} />;
  if (text === null || text === undefined) return <Loading />;
  if (markdown) {
    return (
      <div className="markdown thin-scroll h-full overflow-auto px-6 py-5" style={{ fontSize: `${13 * zoom}px` }}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        >
          {text}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <pre
      className="thin-scroll hljs h-full overflow-auto px-5 py-4 font-mono leading-7"
      style={{
        fontSize: `${12 * zoom}px`,
        whiteSpace: wrap ? "pre-wrap" : "pre",
        overflowWrap: wrap ? "anywhere" : "normal",
      }}
    >
      {highlighted?.html ? (
        <code dangerouslySetInnerHTML={{ __html: highlighted.html }} />
      ) : (
        highlighted?.source ?? text
      )}
    </pre>
  );
}

/** docx / xlsx：后端提取正文后以等宽文本展示，保留下载链接查看完整排版 */
function ExtractedTextRenderer({ file, zoom, wrap, text, error, note }: ArtifactRendererProps & { note?: string }) {
  if (error) return <ReadError file={file} error={error} />;
  if (text === null || text === undefined) return <Loading text="正在提取文档正文…" />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <p className="shrink-0 border-b bg-[#fbfbfa] px-4 py-1.5 text-[11.5px] text-zinc-500">
        {note ?? "文档"} · 正文提取预览，完整排版请下载原文件
      </p>
      <pre
        className="thin-scroll min-h-0 flex-1 overflow-auto px-5 py-4 font-mono leading-7 text-zinc-800"
        style={{
          fontSize: `${12 * zoom}px`,
          whiteSpace: wrap ? "pre-wrap" : "pre",
          overflowWrap: wrap ? "anywhere" : "normal",
        }}
      >
        {text || "未提取到正文内容"}
      </pre>
    </div>
  );
}

function DocxRenderer(props: ArtifactRendererProps) {
  return <ExtractedTextRenderer {...props} note="Word 文档" />;
}

function XlsxRenderer(props: ArtifactRendererProps) {
  return <ExtractedTextRenderer {...props} note="Excel 表格" />;
}

function PdfRenderer({ file, zoom, wrap, text, error }: ArtifactRendererProps) {
  const [showText, setShowText] = useState(false);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b bg-[#fbfbfa] px-3 py-1.5 text-[11.5px] text-zinc-500">
        <button
          type="button"
          onClick={() => setShowText(false)}
          className={"rounded px-2 py-1 " + (!showText ? "bg-black/[0.07] text-zinc-900" : "hover:bg-black/[0.05]")}
        >
          页面预览
        </button>
        <button
          type="button"
          onClick={() => setShowText(true)}
          className={"rounded px-2 py-1 " + (showText ? "bg-black/[0.07] text-zinc-900" : "hover:bg-black/[0.05]")}
        >
          提取文字
        </button>
        <span className="ml-auto">{showText ? "文本可能与排版顺序不同" : "浏览器内嵌 PDF"}</span>
      </div>
      {showText ? (
        <ExtractedTextRenderer
          file={file}
          zoom={zoom}
          wrap={wrap}
          text={text}
          error={error}
          note="PDF"
        />
      ) : (
        <iframe
          src={api.workspaceContentUrl(file.botId, file.path)}
          title={file.name}
          style={{ zoom }}
          className="min-h-0 flex-1 border-0 bg-white"
        />
      )}
    </div>
  );
}

function ImageRenderer({ file, zoom }: ArtifactRendererProps) {
  return (
    <div className="thin-scroll h-full overflow-auto bg-[#f6f6f5] p-6">
      <div className="flex min-h-full items-center justify-center">
        <img
          src={api.workspaceContentUrl(file.botId, file.path)}
          alt={file.name}
          style={{ transform: `scale(${zoom})` }}
          className="max-h-full max-w-full object-contain shadow-sm"
        />
      </div>
    </div>
  );
}

function HtmlRenderer({ file, zoom, wrap, editing, draft, onDraftChange }: ArtifactRendererProps) {
  if (editing) return <TextEditor zoom={zoom} wrap={wrap} draft={draft} onDraftChange={onDraftChange} />;
  return (
    <iframe
      src={api.workspaceContentUrl(file.botId, file.path)}
      title={file.name}
      sandbox="allow-scripts"
      className="h-full w-full border-0 bg-white"
    />
  );
}

function VideoRenderer({ file }: ArtifactRendererProps) {
  return (
    <div className="flex h-full items-center justify-center bg-[#111] p-3">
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

function OtherRenderer({ file }: ArtifactRendererProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <FileTextIcon size={30} />
      <p className="text-[12px] text-zinc-600">这类文件暂不支持在线预览</p>
      <a
        href={file.url}
        download={file.name}
        className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white hover:bg-zinc-700"
      >
        <DownloadIcon size={12} />
        下载文件
      </a>
    </div>
  );
}

export const artifactRenderers: Record<ArtifactKind, ArtifactRenderer> = {
  image: { label: "图片", Component: ImageRenderer, zoomable: true, wrap: false },
  html: {
    label: "网页",
    Component: HtmlRenderer,
    zoomable: false,
    wrap: true,
    editable: true,
    loadText: loadWorkspaceText,
    saveText: saveWorkspaceText,
    copy: loadWorkspaceText,
  },
  text: {
    label: "文本",
    Component: TextRenderer,
    zoomable: true,
    wrap: true,
    editable: true,
    loadText: loadWorkspaceText,
    saveText: saveWorkspaceText,
    copy: loadWorkspaceText,
  },
  pdf: {
    label: "PDF",
    Component: PdfRenderer,
    zoomable: true,
    wrap: false,
    loadText: loadExtractedText,
    copy: loadExtractedText,
  },
  docx: {
    label: "Word 文档",
    Component: DocxRenderer,
    zoomable: true,
    wrap: true,
    loadText: loadExtractedText,
    copy: loadExtractedText,
  },
  xlsx: {
    label: "Excel 表格",
    Component: XlsxRenderer,
    zoomable: true,
    wrap: true,
    loadText: loadExtractedText,
    copy: loadExtractedText,
  },
  pcap: { label: "报文", Component: PcapRenderer, zoomable: true, wrap: false },
  video: { label: "视频", Component: VideoRenderer, zoomable: false, wrap: false },
  other: { label: "文件", Component: OtherRenderer, zoomable: false, wrap: false },
};

/** 悬停文件行时预热正文；只对配置了正文读取器的类型生效。 */
export function prefetchArtifactText(file: ArtifactRef): void {
  const loader = artifactRenderers[artifactKind(file)].loadText;
  if (loader) void loader(file).catch(() => undefined);
}
