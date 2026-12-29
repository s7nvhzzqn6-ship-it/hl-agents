import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_VOICE_SETTINGS,
  MODEL_PROVIDER_PRESETS,
  type RealtimeVoiceProtocol,
  type RuntimeSettingsPatch,
  type RuntimeSettingsView,
  type SettingsView,
  type UiFontSize,
  type UiTheme,
  type VoiceAudioFormat,
  type VoiceCallEngine,
  type VoiceSettingsPatch,
  type VoiceSettingsView,
  type VoiceSttMode,
  type VoiceTurnDetection,
  type WorkspaceEnvironment,
} from "@hl/contracts";
import { Download, LogOut, Upload } from "lucide-react";
import { z } from "zod";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { useThemeStore } from "../../ui/theme.tsx";

const SETTINGS_KEY = ["settings"] as const;
type SettingsUpdateInput = Parameters<typeof api.updateSettings>[0];
type SavePatch = (input: SettingsUpdateInput) => Promise<SettingsView>;

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function parseNumber(raw: string): number {
  const trimmed = raw.trim();
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

function minutesFromMs(ms: number): string {
  return String(Math.round((ms / 60_000) * 100) / 100);
}

function providerLabel(provider: string): string {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider)?.label ?? provider;
}

function nativeEnvLabel(platform?: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return "本机";
}

function workspaceEnvLabel(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端目录 · SSH";
  return env === "wsl" ? "WSL · Linux" : nativeEnvLabel(platform);
}

function workspaceEnvOptions(view: SettingsView): Array<{ env: WorkspaceEnvironment; label: string }> {
  const options: Array<{ env: WorkspaceEnvironment; label: string }> = [
    { env: "windows", label: nativeEnvLabel(view.hostPlatform) },
  ];
  if (view.hostPlatform === "win32" && view.wslSupported) {
    options.push({ env: "wsl", label: "WSL · Linux" });
  }
  if (view.remoteSupported !== false) {
    options.push({ env: "remote", label: "远端目录 · SSH" });
  }
  return options;
}

function workspacePathPlaceholder(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "wsl" || env === "remote") return "/home/you";
  if (platform === "darwin") return "/Users/you";
  if (platform === "linux") return "/home/you";
  if (platform === "win32") return "D:\\path\\to\\workspace";
  return "/path/to/workspace";
}

function workspaceEnvHint(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "填写远端服务器上的绝对路径；文件与命令通过 SSH 执行。";
  if (env === "wsl") return "填写 WSL 中的 Linux 绝对路径；命令在 WSL Linux 环境执行。";
  if (platform === "darwin") return "填写 macOS 绝对路径；命令直接在本机执行。";
  if (platform === "linux") return "填写 Linux 绝对路径；命令直接在本机执行。";
  if (platform === "win32") return "填写 Windows 绝对路径；命令使用 Git Bash 执行。";
  return "填写宿主机上的绝对路径，命令在本机执行。";
}

