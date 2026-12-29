import { forwardRef, type InputHTMLAttributes, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./utils.ts";

const fieldClass =
  "w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-3 text-[13px] text-[var(--text-1)] placeholder:text-[var(--text-3)] transition focus:border-[var(--focus)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--focus)_18%,transparent)] disabled:cursor-not-allowed disabled:opacity-55";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return <input ref={ref} className={cn(fieldClass, "h-9", className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...props },
  ref,
) {
  return <textarea ref={ref} className={cn(fieldClass, "min-h-20 resize-y py-2 leading-5", className)} {...props} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...props },
  ref,
) {
  return <select ref={ref} className={cn(fieldClass, "h-9 pr-8", className)} {...props} />;
});

export function FieldLabel({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn("mb-1 block text-[12px] font-medium text-[var(--text-2)]", className)} {...props} />;
}
