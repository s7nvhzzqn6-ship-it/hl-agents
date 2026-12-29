import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { cn } from "../kit/utils.ts";

/** 统一 Markdown 渲染：GFM + 代码高亮，样式由 .markdown 基础样式控制。 */
export const MarkdownBody = memo(function MarkdownBody({
  text,
  className,
  streaming = false,
}: {
  text: string;
  botId?: string;
  className?: string;
  streaming?: boolean;
}) {
  return (
    <div className={cn("markdown break-words text-[13.5px] leading-6 text-[var(--text-1)]", streaming && "after:inline-block after:h-3 after:w-1.5 after:animate-pulse after:bg-[var(--accent)]", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
