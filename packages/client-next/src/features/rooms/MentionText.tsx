import { useMemo } from "react";
import { splitMentionSegments } from "./mentions.ts";

/** 以纯文本方式展示消息正文，并高亮 @成员 / @Bot / @所有人。 */
export function MentionText({
  text,
  labels,
  className,
  selfLabels,
}: {
  text: string;
  labels: readonly string[];
  className?: string;
  /** 指向自己的称呼；高亮为更醒目的“提及我”样式 */
  selfLabels?: readonly string[];
}) {
  const segments = useMemo(() => splitMentionSegments(text, labels), [text, labels]);
  const selfSet = useMemo(
    () => new Set((selfLabels ?? []).map((label) => `@${label.trim().toLowerCase()}`)),
    [selfLabels],
  );
  return (
    <div className={`whitespace-pre-wrap break-words ${className ?? ""}`}>
      {segments.map((segment, index) => {
        if (!segment.mention) return <span key={index}>{segment.text}</span>;
        const isSelf = selfSet.has(segment.text.toLowerCase());
        return (
          <span
            key={index}
            data-mention={isSelf ? "self" : "true"}
            className={
              isSelf
                ? "rounded bg-amber-500/20 px-0.5 font-semibold text-amber-800"
                : "rounded bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] px-0.5 font-medium text-[var(--accent)]"
            }
          >
            {segment.text}
          </span>
        );
      })}
    </div>
  );
}
