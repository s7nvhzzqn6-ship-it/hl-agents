import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { cn } from "./utils.ts";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:min-h-10",
  {
    variants: {
      variant: {
        primary: "bg-[var(--accent)] text-[var(--accent-text)] hover:bg-[var(--accent-hover)]",
        secondary:
          "border border-[var(--hairline-strong)] bg-[var(--surface-1)] text-[var(--text-1)] hover:bg-[var(--surface-2)]",
        outline:
          "border border-[var(--hairline)] bg-transparent text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
        ghost: "text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]",
        danger: "bg-[var(--danger)] text-white hover:opacity-90",
        "danger-ghost": "text-[var(--danger)] hover:bg-[color-mix(in_srgb,var(--danger)_10%,transparent)]",
        link: "text-[var(--link)] underline-offset-4 hover:underline",
      },
      size: {
        xs: "h-7 px-2 text-[11.5px] pointer-coarse:text-[12.5px]",
        sm: "h-8 px-2.5 text-[12px] pointer-coarse:text-[13px]",
        md: "h-9 px-3.5 text-[12.5px]",
        lg: "h-10 px-4 text-[13.5px]",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "sm",
    },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  loading?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, loading = false, icon, children, disabled, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {loading ? <Loader2 size={13} className="animate-spin" /> : icon}
      {children}
    </button>
  );
});

export { buttonVariants };
