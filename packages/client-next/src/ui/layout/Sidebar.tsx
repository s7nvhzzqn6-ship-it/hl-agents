import { ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../kit/utils.ts";

export function SidebarSection({
  title,
  count,
  action,
  defaultOpen = true,
  children,
  className,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={cn("mb-2", className)}>
      <div className="flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left text-[11.5px] font-medium text-[var(--text-3)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
        >
          <ChevronDown size={10} className={cn("shrink-0 transition", !open && "-rotate-90")} />
          <span className="truncate">{title}</span>
          {typeof count === "number" && count > 0 ? <span className="text-[10.5px] text-[var(--text-3)]">· {count}</span> : null}
        </button>
        {action}
      </div>
      {open ? <div className="mt-0.5 space-y-0.5">{children}</div> : null}
    </section>
  );
}

export function SidebarRow({
  icon,
  title,
  subtitle,
  meta,
  badge,
  active = false,
  onClick,
  ariaLabel,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  badge?: ReactNode;
  active?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      aria-label={ariaLabel}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
        active ? "bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-2))]" : "hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]",
        className,
      )}
    >
      {icon ? <span className="shrink-0">{icon}</span> : null}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-1)]">{title}</span>
          {meta ? <span className="shrink-0 text-[10.5px] text-[var(--text-3)]">{meta}</span> : null}
          {badge}
        </span>
        {subtitle ? <span className="mt-0.5 block truncate text-[11px] leading-4 text-[var(--text-3)]">{subtitle}</span> : null}
      </span>
    </button>
  );
}