function Field({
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
    <div className={className}>
      <FieldLabel>{label}</FieldLabel>
      {children}
      {hint ? <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">{hint}</p> : null}
    </div>
  );
}

function FormError({ message }: { message: string | null }) {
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

function FormActions({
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
    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-4">
      <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!dirty || saving}>
        {submitLabel}
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={onReset} disabled={saving || !dirty}>
        重置更改
      </Button>
      {dirty ? (
        <span className="text-[11.5px] text-[var(--warning)]">有未保存的修改</span>
      ) : (
        <span className="text-[11.5px] text-[var(--text-3)]">已与服务器同步</span>
      )}
    </div>
  );
}

function ToggleRow({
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
      <div className="min-w-0">
        <div className="text-[12.5px] font-medium text-[var(--text-1)]">{label}</div>
        {description ? (
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">{description}</p>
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

function ApiKeyField({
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
        <div className="mt-1.5 flex items-center gap-2 text-[11.5px] text-[var(--text-2)]">
          <Checkbox
            checked={clear}
            disabled={disabled || Boolean(value.trim())}
            onCheckedChange={(checked) => {
              const next = checked === true;
              onClear(next);
              if (next) onChange("");
            }}
          />
          <span>保存时清除已保存的 Key</span>
        </div>
      ) : null}
    </Field>
  );
}

/* -------------------------------------------------------------------------- */
/* 概览 / 通用默认值                                                           */
/* -------------------------------------------------------------------------- */

type GeneralProps = { view: SettingsView; saving: boolean; onSave: SavePatch };

type GeneralDraft = {
  hostName: string;
  maxSteps: string;
  maxToolCalls: string;
  defaultWorkspace: string;
  defaultWorkspaceEnv: WorkspaceEnvironment;
};

const generalSchema = z.object({
  hostName: z.string().trim().min(1, "主机名称不能为空").max(40, "主机名称最多 40 个字符"),
  maxSteps: z
    .number()
    .int("最多 AI 轮数必须是整数")
    .min(1, "最多 AI 轮数范围为 1–999")
    .max(999, "最多 AI 轮数范围为 1–999"),
  maxToolCalls: z
    .number()
    .int("最多操作步数必须是整数")
    .min(0, "最多操作步数范围为 0–999")
    .max(999, "最多操作步数范围为 0–999"),
  defaultWorkspace: z.string(),
  defaultWorkspaceEnv: z.enum(["windows", "wsl", "remote"]),
});

function generalDraftFrom(view: SettingsView): GeneralDraft {
  return {
    hostName: view.hostName,
    maxSteps: String(view.maxSteps),
    maxToolCalls: String(view.maxToolCalls),
    defaultWorkspace: view.defaultWorkspace,
    defaultWorkspaceEnv: view.defaultWorkspaceEnv,
  };
}

function GeneralForm({ view, saving, onSave }: GeneralProps) {
  const [draft, setDraft] = useState<GeneralDraft>(() => generalDraftFrom(view));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(generalDraftFrom(view));
    setError(null);
  }, [
    view.hostName,
    view.maxSteps,
    view.maxToolCalls,
    view.defaultWorkspace,
    view.defaultWorkspaceEnv,
  ]);

  const dirty =
    draft.hostName !== view.hostName ||
    draft.maxSteps.trim() !== String(view.maxSteps) ||
    draft.maxToolCalls.trim() !== String(view.maxToolCalls) ||
    draft.defaultWorkspace !== view.defaultWorkspace ||
    draft.defaultWorkspaceEnv !== view.defaultWorkspaceEnv;

  const envOptions = workspaceEnvOptions(view);
  if (!envOptions.some((option) => option.env === draft.defaultWorkspaceEnv)) {
    envOptions.push({
      env: draft.defaultWorkspaceEnv,
      label: workspaceEnvLabel(draft.defaultWorkspaceEnv, view.hostPlatform),
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const maxSteps = parseNumber(draft.maxSteps);
    const maxToolCalls = parseNumber(draft.maxToolCalls);
    if (!Number.isFinite(maxSteps) || !Number.isFinite(maxToolCalls)) {
      setError("步数与工具上限必须是数字");
      return;
    }
    const parsed = generalSchema.safeParse({
      hostName: draft.hostName,
      maxSteps,
      maxToolCalls,
      defaultWorkspace: draft.defaultWorkspace,
      defaultWorkspaceEnv: draft.defaultWorkspaceEnv,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    setError(null);
    try {
      const updated = await onSave({
        hostName: parsed.data.hostName,
        defaultMaxSteps: parsed.data.maxSteps,
        defaultMaxToolCalls: parsed.data.maxToolCalls,
        defaultWorkspace: parsed.data.defaultWorkspace.trim(),
        defaultWorkspaceEnv: parsed.data.defaultWorkspaceEnv,
      });
      setDraft(generalDraftFrom(updated));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>主机与工作区</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              主机名称会显示在 API 元信息中；工作区设置用于新创建的 Bot。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="主机名称" hint="最多 40 个字符。">
            <Input
              value={draft.hostName}
              maxLength={40}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, hostName: event.target.value })}
            />
          </Field>
          <Field label="默认工作区环境" hint={workspaceEnvHint(draft.defaultWorkspaceEnv, view.hostPlatform)}>
            <Select
              value={draft.defaultWorkspaceEnv}
              disabled={saving || envOptions.length <= 1}
              onChange={(event) =>
                setDraft({ ...draft, defaultWorkspaceEnv: event.target.value as WorkspaceEnvironment })
              }
            >
              {envOptions.map((option) => (
                <option key={option.env} value={option.env}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="默认工作目录"
            hint="新 Bot 的初始目录，可留空使用默认值。"
            className="sm:col-span-2"
          >
            <Input
              value={draft.defaultWorkspace}
              spellCheck={false}
              disabled={saving}
              placeholder={workspacePathPlaceholder(draft.defaultWorkspaceEnv, view.hostPlatform)}
              onChange={(event) => setDraft({ ...draft, defaultWorkspace: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>运行默认值</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              新 Bot 会继承这些上限；已有 Bot 可在各自配置里调整。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="最多 AI 轮数" hint="1–999 的整数。">
            <Input
              type="number"
              min={1}
              max={999}
              value={draft.maxSteps}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, maxSteps: event.target.value })}
            />
          </Field>
          <Field label="最多操作步数" hint="0–999 的整数。">
            <Input
              type="number"
              min={0}
              max={999}
              value={draft.maxToolCalls}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, maxToolCalls: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-[11.5px] leading-5 text-[var(--text-3)]">
        宿主平台：{nativeEnvLabel(view.hostPlatform)} · 上下文策略：自动摘要
        {view.wslSupported ? " · 支持 WSL" : ""}
      </div>

      <FormError message={error} />
      <FormActions
        dirty={dirty}
        saving={saving}
        submitLabel="保存通用设置"
        onReset={() => {
          setDraft(generalDraftFrom(view));
          setError(null);
        }}
      />
    </form>
  );
}

/* -------------------------------------------------------------------------- */
/* 外观                                                                        */
/* -------------------------------------------------------------------------- */

type AccentValue = "copper" | "teal" | "indigo" | "rose";
type ThemeValue = "light" | "dark";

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

type AppearanceDraft = { uiFontSize: UiFontSize; uiTheme: UiTheme };

const appearanceSchema = z.object({
  uiFontSize: z.enum(["sm", "md", "lg"]),
  uiTheme: z.enum(["light", "dark", "system"]),
});

function appearanceDraftFrom(view: SettingsView): AppearanceDraft {
  return { uiFontSize: view.uiFontSize, uiTheme: view.uiTheme };
}

function AppearanceForm({ view, saving, onSave }: GeneralProps) {
  const [draft, setDraft] = useState<AppearanceDraft>(() => appearanceDraftFrom(view));
  const [error, setError] = useState<string | null>(null);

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
                onChange={(event) =>
                  setDraft({ ...draft, uiFontSize: event.target.value as UiFontSize })
                }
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

/* -------------------------------------------------------------------------- */
/* 模型与系统                                                                  */
/* -------------------------------------------------------------------------- */

type ModelsDraft = { model: string; fallbackModel: string; fastModel: string };

const modelsSchema = z.object({
  model: z.string().min(1, "请选择默认模型"),
  fallbackModel: z.string(),
  fastModel: z.string(),
});

function modelsDraftFrom(view: SettingsView): ModelsDraft {
  return { model: view.model, fallbackModel: view.fallbackModel, fastModel: view.fastModel };
}

function ModelsForm({ view, saving, onSave }: GeneralProps) {
  const [draft, setDraft] = useState<ModelsDraft>(() => modelsDraftFrom(view));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(modelsDraftFrom(view));
    setError(null);
  }, [view.model, view.fallbackModel, view.fastModel]);

  const dirty =
    draft.model !== view.model ||
    draft.fallbackModel !== view.fallbackModel ||
    draft.fastModel !== view.fastModel;

  const modelOptions = view.models.map((entry) => ({
    name: entry.name,
    label: `${entry.name} · ${entry.model}`,
  }));
  if (draft.model && !modelOptions.some((option) => option.name === draft.model)) {
    modelOptions.push({ name: draft.model, label: draft.model });
  }
  const fallbackOptions = view.models.filter((entry) => entry.name !== draft.model);
  if (
    draft.fallbackModel &&
    !fallbackOptions.some((entry) => entry.name === draft.fallbackModel)
  ) {
    fallbackOptions.push({
      name: draft.fallbackModel,
      provider: view.models[0]?.provider ?? "deepseek",
      model: "",
      baseUrl: "",
      hasApiKey: false,
      supportsImages: false,
    });
  }
  const fastOptions = view.models.map((entry) => ({
    name: entry.name,
    label: `${entry.name} · ${entry.model}`,
  }));
  if (draft.fastModel && !fastOptions.some((option) => option.name === draft.fastModel)) {
    fastOptions.push({ name: draft.fastModel, label: draft.fastModel });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const parsed = modelsSchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    setError(null);
    try {
      const updated = await onSave(parsed.data);
      setDraft(modelsDraftFrom(updated));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>默认模型与备用模型</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                主模型请求失败且尚未输出内容时可自动切换备用模型；快模型用于目标定位、检查点等快判断。
              </p>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-3">
            <Field label="默认模型">
              <Select
                value={draft.model}
                disabled={saving || modelOptions.length === 0}
                onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              >
                {modelOptions.length === 0 ? <option value="">暂无模型</option> : null}
                {modelOptions.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="备用模型" hint="留空表示不启用降级。">
              <Select
                value={draft.fallbackModel}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, fallbackModel: event.target.value })}
              >
                <option value="">不启用（单模型）</option>
                {fallbackOptions.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.model ? `${entry.name} · ${entry.model}` : entry.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="快模型" hint="留空表示复用当前模型并关闭思考。">
              <Select
                value={draft.fastModel}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, fastModel: event.target.value })}
              >
                <option value="">复用当前模型</option>
                {fastOptions.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
          </CardContent>
        </Card>
        <FormError message={error} />
        <FormActions
          dirty={dirty}
          saving={saving}
          submitLabel="保存模型选择"
          onReset={() => {
            setDraft(modelsDraftFrom(view));
            setError(null);
          }}
        />
      </form>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>模型池</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              {view.models.length} 个模型 · 默认 {view.model || "未设置"}
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {view.models.length === 0 ? (
            <EmptyState title="暂无模型" description="请先在宿主配置中添加模型条目。" />
          ) : (
            view.models.map((entry) => (
              <div
                key={entry.name}
                className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                    {entry.name}
                  </span>
                  {entry.name === view.model ? <Badge tone="brand">默认</Badge> : null}
                  {entry.name === view.fallbackModel ? <Badge tone="info">备用</Badge> : null}
                  {entry.name === view.fastModel ? <Badge tone="success">快模型</Badge> : null}
                  <Badge tone="neutral">{providerLabel(entry.provider)}</Badge>
                  {entry.hasApiKey ? <Badge tone="success">密钥已配置</Badge> : null}
                </div>
                <div className="mt-1 truncate font-mono text-[11.5px] text-[var(--text-3)]">
                  {entry.model} · {entry.baseUrl}
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

type RuntimeDraft = {
  bashEnabled: boolean;
  wslDistro: string;
  wslKeepAlive: boolean;
  bashPath: string;
  ocrEnabled: boolean;
  ocrPython: string;
  headlessBrowser: boolean;
  headlessBrowserProfile: string;
  searchBaseUrl: string;
  searchAllowPrivate: boolean;
  embeddingEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingModel: string;
  selfImprovementEnabled: boolean;
  intervalMinutes: string;
  turnRetention: string;
};

const runtimeSchema = z.object({
  intervalMinutes: z
    .number()
    .min(0.1, "自进化扫描间隔需在 0.1–1440 分钟之间")
    .max(1440, "自进化扫描间隔需在 0.1–1440 分钟之间"),
  turnRetention: z
    .number()
    .int("历史保留轮数必须是整数")
    .min(20, "历史保留轮数范围为 20–500")
    .max(500, "历史保留轮数范围为 20–500"),
});

function runtimeDraftFrom(runtime: RuntimeSettingsView): RuntimeDraft {
  return {
    bashEnabled: runtime.bashEnabled,
    wslDistro: runtime.wslDistro,
    wslKeepAlive: runtime.wslKeepAlive,
    bashPath: runtime.bashPath,
    ocrEnabled: runtime.ocrEnabled,
    ocrPython: runtime.ocrPython,
    headlessBrowser: runtime.headlessBrowser,
    headlessBrowserProfile: runtime.headlessBrowserProfile,
    searchBaseUrl: runtime.searchBaseUrl,
    searchAllowPrivate: runtime.searchAllowPrivate,
    embeddingEnabled: runtime.embeddingEnabled,
    embeddingBaseUrl: runtime.embeddingBaseUrl,
    embeddingModel: runtime.embeddingModel,
    selfImprovementEnabled: runtime.selfImprovementEnabled,
    intervalMinutes: minutesFromMs(runtime.selfImprovementIntervalMs),
    turnRetention: String(runtime.turnRetention),
  };
}

function RuntimeForm({ view, saving, onSave }: GeneralProps) {
  const [draft, setDraft] = useState<RuntimeDraft>(() => runtimeDraftFrom(view.runtime));
  const [embeddingKey, setEmbeddingKey] = useState("");
  const [clearEmbeddingKey, setClearEmbeddingKey] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const server = runtimeDraftFrom(view.runtime);
  const serverSignature = JSON.stringify({
    server,
    hasEmbeddingApiKey: view.runtime.hasEmbeddingApiKey,
    bashAvailable: view.runtime.bashAvailable,
  });

  useEffect(() => {
    setDraft(runtimeDraftFrom(view.runtime));
    setEmbeddingKey("");
    setClearEmbeddingKey(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSignature]);

  const dirty =
    JSON.stringify(draft) !== JSON.stringify(server) ||
    Boolean(embeddingKey.trim()) ||
    clearEmbeddingKey;

  function update<K extends keyof RuntimeDraft>(key: K, value: RuntimeDraft[K]): void {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const intervalMinutes = parseNumber(draft.intervalMinutes);
    const turnRetention = parseNumber(draft.turnRetention);
    if (!Number.isFinite(intervalMinutes) || !Number.isFinite(turnRetention)) {
      setError("扫描间隔与历史保留轮数必须是数字");
      return;
    }
    const parsed = runtimeSchema.safeParse({ intervalMinutes, turnRetention });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    const trimmedKey = embeddingKey.trim();
    const runtime: RuntimeSettingsPatch = {
      bashEnabled: draft.bashEnabled,
      wslDistro: draft.wslDistro.trim(),
      wslKeepAlive: draft.wslKeepAlive,
      bashPath: draft.bashPath.trim(),
      ocrEnabled: draft.ocrEnabled,
      ocrPython: draft.ocrPython.trim(),
      headlessBrowser: draft.headlessBrowser,
      headlessBrowserProfile: draft.headlessBrowserProfile.trim(),
      searchBaseUrl: draft.searchBaseUrl.trim(),
      searchAllowPrivate: draft.searchAllowPrivate,
      embeddingEnabled: draft.embeddingEnabled,
      embeddingBaseUrl: draft.embeddingBaseUrl.trim(),
      embeddingModel: draft.embeddingModel.trim(),
      selfImprovementEnabled: draft.selfImprovementEnabled,
      selfImprovementIntervalMs: Math.max(
        5_000,
        Math.min(86_400_000, Math.round(parsed.data.intervalMinutes * 60_000)),
      ),
      turnRetention: parsed.data.turnRetention,
      ...(trimmedKey
        ? { embeddingApiKey: trimmedKey }
        : clearEmbeddingKey
          ? { embeddingApiKey: null }
          : {}),
    };
    setError(null);
    try {
      const updated = await onSave({ runtime });
      setDraft(runtimeDraftFrom(updated.runtime));
      setEmbeddingKey("");
      setClearEmbeddingKey(false);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>终端与本地识别</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              bash/WSL 与 OCR 均在宿主本机运行；未检测到 bash 时启用后仍需安装并重启宿主。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {!view.runtime.bashAvailable ? (
            <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[11.5px] leading-5 text-[var(--warning)]">
              当前宿主启动时未检测到可用的 bash（Windows 需安装 Git Bash）。
            </div>
          ) : null}
          <ToggleRow
            label="启用 bash 工具"
            description="关闭后不向 Bot 注册 bash 工具。"
            checked={draft.bashEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("bashEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Git Bash 路径" hint="留空自动探测。">
              <Input
                value={draft.bashPath}
                disabled={saving}
                spellCheck={false}
                placeholder="C:\\Program Files\\Git\\bin\\bash.exe"
                onChange={(event) => update("bashPath", event.target.value)}
              />
            </Field>
            {view.hostPlatform === "win32" ? (
              <Field label="WSL 发行版" hint="留空使用系统默认发行版。">
                <Input
                  value={draft.wslDistro}
                  disabled={saving}
                  spellCheck={false}
                  placeholder="Ubuntu"
                  onChange={(event) => update("wslDistro", event.target.value)}
                />
              </Field>
            ) : null}
          </div>
          {view.hostPlatform === "win32" ? (
            <ToggleRow
              label="保持 WSL 常驻"
              description="减少首次访问 WSL 的冷启动延迟。"
              checked={draft.wslKeepAlive}
              disabled={saving}
              onCheckedChange={(checked) => update("wslKeepAlive", checked)}
            />
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="本地 OCR">
              <div className="pt-1">
                <Switch
                  checked={draft.ocrEnabled}
                  disabled={saving}
                  onCheckedChange={(checked) => update("ocrEnabled", checked)}
                  aria-label="启用本地 OCR"
                />
              </div>
            </Field>
            <Field label="OCR Python 路径" hint="留空自动探测。">
              <Input
                value={draft.ocrPython}
                disabled={saving}
                spellCheck={false}
                onChange={(event) => update("ocrPython", event.target.value)}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>无头浏览器</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              供 Web 端和外部程序使用 browser_* 工具；需安装 Playwright Chromium，重启宿主后生效。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ToggleRow
            label="启用无头浏览器运行时"
            checked={draft.headlessBrowser}
            disabled={saving}
            onCheckedChange={(checked) => update("headlessBrowser", checked)}
          />
          <Field label="持久化 profile 目录" hint="留空使用临时目录。">
            <Input
              value={draft.headlessBrowserProfile}
              disabled={saving}
              spellCheck={false}
              placeholder="留空使用临时目录"
              onChange={(event) => update("headlessBrowserProfile", event.target.value)}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>网页搜索与向量检索</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              自定义 SearXNG 兼容搜索端点；向量检索不可用时自动回落到关键词检索。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="自定义搜索端点" hint="留空使用内置搜索。">
              <Input
                value={draft.searchBaseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://searx.example.com"
                onChange={(event) => update("searchBaseUrl", event.target.value)}
              />
            </Field>
            <Field label="允许内网搜索端点" hint="仅对上方自定义端点生效。">
              <div className="pt-1">
                <Switch
                  checked={draft.searchAllowPrivate}
                  disabled={saving}
                  onCheckedChange={(checked) => update("searchAllowPrivate", checked)}
                  aria-label="允许内网搜索端点"
                />
              </div>
            </Field>
          </div>
          <ToggleRow
            label="启用知识库向量检索"
            description="OpenAI 兼容 embeddings；重启宿主后生效。"
            checked={draft.embeddingEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("embeddingEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Embeddings 接口地址" hint="留空跟随默认模型供应商。">
              <Input
                value={draft.embeddingBaseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => update("embeddingBaseUrl", event.target.value)}
              />
            </Field>
            <Field label="Embeddings 模型" hint="留空默认 text-embedding-3-small。">
              <Input
                value={draft.embeddingModel}
                disabled={saving}
                spellCheck={false}
                placeholder="text-embedding-3-small"
                onChange={(event) => update("embeddingModel", event.target.value)}
              />
            </Field>
            <ApiKeyField
              label="Embeddings API Key"
              value={embeddingKey}
              onChange={setEmbeddingKey}
              hasSaved={view.runtime.hasEmbeddingApiKey}
              clear={clearEmbeddingKey}
              onClear={setClearEmbeddingKey}
              disabled={saving}
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>后台任务与历史</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              后台自进化会定期扫描失败与纠正记录；历史保留轮数控制 conversation.json 中保留的完整轮数。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ToggleRow
            label="启用后台自进化"
            description="保存后立即重排定时器。"
            checked={draft.selfImprovementEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("selfImprovementEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="自进化扫描间隔（分钟）" hint="0.1–1440 分钟。">
              <Input
                type="number"
                min={0.1}
                max={1440}
                step={0.1}
                value={draft.intervalMinutes}
                disabled={saving}
                onChange={(event) => update("intervalMinutes", event.target.value)}
              />
            </Field>
            <Field label="历史保留轮数" hint="20–500 的整数，默认 100。">
              <Input
                type="number"
                min={20}
                max={500}
                step={1}
                value={draft.turnRetention}
                disabled={saving}
                onChange={(event) => update("turnRetention", event.target.value)}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <FormError message={error} />
      <FormActions
        dirty={dirty}
        saving={saving}
        submitLabel="保存系统配置"
        onReset={() => {
          setDraft(runtimeDraftFrom(view.runtime));
          setEmbeddingKey("");
          setClearEmbeddingKey(false);
          setError(null);
        }}
      />
    </form>
  );
}

/* -------------------------------------------------------------------------- */
/* 语音                                                                        */
/* -------------------------------------------------------------------------- */

function normalizeVoice(view: VoiceSettingsView | undefined): VoiceSettingsView {
  const defaults = DEFAULT_VOICE_SETTINGS;
  if (!view) {
    return {
      engine: defaults.engine,
      language: defaults.language,
      vad: { ...defaults.vad },
      stt: { ...defaults.stt, hasApiKey: false, ready: false },
      tts: { ...defaults.tts, hasApiKey: false, ready: false },
      realtime: { ...defaults.realtime, hasApiKey: false, ready: false },
    };
  }
  return {
    engine: view.engine ?? defaults.engine,
    language: view.language ?? defaults.language,
    vad: { ...defaults.vad, ...(view.vad ?? {}) },
    stt: {
      ...defaults.stt,
      ...(view.stt ?? {}),
      hasApiKey: view.stt?.hasApiKey ?? false,
      ready: view.stt?.ready ?? false,
    },
    tts: {
      ...defaults.tts,
      ...(view.tts ?? {}),
      hasApiKey: view.tts?.hasApiKey ?? false,
      ready: view.tts?.ready ?? false,
    },
    realtime: {
      ...defaults.realtime,
      ...(view.realtime ?? {}),
      hasApiKey: view.realtime?.hasApiKey ?? false,
      ready: view.realtime?.ready ?? false,
    },
  };
}

type VoiceDraft = {
  engine: VoiceCallEngine;
  language: string;
  vad: { sensitivity: string; silenceMs: string; minSpeechMs: string };
  stt: {
    mode: VoiceSttMode;
    baseUrl: string;
    model: string;
    language: string;
    path: string;
    wsUrl: string;
  };
  tts: {
    baseUrl: string;
    model: string;
    voice: string;
    speed: string;
    format: VoiceAudioFormat;
    stream: boolean;
    sampleRate: string;
    path: string;
  };
  realtime: {
    protocol: RealtimeVoiceProtocol;
    baseUrl: string;
    model: string;
    voice: string;
    turnDetection: VoiceTurnDetection;
    silenceDurationMs: string;
    inputSampleRate: string;
    outputSampleRate: string;
    wsPath: string;
    delegateEnabled: boolean;
  };
};

const voiceSchema = z.object({
  sensitivity: z
    .number()
    .min(0, "灵敏度范围为 0–1")
    .max(1, "灵敏度范围为 0–1"),
  silenceMs: z
    .number()
    .int("静音端点时长必须是整数")
    .min(200, "静音端点时长范围为 200–3000 ms")
    .max(3000, "静音端点时长范围为 200–3000 ms"),
  minSpeechMs: z
    .number()
    .int("最短语音时长必须是整数")
    .min(80, "最短语音时长范围为 80–1500 ms")
    .max(1500, "最短语音时长范围为 80–1500 ms"),
  speed: z
    .number()
    .min(0.25, "语速范围为 0.25–4.0")
    .max(4, "语速范围为 0.25–4.0"),
  sampleRate: z
    .number()
    .int("PCM 采样率必须是整数")
    .min(8000, "PCM 采样率范围为 8000–48000 Hz")
    .max(48000, "PCM 采样率范围为 8000–48000 Hz")
    .optional(),
  silenceDurationMs: z
    .number()
    .int("静音端点时长必须是整数")
    .min(150, "实时静音端点时长范围为 150–3000 ms")
    .max(3000, "实时静音端点时长范围为 150–3000 ms"),
  inputSampleRate: z
    .number()
    .int("输入采样率必须是整数")
    .min(8000, "采样率范围为 8000–48000 Hz")
    .max(48000, "采样率范围为 8000–48000 Hz"),
  outputSampleRate: z
    .number()
    .int("输出采样率必须是整数")
    .min(8000, "采样率范围为 8000–48000 Hz")
    .max(48000, "采样率范围为 8000–48000 Hz"),
});

function voiceDraftFrom(view: VoiceSettingsView): VoiceDraft {
  return {
    engine: view.engine,
    language: view.language,
    vad: {
      sensitivity: String(view.vad.sensitivity),
      silenceMs: String(view.vad.silenceMs),
      minSpeechMs: String(view.vad.minSpeechMs),
    },
    stt: {
      mode: view.stt.mode,
      baseUrl: view.stt.baseUrl,
      model: view.stt.model,
      language: view.stt.language ?? "",
      path: view.stt.path ?? "",
      wsUrl: view.stt.wsUrl ?? "",
    },
    tts: {
      baseUrl: view.tts.baseUrl,
      model: view.tts.model,
      voice: view.tts.voice,
      speed: String(view.tts.speed),
      format: view.tts.format,
      stream: view.tts.stream,
      sampleRate: view.tts.sampleRate !== undefined ? String(view.tts.sampleRate) : "",
      path: view.tts.path ?? "",
    },
    realtime: {
      protocol: view.realtime.protocol,
      baseUrl: view.realtime.baseUrl,
      model: view.realtime.model,
      voice: view.realtime.voice,
      turnDetection: view.realtime.turnDetection,
      silenceDurationMs: String(view.realtime.silenceDurationMs),
      inputSampleRate: String(view.realtime.inputSampleRate),
      outputSampleRate: String(view.realtime.outputSampleRate),
      wsPath: view.realtime.wsPath ?? "",
      delegateEnabled: view.realtime.delegateEnabled,
    },
  };
}

function VoiceStatusBadge({ ready, hasKey }: { ready: boolean; hasKey: boolean }) {
  return (
    <Badge tone={ready ? "success" : hasKey ? "warning" : "neutral"}>
      {ready ? "已就绪" : hasKey ? "待补全" : "未配置"}
    </Badge>
  );
}

function VoiceForm({ view, saving, onSave }: GeneralProps) {
  const voice = normalizeVoice(view.voice);
  const serverDraft = voiceDraftFrom(voice);
  const serverSignature = JSON.stringify({
    serverDraft,
    status: [
      voice.stt.hasApiKey,
      voice.tts.hasApiKey,
      voice.realtime.hasApiKey,
      voice.stt.ready,
      voice.tts.ready,
      voice.realtime.ready,
    ],
  });

  const [draft, setDraft] = useState<VoiceDraft>(() => serverDraft);
  const [sttKey, setSttKey] = useState("");
  const [ttsKey, setTtsKey] = useState("");
  const [rtKey, setRtKey] = useState("");
  const [clearSttKey, setClearSttKey] = useState(false);
  const [clearTtsKey, setClearTtsKey] = useState(false);
  const [clearRtKey, setClearRtKey] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(voiceDraftFrom(normalizeVoice(view.voice)));
    setSttKey("");
    setTtsKey("");
    setRtKey("");
    setClearSttKey(false);
    setClearTtsKey(false);
    setClearRtKey(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSignature]);

  const dirty =
    JSON.stringify(draft) !== JSON.stringify(serverDraft) ||
    Boolean(sttKey.trim() || ttsKey.trim() || rtKey.trim()) ||
    clearSttKey ||
    clearTtsKey ||
    clearRtKey;

  const patchVad = (patch: Partial<VoiceDraft["vad"]>): void =>
    setDraft((current) => ({ ...current, vad: { ...current.vad, ...patch } }));
  const patchStt = (patch: Partial<VoiceDraft["stt"]>): void =>
    setDraft((current) => ({ ...current, stt: { ...current.stt, ...patch } }));
  const patchTts = (patch: Partial<VoiceDraft["tts"]>): void =>
    setDraft((current) => ({ ...current, tts: { ...current.tts, ...patch } }));
  const patchRealtime = (patch: Partial<VoiceDraft["realtime"]>): void =>
    setDraft((current) => ({ ...current, realtime: { ...current.realtime, ...patch } }));

  function resetDraft(): void {
    setDraft(voiceDraftFrom(normalizeVoice(view.voice)));
    setSttKey("");
    setTtsKey("");
    setRtKey("");
    setClearSttKey(false);
    setClearTtsKey(false);
    setClearRtKey(false);
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const sampleRateRaw = draft.tts.sampleRate.trim();
    const sampleRate = sampleRateRaw === "" ? undefined : parseNumber(sampleRateRaw);
    const parsed = voiceSchema.safeParse({
      sensitivity: parseNumber(draft.vad.sensitivity),
      silenceMs: parseNumber(draft.vad.silenceMs),
      minSpeechMs: parseNumber(draft.vad.minSpeechMs),
      speed: parseNumber(draft.tts.speed),
      sampleRate,
      silenceDurationMs: parseNumber(draft.realtime.silenceDurationMs),
      inputSampleRate: parseNumber(draft.realtime.inputSampleRate),
      outputSampleRate: parseNumber(draft.realtime.outputSampleRate),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }

    const keyPatch = (
      raw: string,
      clear: boolean,
    ): { apiKey?: string; clearApiKey?: true } => {
      const trimmed = raw.trim();
      if (trimmed) return { apiKey: trimmed };
      return clear ? { clearApiKey: true } : {};
    };

    const payload: VoiceSettingsPatch = {
      engine: draft.engine,
      language: draft.language.trim(),
      vad: {
        sensitivity: parsed.data.sensitivity,
        silenceMs: parsed.data.silenceMs,
        minSpeechMs: parsed.data.minSpeechMs,
      },
      stt: {
        mode: draft.stt.mode,
        baseUrl: draft.stt.baseUrl.trim(),
        model: draft.stt.model.trim(),
        language: draft.stt.language.trim(),
        path: draft.stt.path.trim(),
        wsUrl: draft.stt.wsUrl.trim(),
        ...keyPatch(sttKey, clearSttKey),
      },
      tts: {
        baseUrl: draft.tts.baseUrl.trim(),
        model: draft.tts.model.trim(),
        voice: draft.tts.voice.trim(),
        speed: parsed.data.speed,
        format: draft.tts.format,
        stream: draft.tts.stream,
        path: draft.tts.path.trim(),
        ...(parsed.data.sampleRate !== undefined ? { sampleRate: parsed.data.sampleRate } : {}),
        ...keyPatch(ttsKey, clearTtsKey),
      },
      realtime: {
        protocol: draft.realtime.protocol,
        baseUrl: draft.realtime.baseUrl.trim(),
        model: draft.realtime.model.trim(),
        voice: draft.realtime.voice.trim(),
        turnDetection: draft.realtime.turnDetection,
        silenceDurationMs: parsed.data.silenceDurationMs,
        inputSampleRate: parsed.data.inputSampleRate,
        outputSampleRate: parsed.data.outputSampleRate,
        wsPath: draft.realtime.wsPath.trim(),
        delegateEnabled: draft.realtime.delegateEnabled,
        ...keyPatch(rtKey, clearRtKey),
      },
    };

    setError(null);
    try {
      const updated = await onSave({ voice: payload });
      setDraft(voiceDraftFrom(normalizeVoice(updated.voice)));
      setSttKey("");
      setTtsKey("");
      setRtKey("");
      setClearSttKey(false);
      setClearTtsKey(false);
      setClearRtKey(false);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>默认引擎与语言</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              级联引擎兼容任意文本模型与远端 Bot；原生实时引擎延迟更低，按音频 token 计费。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <FieldLabel>默认引擎</FieldLabel>
            <div className="inline-flex gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] p-1">
              {(
                [
                  ["cascade", "级联引擎"],
                  ["realtime", "原生实时"],
                ] as Array<[VoiceCallEngine, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={draft.engine === value}
                  onClick={() => setDraft({ ...draft, engine: value })}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                    draft.engine === value
                      ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                      : "text-[var(--text-2)] hover:text-[var(--text-1)]",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <Field label="语音语言" hint="BCP-47 标签，可留空自动识别。">
            <Input
              value={draft.language}
              disabled={saving}
              placeholder="zh"
              className="sm:max-w-xs"
              onChange={(event) => setDraft({ ...draft, language: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>VAD 与打断</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              端侧检测，适用于两种引擎；灵敏度越高越容易检测到说话。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <Field
            label={`灵敏度：${Math.round((Number(draft.vad.sensitivity) || 0) * 100)}%`}
            hint="0–1"
          >
            <Input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={Number.isFinite(Number(draft.vad.sensitivity)) ? draft.vad.sensitivity : "0.5"}
              disabled={saving}
              className="accent-[var(--accent)]"
              onChange={(event) => patchVad({ sensitivity: event.target.value })}
            />
          </Field>
          <Field label="静音端点（ms）" hint="200–3000">
            <Input
              type="number"
              min={200}
              max={3000}
              step={50}
              value={draft.vad.silenceMs}
              disabled={saving}
              onChange={(event) => patchVad({ silenceMs: event.target.value })}
            />
          </Field>
          <Field label="最短语音（ms）" hint="80–1500">
            <Input
              type="number"
              min={80}
              max={1500}
              step={20}
              value={draft.vad.minSpeechMs}
              disabled={saving}
              onChange={(event) => patchVad({ minSpeechMs: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>级联引擎 · 语音识别（STT）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              配置语音转写服务的端点与模型。
            </p>
          </div>
          <VoiceStatusBadge ready={voice.stt.ready} hasKey={voice.stt.hasApiKey} />
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="识别模式">
            <Select
              value={draft.stt.mode}
              disabled={saving}
              onChange={(event) => patchStt({ mode: event.target.value as VoiceSttMode })}
            >
              <option value="batch">整段转写（/audio/transcriptions）</option>
              <option value="realtime">实时流式（Realtime 转写会话）</option>
            </Select>
          </Field>
          <Field label="Base URL">
            <Input
              value={draft.stt.baseUrl}
              disabled={saving}
              spellCheck={false}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => patchStt({ baseUrl: event.target.value })}
            />
          </Field>
          <Field label="模型">
            <Input
              value={draft.stt.model}
              disabled={saving}
              spellCheck={false}
              placeholder="whisper-1"
              onChange={(event) => patchStt({ model: event.target.value })}
            />
          </Field>
          <ApiKeyField
            label="API Key"
            value={sttKey}
            onChange={setSttKey}
            hasSaved={voice.stt.hasApiKey}
            clear={clearSttKey}
            onClear={setClearSttKey}
            disabled={saving}
          />
          <Field label="语言（可选，覆盖全局）">
            <Input
              value={draft.stt.language}
              disabled={saving}
              placeholder="zh"
              onChange={(event) => patchStt({ language: event.target.value })}
            />
          </Field>
          <Field label="端点路径（高级，可选）">
            <Input
              value={draft.stt.path}
              disabled={saving}
              spellCheck={false}
              placeholder="/audio/transcriptions"
              onChange={(event) => patchStt({ path: event.target.value })}
            />
          </Field>
          <Field
            label="Realtime 转写 WS 地址（高级，可选）"
            hint="仅 realtime 模式使用；留空则按 Base URL 推导。"
            className="sm:col-span-2"
          >
            <Input
              value={draft.stt.wsUrl}
              disabled={saving}
              spellCheck={false}
              placeholder="wss://api.openai.com/v1/realtime?intent=transcription"
              onChange={(event) => patchStt({ wsUrl: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>级联引擎 · 语音合成（TTS）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              配置语音合成服务的端点、音色与音频输出格式。
            </p>
          </div>
          <VoiceStatusBadge ready={voice.tts.ready} hasKey={voice.tts.hasApiKey} />
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Base URL">
              <Input
                value={draft.tts.baseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => patchTts({ baseUrl: event.target.value })}
              />
            </Field>
            <Field label="模型">
              <Input
                value={draft.tts.model}
                disabled={saving}
                spellCheck={false}
                placeholder="tts-1"
                onChange={(event) => patchTts({ model: event.target.value })}
              />
            </Field>
            <ApiKeyField
              label="API Key"
              value={ttsKey}
              onChange={setTtsKey}
              hasSaved={voice.tts.hasApiKey}
              clear={clearTtsKey}
              onClear={setClearTtsKey}
              disabled={saving}
            />
            <Field label="音色">
              <Input
                value={draft.tts.voice}
                disabled={saving}
                placeholder="alloy"
                onChange={(event) => patchTts({ voice: event.target.value })}
              />
            </Field>
            <Field label="语速" hint="0.25–4.0">
              <Input
                type="number"
                min={0.25}
                max={4}
                step={0.05}
                value={draft.tts.speed}
                disabled={saving}
                onChange={(event) => patchTts({ speed: event.target.value })}
              />
            </Field>
            <Field label="音频格式">
              <Select
                value={draft.tts.format}
                disabled={saving}
                onChange={(event) =>
                  patchTts({ format: event.target.value as VoiceAudioFormat })
                }
              >
                <option value="pcm">pcm（PCM16 流式直通，推荐）</option>
                <option value="mp3">mp3</option>
                <option value="wav">wav</option>
                <option value="opus">opus</option>
              </Select>
            </Field>
            <Field label="PCM 采样率（Hz）" hint="可选，8000–48000；留空使用默认值。">
              <Input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.tts.sampleRate}
                disabled={saving}
                placeholder="24000"
                onChange={(event) => patchTts({ sampleRate: event.target.value })}
              />
            </Field>
            <Field label="端点路径（高级，可选）">
              <Input
                value={draft.tts.path}
                disabled={saving}
                spellCheck={false}
                placeholder="/audio/speech"
                onChange={(event) => patchTts({ path: event.target.value })}
              />
            </Field>
          </div>
          <ToggleRow
            label="流式输出"
            description="优先使用 SSE 或分块音频流，不支持时回退为整句/短句合成。"
            checked={draft.tts.stream}
            disabled={saving}
            onCheckedChange={(checked) => patchTts({ stream: checked })}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>原生实时引擎（OpenAI Realtime 兼容）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              兼容 OpenAI Realtime、DashScope compatible-mode、vLLM-Omni 等端点。
            </p>
          </div>
          <VoiceStatusBadge ready={voice.realtime.ready} hasKey={voice.realtime.hasApiKey} />
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="协议">
              <Select value={draft.realtime.protocol} disabled>
                <option value="openai-realtime">OpenAI Realtime 兼容</option>
              </Select>
            </Field>
            <Field label="Base URL">
              <Input
                value={draft.realtime.baseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => patchRealtime({ baseUrl: event.target.value })}
              />
            </Field>
            <Field label="模型">
              <Input
                value={draft.realtime.model}
                disabled={saving}
                spellCheck={false}
                placeholder="gpt-4o-realtime-preview"
                onChange={(event) => patchRealtime({ model: event.target.value })}
              />
            </Field>
            <ApiKeyField
              label="API Key"
              value={rtKey}
              onChange={setRtKey}
              hasSaved={voice.realtime.hasApiKey}
              clear={clearRtKey}
              onClear={setClearRtKey}
              disabled={saving}
            />
            <Field label="音色">
              <Input
                value={draft.realtime.voice}
                disabled={saving}
                placeholder="alloy"
                onChange={(event) => patchRealtime({ voice: event.target.value })}
              />
            </Field>
            <Field label="服务端 VAD">
              <Select
                value={draft.realtime.turnDetection}
                disabled={saving}
                onChange={(event) =>
                  patchRealtime({ turnDetection: event.target.value as VoiceTurnDetection })
                }
              >
                <option value="server_vad">server_vad</option>
                <option value="semantic_vad">semantic_vad</option>
              </Select>
            </Field>
            <Field label="静音端点时长（ms）" hint="150–3000">
              <Input
                type="number"
                min={150}
                max={3000}
                step={50}
                value={draft.realtime.silenceDurationMs}
                disabled={saving}
                onChange={(event) => patchRealtime({ silenceDurationMs: event.target.value })}
              />
            </Field>
            <Field label="输入采样率（Hz）" hint="8000–48000">
              <Input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.inputSampleRate}
                disabled={saving}
                onChange={(event) => patchRealtime({ inputSampleRate: event.target.value })}
              />
            </Field>
            <Field label="输出采样率（Hz）" hint="8000–48000">
              <Input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.outputSampleRate}
                disabled={saving}
                onChange={(event) => patchRealtime({ outputSampleRate: event.target.value })}
              />
            </Field>
            <Field
              label="WebSocket 端点路径（高级，可选）"
              hint="例如 /realtime 或完整 wss:// 地址。"
              className="sm:col-span-2"
            >
              <Input
                value={draft.realtime.wsPath}
                disabled={saving}
                spellCheck={false}
                placeholder="/realtime"
                onChange={(event) => patchRealtime({ wsPath: event.target.value })}
              />
            </Field>
          </div>
          <ToggleRow
            label="启用 delegate_to_bot"
            description="需要工作区/文件/复杂任务时由实时模型调用工具，交给后台 Bot 执行并播报结果。"
            checked={draft.realtime.delegateEnabled}
            disabled={saving}
            onCheckedChange={(checked) => patchRealtime({ delegateEnabled: checked })}
          />
        </CardContent>
      </Card>

      <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2.5 text-[11.5px] leading-5 text-[var(--warning)]">
        实时语音模型按音频 token 计费；通话音频不落盘，仅转写文本进入会话历史。麦克风与 AudioWorklet 需要
        localhost 或 HTTPS 安全上下文。
      </div>

      <FormError message={error} />
      <FormActions
        dirty={dirty}
        saving={saving}
        submitLabel="保存语音设置"
        onReset={resetDraft}
      />
    </form>
  );
}

/* -------------------------------------------------------------------------- */
/* 数据 / 账号                                                                 */
/* -------------------------------------------------------------------------- */

function DataAccountTab() {
  const [exportBusy, setExportBusy] = useState(false);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function exportBackup(): Promise<void> {
    if (exportBusy) return;
    setExportBusy(true);
    try {
      const blob = await api.downloadBackup();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `hl-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(href);
      toast.success("备份已开始下载");
    } catch (caught) {
      toast.error(`导出备份失败：${errorMessage(caught)}`);
    } finally {
      setExportBusy(false);
    }
  }

  async function restoreBackup(): Promise<void> {
    const file = pendingRestoreFile;
    if (!file || restoreBusy) return;
    setRestoreBusy(true);
    try {
      const text = await file.text();
      let bundle: unknown;
      try {
        bundle = JSON.parse(text);
      } catch {
        throw new Error("备份文件不是有效的 JSON");
      }
      await api.restoreBackup(bundle);
      toast.success("备份已导入，重启 host 或桌面端后生效");
      setPendingRestoreFile(null);
    } catch (caught) {
      toast.error(`导入备份失败：${errorMessage(caught)}`);
    } finally {
      setRestoreBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function logout(): Promise<void> {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      await api.logout();
      window.location.replace("/");
    } catch (caught) {
      toast.error(`退出失败：${errorMessage(caught)}`);
      setLogoutOpen(false);
      setLogoutBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>数据备份</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              导出或导入 host 数据、Bot 记忆/知识库与技能库；配置文件与日志不包含在内。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">导出备份</div>
            <p className="mt-1 text-[11.5px] leading-5 text-[var(--text-3)]">
              将当前数据导出为 JSON 文件，可用于迁移或恢复。
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              loading={exportBusy}
              disabled={exportBusy}
              icon={<Download size={13} />}
              onClick={() => void exportBackup()}
            >
              下载备份
            </Button>
          </div>
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">导入备份</div>
            <p className="mt-1 text-[11.5px] leading-5 text-[var(--text-3)]">
              导入会覆盖当前数据，并在重启 host 或桌面端后生效；导入前会再次确认。
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                if (file) setPendingRestoreFile(file);
                event.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              loading={restoreBusy}
              disabled={restoreBusy}
              icon={<Upload size={13} />}
              onClick={() => fileInputRef.current?.click()}
            >
              选择备份文件
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>账号与登录</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              退出当前本机登录状态，需要使用账号密码重新登录。
            </p>
          </div>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">退出登录</div>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              退出后不会删除任何本地数据。
            </p>
          </div>
          <Button
            type="button"
            variant="danger"
            size="sm"
            icon={<LogOut size={13} />}
            onClick={() => setLogoutOpen(true)}
          >
            退出登录
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(pendingRestoreFile)}
        onOpenChange={(open) => {
          if (!open && !restoreBusy) setPendingRestoreFile(null);
        }}
        title="导入备份？"
        description={
          pendingRestoreFile
            ? `将使用「${pendingRestoreFile.name}」覆盖当前 host 数据，并在下一次启动时生效。此操作不可撤销，确定继续吗？`
            : undefined
        }
        confirmLabel="覆盖并导入"
        destructive
        busy={restoreBusy}
        onConfirm={restoreBackup}
      />

      <ConfirmDialog
        open={logoutOpen}
        onOpenChange={(open) => {
          if (!logoutBusy) setLogoutOpen(open);
        }}
        title="退出登录？"
        description="退出后需要重新登录才能访问工作台。"
        confirmLabel="退出登录"
        destructive
        busy={logoutBusy}
        onConfirm={logout}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 页面                                                                        */
/* -------------------------------------------------------------------------- */

export function SettingsPage() {
  const [tab, setTab] = useState("overview");
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => api.settings(),
    retry: false,
  });

  const mutation = useMutation({
    mutationFn: (input: SettingsUpdateInput) => api.updateSettings(input),
    onError: (caught) => {
      toast.error(`保存失败：${errorMessage(caught)}`);
    },
  });

  async function savePatch(input: SettingsUpdateInput): Promise<SettingsView> {
    const updated = await mutation.mutateAsync(input);
    queryClient.setQueryData(SETTINGS_KEY, updated);
    void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    void queryClient.invalidateQueries({ queryKey: ["meta"] });
    toast.success("设置已保存");
    return updated;
  }

  const header = <PageHeader title="设置" subtitle="外观、模型、语音与数据" />;

  if (!settingsQuery.data) {
    return (
      <PageLayout variant="settings" header={header}>
        {settingsQuery.isError ? (
          <ErrorState
            title="无法加载设置"
            message={errorMessage(settingsQuery.error)}
            onRetry={() => void settingsQuery.refetch()}
          />
        ) : (
          <LoadingState label="正在加载设置…" />
        )}
      </PageLayout>
    );
  }

  const view = settingsQuery.data;
  const saving = mutation.isPending;

  return (
    <PageLayout variant="settings" header={header}>
      {settingsQuery.isError ? (
        <div className="mb-4 rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--warning)]">
          刷新设置失败：{errorMessage(settingsQuery.error)}。当前显示的是上一次加载的数据。
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <div className="thin-scroll overflow-x-auto pb-1">
          <TabsList className="w-max">
            <TabsTrigger value="overview">概览</TabsTrigger>
            <TabsTrigger value="appearance">外观</TabsTrigger>
            <TabsTrigger value="models">模型与系统</TabsTrigger>
            <TabsTrigger value="voice">语音</TabsTrigger>
            <TabsTrigger value="data">数据/账号</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="overview" forceMount className={tab === "overview" ? undefined : "hidden"}>
          <GeneralForm view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent
          value="appearance"
          forceMount
          className={tab === "appearance" ? undefined : "hidden"}
        >
          <AppearanceForm view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent value="models" forceMount className={tab === "models" ? undefined : "hidden"}>
          <div className="space-y-4">
            <ModelsForm view={view} saving={saving} onSave={savePatch} />
            <RuntimeForm view={view} saving={saving} onSave={savePatch} />
          </div>
        </TabsContent>

        <TabsContent value="voice" forceMount className={tab === "voice" ? undefined : "hidden"}>
          <VoiceForm view={view} saving={saving} onSave={savePatch} />
        </TabsContent>

        <TabsContent value="data" forceMount className={tab === "data" ? undefined : "hidden"}>
          <DataAccountTab />
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}
