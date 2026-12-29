import type { HTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils.ts";

const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-px text-[10.5px] font-medium leading-4",
  {
    variants: {
      tone: {
        neutral: "bg-[var(--surface-3)] text-[var(--text-2)]",
        info: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
        success: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
        warning: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
        danger: "bg-rose-500/12 text-rose-700 dark:text-rose-300",
        brand: "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]",
        outline: "border border-[var(--hairline)] text-[var(--text-2)]",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}
