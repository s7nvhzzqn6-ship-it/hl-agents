import { Loader2 } from "lucide-react";
import { cn } from "./utils.ts";

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={cn("animate-spin text-[var(--text-3)]", className)} aria-label="加载中" />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-lg bg-[var(--surface-2)]", className)} aria-hidden="true" />;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  fill = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
  /** 页面级空状态：在剩余内容区垂直居中，避免卡片孤零零贴在顶部。 */
  fill?: boolean;
}) {
  const card = (
    <div
      className={cn(
        "mx-auto flex w-full max-w-md flex-col items-center justify-center gap-2.5 rounded-2xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_72%,transparent)] px-6 py-9 text-center",
        className,
      )}
    >
      {icon ? (
        <div className="mb-0.5 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-2)] ring-1 ring-[var(--hairline)]">
          {icon}
        </div>
      ) : null}
      <div className="text-[13.5px] font-semibold text-[var(--text-1)]">{title}</div>
      {description ? (
        <div className="max-w-[320px] text-[12px] leading-5 text-[var(--text-3)]">{description}</div>
      ) : null}
      {action ? <div className="mt-1.5">{action}</div> : null}
    </div>
  );
  if (!fill) return card;
  return (
    <div className="flex min-h-[calc(100dvh-300px)] w-full items-center justify-center py-4">
      {card}
    </div>
  );
}

export function ErrorState({
  title = "加载失败",
  message,
  onRetry,
  className,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "mx-auto flex max-w-md flex-col items-center gap-2 rounded-2xl border border-[color-mix(in_srgb,var(--danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--danger)_9%,var(--surface-1))] px-5 py-5 text-center",
        className,
      )}
    >
      <div className="text-[13px] font-semibold text-[var(--danger)]">{title}</div>
      {message ? <div className="break-words text-[12px] leading-5 text-[var(--text-2)]">{message}</div> : null}
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 rounded-lg border border-[color-mix(in_srgb,var(--danger)_32%,transparent)] bg-[var(--surface-1)] px-3 py-1.5 text-[12px] text-[var(--danger)] transition hover:bg-[var(--surface-2)]"
        >
          重试
        </button>
      ) : null}
    </div>
  );
}

export function LoadingState({ label = "正在加载…", className }: { label?: string; className?: string }) {
  return (
    <div className={cn("flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--text-3)]", className)}>
      <Spinner size={15} />
      {label}
    </div>
  );
}
