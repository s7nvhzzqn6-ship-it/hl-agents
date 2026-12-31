import { useEffect, useRef, useState } from "react";
import type { BotSummary } from "@hl/contracts";
import { Check, Copy } from "lucide-react";
import { Badge, Button, cn } from "../../ui/kit/index.ts";
import type { PendingApproval } from "./use-chat-session.ts";

export function botStatusText(bot: BotSummary): string {
  if (bot.status === "retired") return "已停用";
  if (bot.status === "paused") return "已暂停";
  if (bot.runtime === "error") return "运行异常";
  if (bot.phase === "thinking") return "思考中";
  if (bot.phase === "working") return "正在处理";
  if (bot.phase === "waiting") return "等待确认";
  if (bot.runtime === "running") return "运行中";
  return "待命";
}

export function botStatusDotClass(bot: BotSummary): string {
  if (bot.status === "retired" || bot.status === "paused") return "bg-zinc-400";
  if (bot.runtime === "error") return "bg-rose-500";
  if (bot.phase === "thinking") return "bg-sky-500";
  if (bot.phase === "waiting") return "bg-amber-500";
  if (bot.phase === "working" || bot.runtime === "running") return "bg-emerald-500";
  if (bot.phase === "idle") return "bg-emerald-500";
  return "bg-emerald-500";
}

/** 复制文本：优先 Clipboard API，被权限/非安全上下文拒绝时回退 execCommand("copy") */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走回退方案
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = "复制",
  className,
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      onClick={() => {
        void copyToClipboard(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            setCopied(false);
          }, 1500);
        });
      }}
      className={cn(
        "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] pointer-coarse:h-9 pointer-coarse:w-9",
        className,
      )}
      aria-label={label}
      title={copied ? "已复制" : label}
    >
      {copied ? <Check size={12} className="text-[var(--success)]" /> : <Copy size={12} />}
    </button>
  );
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + "…" : value;
}

export function ApprovalCard({
  approval,
  onResolve,
}: {
  approval: PendingApproval;
  onResolve: (id: string, approved: boolean) => Promise<void>;
}) {
  const [pending, setPending] = useState<boolean | null>(null);

  const handle = async (approved: boolean): Promise<void> => {
    if (pending !== null) return;
    setPending(approved);
    try {
      await onResolve(approval.id, approved);
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,var(--surface-1))] p-3 shadow-[var(--shadow-1)]">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="warning">需要确认</Badge>
        <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-1)]">
          {approval.title || approval.tool}
        </span>
        {approval.risk ? <Badge tone="outline">风险：{approval.risk}</Badge> : null}
      </div>
      {approval.context ? (
        <div className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">{approval.context}</div>
      ) : null}
      <div className="mt-1 font-mono text-[11px] text-[var(--text-3)]">{approval.tool}</div>
      {approval.input ? (
        <pre className="thin-scroll mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-1.5 font-mono text-[11px] leading-4 text-[var(--text-2)]">
          {truncate(approval.input, 1200)}
        </pre>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={pending !== null}
          loading={pending === false}
          onClick={() => void handle(false)}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={pending !== null}
          loading={pending === true}
          onClick={() => void handle(true)}
        >
          批准
        </Button>
      </div>
    </div>
  );
}
