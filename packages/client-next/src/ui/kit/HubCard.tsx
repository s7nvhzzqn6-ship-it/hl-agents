import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "./utils.ts";

const CARD_CLASS =
  "group flex h-full w-full flex-col gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 text-left shadow-[var(--shadow-1)] transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] hover:shadow-[var(--shadow-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] mobile:flex-row mobile:items-center mobile:gap-2.5 mobile:rounded-xl mobile:p-3";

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
      <div className="flex min-w-0 flex-1 items-start gap-3 mobile:items-center">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] text-[var(--accent)] mobile:h-8 mobile:w-8 mobile:rounded-lg">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[13.5px] font-semibold text-[var(--text-1)]">{title}</h2>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)] mobile:mt-0.5 mobile:line-clamp-1">{description}</p>
          {meta ? (
            <span className="hidden mobile:block mobile:truncate mobile:text-[11px] mobile:text-[var(--text-3)]">
              {meta}
            </span>
          ) : null}
        </div>
        <ArrowRight
          size={14}
          className="hidden shrink-0 text-[var(--text-3)] mobile:block"
          aria-hidden="true"
        />
      </div>
      <div className="mt-auto flex min-h-5 items-center justify-between gap-2 pt-1 mobile:hidden">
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
