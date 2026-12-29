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
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex max-w-sm flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[var(--hairline-strong)] px-5 py-8 text-center",
        className,
      )}
    >
      {icon ? <div className="text-[var(--text-3)]">{icon}</div> : null}
      <div className="text-[13px] font-medium text-[var(--text-1)]">{title}</div>
      {description ? <div className="text-[12px] leading-5 text-[var(--text-3)]">{description}</div> : null}
      {action ? <div className="mt-1">{action}</div> : null}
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
        "mx-auto flex max-w-md flex-col items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50/70 px-5 py-5 text-center",
        className,
      )}
    >
      <div className="text-[13px] font-medium text-rose-800">{title}</div>
      {message ? <div className="break-words text-[12px] leading-5 text-rose-700">{message}</div> : null}
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-[12px] text-rose-700 hover:bg-rose-50"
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
