import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "./utils.ts";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 必须提供，兼作 aria-label/title */
  label: string;
  tooltip?: string;
  size?: "sm" | "md";
  variant?: "ghost" | "secondary" | "danger";
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, tooltip, size = "md", variant = "ghost", className, type = "button", children, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={tooltip ?? label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50",
        size === "sm" ? "h-7 w-7" : "h-8 w-8",
        "pointer-coarse:h-10 pointer-coarse:w-10",
        variant === "ghost" && "text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]",
        variant === "secondary" &&
          "border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
        variant === "danger" && "text-[var(--danger)] hover:bg-[color-mix(in_srgb,var(--danger)_10%,transparent)]",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
});
