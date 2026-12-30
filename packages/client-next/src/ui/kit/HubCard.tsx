import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "./utils.ts";

const CARD_CLASS =
  "group flex h-full w-full flex-col gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 text-left shadow-[var(--shadow-1)] transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] hover:shadow-[var(--shadow-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]";

/** 能力 / 资源库 / 例行任务三个入口首页共用的卡片样式。 */
export function HubCard({
  to,
  onClick,
  icon,
  title,
  description,
  meta,
  className,
}: {
  to?: string;
  onClick?: () => void;
  icon: ReactNode;
  title: string;
  description: string;
  meta?: ReactNode;
  className?: string;
}) {
  const body = (
    <>
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] text-[var(--accent)]">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">{title}</h2>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">{description}</p>
        </div>
      </div>
      <div className="mt-auto flex min-h-5 items-center justify-between gap-2 pt-1">
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">{meta}</span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-[var(--accent)]">
          打开
          <ArrowRight size={12} className="transition group-hover:translate-x-0.5" />
        </span>
      </div>
    </>
  );
  if (to) {
    return (
      <Link to={to} className={cn(CARD_CLASS, className)}>
        {body}
      </Link>
    );
  }
  return (
    <button type="button" onClick={onClick} className={cn(CARD_CLASS, className)}>
      {body}
    </button>
  );
}
