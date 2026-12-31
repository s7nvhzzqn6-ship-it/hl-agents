import {
  memo,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy } from "lucide-react";
import { api } from "../../../core/index.ts";
import { cn } from "../../../ui/kit/index.ts";
import { ImageLightbox } from "../../../ui/overlays/index.ts";
import { resolveWorkspaceMedia } from "./artifacts.ts";

function codeBlockText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(codeBlockText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return codeBlockText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

function codeBlockLanguage(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const language = codeBlockLanguage(child);
      if (language) return language;
    }
    return null;
  }
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { className?: unknown; children?: ReactNode } }).props;
    if (typeof props?.className === "string") {
      const match = /language-([\w-]+)/.exec(props.className);
      if (match?.[1]) return match[1];
    }
    return codeBlockLanguage(props?.children);
  }
  return null;
}

function CodeBlock({
  children,
  preProps,
}: {
  children: ReactNode;
  preProps: ComponentPropsWithoutRef<"pre">;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const language = codeBlockLanguage(children) ?? "代码";

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div className="group/code relative my-2 overflow-hidden rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-1">
        <span className="truncate font-mono text-[10.5px] uppercase tracking-wide text-[var(--text-3)]">
          {language}
        </span>
        <button
          type="button"
          onClick={() => {
            const clipboard = navigator.clipboard;
            if (!clipboard) return;
            const code = codeBlockText(children).replace(/\n$/, "");
            void clipboard
              .writeText(code)
              .then(() => {
                setCopied(true);
                if (timerRef.current !== null) window.clearTimeout(timerRef.current);
                timerRef.current = window.setTimeout(() => {
                  timerRef.current = null;
                  setCopied(false);
                }, 1500);
              })
              .catch(() => undefined);
          }}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-3)] transition hover:bg-[var(--surface-3)] hover:text-[var(--text-1)] pointer-coarse:h-9 pointer-coarse:px-2.5"
          aria-label="复制代码"
          title="复制代码"
        >
          {copied ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre {...preProps} className={cn("thin-scroll max-w-full overflow-x-auto", preProps.className)}>
        {children}
      </pre>
    </div>
  );
}

const MarkdownPre: NonNullable<Components["pre"]> = ({ node: _node, children, ...preProps }) => (
  <CodeBlock preProps={preProps}>{children}</CodeBlock>
);

function InlineMedia({
  botId,
  path,
  name,
  kind,
}: {
  botId: string;
  path: string;
  name: string;
  kind: "image" | "video";
}) {
  const [broken, setBroken] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const url = api.workspaceContentUrl(botId, path);
  if (broken) {
    return (
      <a
        href={api.workspaceDownloadUrl(botId, path)}
        className="my-1 inline-block text-[13px] text-[var(--text-3)] underline underline-offset-2"
      >
        {name}（媒体加载失败，点击查看）
      </a>
    );
  }
  if (kind === "video") {
    return (
      <span className="my-2 block w-fit max-w-full">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          onError={() => setBroken(true)}
          className="block max-h-[420px] max-w-full rounded-xl bg-black shadow-sm"
        />
        <span className="mt-1 block truncate text-[12px] text-[var(--text-3)]" title={path}>
          {name}
        </span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setPreviewOpen(true)}
        title="点击放大查看"
        aria-label={`放大查看 ${name}`}
        className="my-2 block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-[var(--hairline)] text-left shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
      >
        <img
          src={url}
          alt={name}
          onError={() => setBroken(true)}
          className="block max-h-[420px] max-w-full object-contain transition hover:brightness-95"
        />
      </button>
      <ImageLightbox
        open={previewOpen}
        src={url}
        alt={name}
        caption={name}
        onClose={() => setPreviewOpen(false)}
      />
    </>
  );
}

function TableScroll(props: ComponentPropsWithoutRef<"table">) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [scrollable, setScrollable] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = (): void => {
      setScrollable(el.scrollWidth > el.clientWidth + 1);
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    if (tableRef.current) observer?.observe(tableRef.current);
    window.addEventListener("resize", measure);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      el.removeEventListener("scroll", measure);
    };
  }, []);

  return (
    <div
      ref={scrollRef}
      className={cn(
        "md-table-scroll thin-scroll my-2 max-w-full overflow-x-auto",
        scrollable && "is-scrollable",
      )}
    >
      <table ref={tableRef} {...props} />
    </div>
  );
}

const componentsCache = new Map<string, Components>();

function markdownComponentsFor(botId: string): Components {
  let cached = componentsCache.get(botId);
  if (!cached) {
    cached = {
      pre: MarkdownPre,
      table: ({ node: _node, ...props }) => <TableScroll {...props} />,
      img: ({ node: _node, src, alt, ...props }) => {
        const media = resolveWorkspaceMedia(src ?? "", botId);
        if (!media) return <img {...props} src={src} alt={alt} />;
        return (
          <InlineMedia
            botId={media.botId}
            path={media.path}
            name={alt || media.path.split("/").pop() || "图片"}
            kind={media.kind}
          />
        );
      },
      a: ({ node: _node, href, children, ...props }) => {
        const media = resolveWorkspaceMedia(href ?? "", botId);
        if (media) {
          return (
            <InlineMedia
              botId={media.botId}
              path={media.path}
              name={media.path.split("/").pop() || "媒体"}
              kind={media.kind}
            />
          );
        }
        return (
          <a {...props} href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        );
      },
    };
    componentsCache.set(botId, cached);
  }
  return cached;
}

/** 聊天正文 Markdown：GFM、代码块复制、工作区图片/视频内联。 */
export const RichMarkdown = memo(function RichMarkdown({
  text,
  botId,
  className,
  streaming = false,
}: {
  text: string;
  botId: string;
  className?: string;
  streaming?: boolean;
}) {
  if (!text) return null;
  return (
    <div
      className={cn(
        "markdown min-w-0 max-w-full break-words text-[13.5px] leading-6 text-[var(--text-1)] mobile:text-[15px] mobile:leading-[1.7]",
        streaming &&
          "after:inline-block after:h-3 after:w-1.5 after:animate-pulse after:bg-[var(--accent)]",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={markdownComponentsFor(botId)}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
