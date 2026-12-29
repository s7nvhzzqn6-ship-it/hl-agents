import { useEffect, useState, type FormEvent } from "react";
import type {
  AvatarSize,
  DesktopPreferences,
  DesktopPreferencesPatch,
  UiFontSize,
  UiTheme,
} from "@hl/contracts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FieldLabel,
  Select,
  Switch,
  cn,
} from "../../../ui/kit/index.ts";
import { useThemeStore } from "../../../ui/theme.tsx";
import { desktopBridge } from "../../platform/index.ts";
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

function DesktopAvatarPreferencesCard() {
  const preferencesApi = desktopBridge()?.preferences;
  const [prefs, setPrefs] = useState<DesktopPreferences | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!preferencesApi) return undefined;
    let alive = true;
    void preferencesApi
      .get()
      .then((result) => {
        if (alive && result.ok && result.preferences) setPrefs(result.preferences);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [preferencesApi]);

  if (!preferencesApi) return null;

  const update = async (patch: DesktopPreferencesPatch): Promise<void> => {
    setBusy(Object.keys(patch)[0] ?? "avatar");
    setError(null);
    try {
      const result = await preferencesApi.update(patch);
      if (result.ok && result.preferences) setPrefs(result.preferences);
      else setError(result.message ?? "保存桌面形象设置失败");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const sizeOptions: Array<{ value: AvatarSize; label: string }> = [
    { value: "sm", label: "小" },
    { value: "md", label: "中" },
    { value: "lg", label: "大" },
  ];

  return (
    <Card data-testid="desktop-avatar-settings">
      <CardHeader>
        <div>
          <CardTitle>桌面形象「悦悦」</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            透明置顶桌宠窗口：点击或托盘让悦悦说话，拖动移动位置。当前使用占位立绘，后续替换为正式 2.5D 形象。
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!prefs ? (
          <div className="text-[12px] text-[var(--text-3)]">正在读取桌面形象设置…</div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-[var(--text-1)]">在桌面显示悦悦</div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  关闭后仅保留托盘入口，可用 Ctrl+Shift+Y 或托盘重新显示。
                </div>
              </div>
              <Switch
                checked={prefs.avatarEnabled}
                disabled={busy !== null}
                onCheckedChange={(checked) => void update({ avatarEnabled: checked })}
                aria-label="在桌面显示悦悦"
              />
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">始终置顶</div>
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--text-3)]">显示在其他窗口上方</div>
                </div>
                <Switch
                  checked={prefs.avatarAlwaysOnTop}
                  disabled={busy !== null || !prefs.avatarEnabled}
                  onCheckedChange={(checked) => void update({ avatarAlwaysOnTop: checked })}
                  aria-label="悦悦始终置顶"
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">锁定鼠标穿透</div>
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--text-3)]">
                    完全穿透鼠标，需托盘或 Ctrl+Shift+Y 恢复
                  </div>
                </div>
                <Switch
                  checked={prefs.avatarClickThrough}
                  disabled={busy !== null || !prefs.avatarEnabled}
                  onCheckedChange={(checked) => void update({ avatarClickThrough: checked })}
                  aria-label="锁定鼠标穿透"
                />
              </div>
            </div>

            <div>
              <FieldLabel>桌面形象大小</FieldLabel>
              <div className="grid max-w-xs grid-cols-3 gap-2">
                {sizeOptions.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    disabled={busy !== null || !prefs.avatarEnabled}
                    aria-pressed={prefs.avatarSize === option.value}
                    onClick={() => void update({ avatarSize: option.value })}
                    className={cn(
                      "rounded-xl border px-3 py-2 text-[12.5px] font-medium transition disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                      prefs.avatarSize === option.value
                        ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--text-1)]"
                        : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {error ? (
              <p role="alert" className="text-[11.5px] leading-4 text-[var(--danger)]">
                {error}
              </p>
            ) : null}
          </>
        )}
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
      <DesktopAvatarPreferencesCard />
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
