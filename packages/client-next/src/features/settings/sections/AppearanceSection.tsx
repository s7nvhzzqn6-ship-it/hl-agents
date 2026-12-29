import { useEffect, useState, type FormEvent } from "react";
import type { UiFontSize, UiTheme } from "@hl/contracts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FieldLabel,
  Select,
  cn,
} from "../../../ui/kit/index.ts";
import { useThemeStore } from "../../../ui/theme.tsx";
import {
  appearanceDraftFrom,
  appearanceSchema,
  errorMessage,
  type AppearanceDraft,
} from "../schema.ts";
import { Field, FormActions, FormError, type SectionProps } from "../shared.tsx";

type ThemeValue = "light" | "dark";
type AccentValue = "copper" | "teal" | "indigo" | "rose";

const THEME_OPTIONS: Array<{ value: ThemeValue; label: string }> = [
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const ACCENT_OPTIONS: Array<{ value: AccentValue; label: string }> = [
  { value: "copper", label: "铜色" },
  { value: "teal", label: "青绿" },
  { value: "indigo", label: "靛蓝" },
  { value: "rose", label: "玫瑰" },
];

function ThemePreferences() {
  const theme = useThemeStore((state) => state.theme);
  const accent = useThemeStore((state) => state.accent);
  const setTheme = useThemeStore((state) => state.setTheme);
  const setAccent = useThemeStore((state) => state.setAccent);

  const optionClass = (active: boolean): string =>
    cn(
      "rounded-xl border px-3 py-2.5 text-left text-[12.5px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
      active
        ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)]"
        : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
    );

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>本机外观</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            主题与强调色立即生效，并自动保存在当前浏览器的 localStorage 中。
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <FieldLabel>主题</FieldLabel>
          <div className="grid max-w-xs grid-cols-2 gap-2">
            {THEME_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={theme === option.value}
                onClick={() => setTheme(option.value)}
                className={optionClass(theme === option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <FieldLabel>强调色</FieldLabel>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {ACCENT_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={accent === option.value}
                onClick={() => setAccent(option.value)}
                className={optionClass(accent === option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            强调色会影响按钮、链接与选中状态，自动保存在本机。
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

export function AppearanceSection({ view, saving, onSave }: SectionProps) {
  const [draft, setDraft] = useState<AppearanceDraft>(() => appearanceDraftFrom(view));
  const [error, setError] = useState<string | null>(null);
  const setFontSize = useThemeStore((state) => state.setFontSize);

  useEffect(() => {
    setDraft(appearanceDraftFrom(view));
    setError(null);
  }, [view.uiFontSize, view.uiTheme]);

  const dirty = draft.uiFontSize !== view.uiFontSize || draft.uiTheme !== view.uiTheme;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const parsed = appearanceSchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    setError(null);
    try {
      const updated = await onSave(parsed.data);
      setDraft(appearanceDraftFrom(updated));
      setFontSize(updated.uiFontSize);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <div className="space-y-4">
      <ThemePreferences />
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>服务端界面偏好</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                这些偏好保存在宿主设置中，可跨设备同步；本机主题切换不会被覆盖。
              </p>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="界面字号" hint="标准 / 较大 / 特大。">
              <Select
                value={draft.uiFontSize}
                disabled={saving}
                onChange={(event) => {
                  const next = event.target.value as UiFontSize;
                  setDraft({ ...draft, uiFontSize: next });
                  // 选择即预览并记到本机，点保存后再写入服务端设置。
                  setFontSize(next);
                }}
              >
                <option value="sm">标准</option>
                <option value="md">较大</option>
                <option value="lg">特大</option>
              </Select>
            </Field>
            <Field label="默认界面主题" hint="服务端保存的默认值；本机主题可在上方即时切换。">
              <Select
                value={draft.uiTheme}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, uiTheme: event.target.value as UiTheme })}
              >
                <option value="light">浅色</option>
                <option value="dark">深色</option>
                <option value="system">跟随系统</option>
              </Select>
            </Field>
          </CardContent>
        </Card>
        <FormError message={error} />
        <FormActions
          dirty={dirty}
          saving={saving}
          submitLabel="保存外观设置"
          onReset={() => {
            setDraft(appearanceDraftFrom(view));
            setError(null);
          }}
        />
      </form>
    </div>
  );
}
