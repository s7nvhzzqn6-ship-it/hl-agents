/**
 * 新壳基础控件：统一按钮、徽标、卡片与空状态。
 * 只引用语义 token，浅色/深色与强调色切换无需分支。
 */
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
} from "react";

export const FIELD_CLASS =
  "w-full rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[13px] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-emerald-500 disabled:opacity-50";
export const LABEL_CLASS = "mb-1.5 block text-[11.5px] font-medium text-zinc-500";
export const CARD_CLASS = "rounded-xl bg-black/[0.03] p-4";
export const PANEL_CARD_CLASS = "rounded-xl bg-white p-4 ring-1 ring-black/[0.06]";
export const BTN_CLASS =
  "rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40";
export const OUTLINE_BTN_CLASS =
  "rounded-lg border border-black/10 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-50";

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

const BUTTON_BASE =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[var(--radius-md)] font-medium transition-colors duration-[var(--dur-fast)] disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none";

const BUTTON_VARIANT: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--accent)] text-[var(--accent-text)] hover:bg-[var(--accent-hover)] shadow-[var(--shadow-1)]",
  secondary:
    "border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-1)] hover:bg-[var(--surface-2)]",
  ghost: "text-[var(--text-2)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]",
  danger:
    "bg-[var(--danger)] text-white hover:opacity-90",
};

const BUTTON_SIZE: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-[12px]",
  md: "h-8 px-3 text-[12.5px]",
};

export function Button({
  variant = "secondary",
  size = "md",
  className = "",
  children,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <button
      type={type}
      className={`${BUTTON_BASE} ${BUTTON_VARIANT[variant]} ${BUTTON_SIZE[size]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

export function TextInput({
  value,
  onChange,
  className = FIELD_CLASS,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className"> & {
  value?: string | number;
  onChange?: (value: string) => void;
  className?: string;
}) {
  return (
    <input {...props} value={value} onChange={onChange ? (event) => onChange(event.target.value) : undefined} className={className} />
  );
}

export function SelectInput({
  value,
  onChange,
  className = FIELD_CLASS,
  options,
  children,
  ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, "value" | "onChange" | "className" | "children"> & {
  value?: string | number;
  onChange?: (value: string) => void;
  className?: string;
  options?: Array<{ value: string; label: ReactNode; disabled?: boolean }>;
  children?: ReactNode;
}) {
  return (
    <select
      {...props}
      value={value}
      onChange={onChange ? (event) => onChange(event.target.value) : undefined}
      className={className}
    >
      {options
        ? options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))
        : children}
    </select>
  );
}

export function LabeledInput({
  label,
  hint,
  mono = false,
  className = "",
  inputClassName = "",
  value,
  onChange,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className"> & {
  label: ReactNode;
  hint?: ReactNode;
  mono?: boolean;
  className?: string;
  inputClassName?: string;
  value?: string | number;
  onChange?: (value: string) => void;
}) {
  return (
    <label className={"block " + className}>
      <span className="text-[12px] text-zinc-500">{label}</span>
      <TextInput
        {...props}
        value={value}
        onChange={onChange}
        className={
          "mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none " +
          (mono ? "font-mono " : "") +
          inputClassName
        }
      />
      {hint ? <span className="mt-1 block text-[11px] leading-4 text-zinc-400">{hint}</span> : null}
    </label>
  );
}

export function FormField({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <label className={LABEL_CLASS} htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint ? <p className="mt-1 text-[11.5px] leading-4 text-zinc-500">{hint}</p> : null}
    </div>
  );
}

const NOTICE_TONE: Record<"error" | "success" | "info" | "warning", string> = {
  error: "border-rose-200 bg-rose-50 text-rose-700",
  success: "border-emerald-200 bg-emerald-50 text-emerald-700",
  info: "border-sky-200 bg-sky-50 text-sky-700",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
};

export function Notice({
  tone = "error",
  message,
}: {
  tone?: "error" | "success" | "info" | "warning";
  message: ReactNode;
}) {
  if (!message) return null;
  return (
    <div className={`rounded-xl border px-3 py-2 text-[12.5px] ${NOTICE_TONE[tone]}`}>
      {message}
    </div>
  );
}

export function ToggleRow({
  title,
  description,
  checked,
  disabled,
  label,
  onChange,
  align = "start",
  className = "",
}: {
  title: ReactNode;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
  align?: "start" | "center";
  className?: string;
}) {
  return (
    <div
      className={
        "flex justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06] " +
        (align === "center" ? "items-center " : "items-start ") +
        className
      }
    >
      <span className="min-w-0">
        <span className="block text-[12px] font-medium text-zinc-700">{title}</span>
        {description ? (
          <span className="mt-0.5 block text-[11.5px] leading-4 text-zinc-500">{description}</span>
        ) : null}
      </span>
      <Toggle checked={checked} disabled={disabled} label={label} onChange={onChange} />
    </div>
  );
}

export function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-7 w-12 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span className="absolute top-1 h-5 w-5 rounded-full bg-white shadow-sm" />
    </button>
  );
}

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

const BADGE_TONE: Record<BadgeTone, string> = {
  neutral: "bg-[var(--surface-2)] text-[var(--text-2)] border-[var(--hairline)]",
  accent:
    "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_25%,transparent)]",
  success:
    "bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_25%,transparent)]",
  warning:
    "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_25%,transparent)]",
  danger:
    "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_25%,transparent)]",
};

export function Badge({
  tone = "neutral",
  className = "",
  children,
}: {
  tone?: BadgeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 ${BADGE_TONE[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Card({
  className = "",
  children,
  as: Tag = "div",
}: {
  className?: string;
  children: ReactNode;
  as?: "div" | "section" | "article";
}) {
  return (
    <Tag
      className={`rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] ${className}`}
    >
      {children}
    </Tag>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = "",
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] bg-[var(--surface-1)] px-6 py-10 text-center ${className}`}
    >
      {icon ? (
        <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-[var(--radius-lg)] bg-[var(--surface-2)] text-[var(--text-2)]">
          {icon}
        </span>
      ) : null}
      <div className="text-[13.5px] font-semibold text-[var(--text-1)]">{title}</div>
      {description ? (
        <p className="mt-1 max-w-sm text-[12px] leading-5 text-[var(--text-3)]">{description}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; title?: string }>;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)] p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={
              "shrink-0 whitespace-nowrap rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium transition-colors " +
              (active
                ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                : "text-[var(--text-2)] hover:text-[var(--text-1)]")
            }
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** 页面内容容器：统一最大宽度与安全区内边距。 */
export function PageContent({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
      <div
        className={`mx-auto w-full max-w-5xl px-4 pb-[max(24px,env(safe-area-inset-bottom))] pt-5 sm:px-6 sm:pt-6 ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
