import type { ReactNode } from "react";
import type { SettingsView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Button, Checkbox, FieldLabel, Input, Switch, cn } from "../../ui/kit/index.ts";

export type SettingsUpdateInput = Parameters<typeof api.updateSettings>[0];
export type ModelUpdateInput = NonNullable<SettingsUpdateInput["models"]>[number];
export type SavePatch = (input: SettingsUpdateInput) => Promise<SettingsView>;

export interface SectionProps {
  view: SettingsView;
  saving: boolean;
  onSave: SavePatch;
}

export function Field({
  label,
  hint,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <FieldLabel>{label}</FieldLabel>
      {children}
      {hint ? <p className="mt-1 break-words text-[11.5px] leading-4 text-[var(--text-3)]">{hint}</p> : null}
    </div>
  );
}

export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--danger)]"
    >
      {message}
    </div>
  );
}

export function Notice({
  tone = "warning",
  children,
  className,
}: {
  tone?: "warning" | "info" | "success" | "danger";
  children: ReactNode;
  className?: string;
}) {
  const toneClass = {
    warning:
      "border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)]",
    info: "border-[color-mix(in_srgb,var(--link)_30%,transparent)] bg-[color-mix(in_srgb,var(--link)_10%,transparent)] text-[var(--link)]",
    success:
      "border-[color-mix(in_srgb,var(--success)_30%,transparent)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] text-[var(--success)]",
    danger:
      "border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] text-[var(--danger)]",
  }[tone];
  return (
    <div
      className={cn(
        "min-w-0 break-words rounded-xl border px-3 py-2 text-[11.5px] leading-5",
        toneClass,
        className,
      )}
    >
      {children}
    </div>
  );
}

export function FormActions({
  dirty,
  saving,
  onReset,
  submitLabel,
}: {
  dirty: boolean;
  saving: boolean;
  onReset: () => void;
  submitLabel: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-4 [&_button]:min-h-10 sm:[&_button]:min-h-8">
      <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!dirty || saving}>
        {submitLabel}
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={onReset} disabled={saving || !dirty}>
        重置更改
      </Button>
      {dirty ? (
        <span className="w-full text-[11.5px] text-[var(--warning)] sm:w-auto">有未保存的修改</span>
      ) : (
        <span className="w-full text-[11.5px] text-[var(--text-3)] sm:w-auto">已与服务器同步</span>
      )}
    </div>
  );
}

export function ToggleRow({
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="break-words text-[12.5px] font-medium text-[var(--text-1)]">{label}</div>
        {description ? (
          <p className="mt-0.5 break-words text-[11.5px] leading-4 text-[var(--text-3)]">{description}</p>
        ) : null}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        aria-label={label}
      />
    </div>
  );
}

export function ApiKeyField({
  label,
  value,
  onChange,
  hasSaved,
  clear,
  onClear,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hasSaved: boolean;
  clear: boolean;
  onClear: (clear: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={`${label}（${hasSaved ? "已保存，留空保留" : "未设置"}）`}>
      <Input
        type="password"
        value={value}
        onChange={(event) => {
          const next = event.target.value;
          onChange(next);
          if (next.trim()) onClear(false);
        }}
        placeholder={hasSaved ? "••••••••（留空保持不变）" : "sk-..."}
        autoComplete="new-password"
        disabled={disabled}
      />
      {hasSaved ? (
        <div className="mt-1.5 flex items-start gap-2 text-[11.5px] text-[var(--text-2)]">
          <Checkbox
            checked={clear}
            disabled={disabled || Boolean(value.trim())}
            onCheckedChange={(checked) => {
              const next = checked === true;
              onClear(next);
              if (next) onChange("");
            }}
          />
          <span className="min-w-0 break-words">保存时清除已保存的 Key</span>
        </div>
      ) : null}
    </Field>
  );
}

export function InfoTile({
  label,
  value,
  mono,
  className,
}: {
  label: string;
  value: string;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2", className)}>
      <div className="text-[11.5px] text-[var(--text-3)]">{label}</div>
      <div
        className={cn("mt-0.5 truncate text-[12px] text-[var(--text-1)]", mono && "font-mono")}
        title={value}
      >
        {value}
      </div>
    </div>
  );
}
