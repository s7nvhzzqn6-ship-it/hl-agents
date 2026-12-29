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
import { resolveWorkspaceMedia } from "./artifacts.ts";

function codeBlockText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(codeBlockText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return codeBlockText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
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

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div className="group/code relative my-2">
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
        className="absolute right-2 top-2 z-10 inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-1.5 text-[11px] text-[var(--text-3)] opacity-70 transition hover:text-[var(--text-1)] group-hover/code:opacity-100"
        aria-label="复制代码"
        title="复制代码"
      >
        {copied ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
        {copied ? "已复制" : "复制"}
      </button>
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
    <img
      src={url}
      alt={name}
      onError={() => setBroken(true)}
      className="my-2 block max-h-[420px] max-w-full rounded-xl border border-[var(--hairline)] object-contain shadow-sm"
    />
  );
}

const componentsCache = new Map<string, Components>();

function markdownComponentsFor(botId: string): Components {
  let cached = componentsCache.get(botId);
  if (!cached) {
    cached = {
      pre: MarkdownPre,
      table: ({ node: _node, ...props }) => (
        <div className="thin-scroll max-w-full overflow-x-auto">
          <table {...props} />
        </div>
      ),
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
        "markdown min-w-0 max-w-full break-words text-[13.5px] leading-6 text-[var(--text-1)]",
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
