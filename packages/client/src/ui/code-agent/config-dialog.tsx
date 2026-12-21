import { useEffect, useRef, useState } from "react";
import type {
  CodeAgentConfigView,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
  CodeAgentStatus,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { EyeIcon, EyeOffIcon, KeyIcon } from "../icons.tsx";
import { DialogShell, Toggle } from "../dialog-shell.tsx";

const STATUS_META: Record<CodeAgentStatus, { label: string; chip: string }> = {
  ready: { label: "就绪", chip: "bg-emerald-500/10 text-emerald-700" },
  "needs-auth": { label: "需登录", chip: "bg-amber-500/10 text-amber-700" },
  "not-installed": { label: "未安装", chip: "bg-black/[0.06] text-zinc-500" },
  error: { label: "异常", chip: "bg-rose-500/10 text-rose-700" },
};

/** 宿主只认这几家 pi provider，写错会静默套用 DeepSeek 的密钥，所以这里做成闭集 */
const PI_PROVIDERS = [
  { value: "deepseek", label: "DeepSeek（DEEPSEEK_API_KEY）" },
  { value: "openai", label: "OpenAI（OPENAI_API_KEY）" },
  { value: "google", label: "Google Gemini（GOOGLE_API_KEY）" },
  { value: "anthropic", label: "Anthropic（ANTHROPIC_API_KEY）" },
  { value: "qwen", label: "通义千问（DASHSCOPE_API_KEY）" },
  { value: "kimi", label: "Kimi（MOONSHOT_API_KEY）" },
];

/** 与宿主 code-agent-api 的 PI_KEY_ENV 保持一致，用于提示密钥会注入到哪个变量 */
const PI_KEY_ENV: Record<string, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  qwen: "DASHSCOPE_API_KEY",
  kimi: "MOONSHOT_API_KEY",
};

const THINKING_OPTIONS = [
  { value: "", label: "跟随执行手默认" },
  { value: "off", label: "off · 关闭思考" },
  { value: "minimal", label: "minimal · 最少" },
  { value: "low", label: "low · 低" },
  { value: "medium", label: "medium · 中" },
  { value: "high", label: "high · 高" },
  { value: "xhigh", label: "xhigh · 很高" },
  { value: "max", label: "max · 最大" },
];

const AUTH_OPTIONS = [
  { value: "", label: "不指定（CLI 默认）" },
  { value: "api-key", label: "API key（保存在本项目保管库）" },
  { value: "iOA", label: "iOA 登录" },
  { value: "internal", label: "企业内网 internal" },
  { value: "external", label: "外部账号 external" },
  { value: "selfhosted", label: "自建服务 selfhosted" },
];

const ENVIRONMENT_OPTIONS = [
  { value: "", label: "海外版（默认）" },
  { value: "internal", label: "中国版 internal" },
  { value: "ioa", label: "iOA 版 ioa" },
];

function parseEnvDraft(value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    if (key) env[key] = trimmed.slice(index + 1).trim();
  }
  return env;
}

/** 与宿主 normalizeProviderConfig 的落盘规则保持一致，提前把会被静默丢弃的行指出来 */
function envIssues(value: string): string[] {
  const issues: string[] = [];
  value.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      issues.push(`第 ${index + 1} 行不是 KEY=value 格式`);
      return;
    }
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      issues.push(`第 ${index + 1} 行变量名不合法：${key || "（空）"}`);
      return;
    }
    if (!line.slice(eq + 1).trim()) issues.push(`第 ${index + 1} 行缺少值`);
  });
  return issues;
}

function signature(config: CodeAgentConfigView, env: string, apiKey: string): string {
  return JSON.stringify([
    config.apiKeyRef ?? "",
    config.modelProvider ?? "",
    config.baseUrl ?? "",
    config.defaultModel ?? "",
    config.taskTimeoutSeconds ?? "",
    config.idleTimeoutSeconds ?? "",
    config.fallbackModel ?? "",
    config.thinking ?? "",
    config.authMethod ?? "",
    config.internetEnvironment ?? "",
    config.sandbox ?? null,
    config.tools ?? null,
    config.mcpServers ?? null,
    config.skills ?? null,
    env,
    apiKey,
  ]);
}

function withUnknown(
  options: Array<{ value: string; label: string }>,
  current: string,
): Array<{ value: string; label: string }> {
  if (!current || options.some((option) => option.value === current)) return options;
  return [{ value: current, label: `${current}（未识别）` }, ...options];
}

export function CodeAgentConfigDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: CodeAgentProviderView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [config, setConfig] = useState<CodeAgentConfigView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [envDraft, setEnvDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [closeAsk, setCloseAsk] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const snapshotRef = useRef<string | null>(null);
  const closeTimer = useRef<number | null>(null);
  const isPi = provider.provider === "pi";
  const [mcpNames, setMcpNames] = useState<string[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    void api
      .mcpList()
      .then((view) => {
        if (alive) {
          setMcpNames(
            (view.servers ?? [])
              .filter((server) => server.enabled)
              .map((server) => server.name),
          );
        }
      })
      .catch(() => undefined);
    void api
      .skills()
      .then((view) => {
        if (alive) setSkillNames((view.windows.skills ?? []).map((skill) => skill.name));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    api
      .codeAgentConfig(provider.provider)
      .then((loaded) => {
        if (!alive) return;
        const env = loaded.extraEnv
          ? Object.entries(loaded.extraEnv)
              .map(([key, value]) => key + "=" + value)
              .join("\n")
          : "";
        setConfig(loaded);
        setEnvDraft(env);
        setSaved(false);
        setNotice(null);
        snapshotRef.current = signature(loaded, env, "");
      })
      .catch((caught) => {
        if (alive) setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [provider.provider, reloadKey]);

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const statusMeta = STATUS_META[provider.status] ?? STATUS_META.error;
  const modelProvider = typeof config?.modelProvider === "string" ? config.modelProvider : "";
  const keyEnv = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";
  const keyEnvHint = modelProvider
    ? `密钥会注入 ${keyEnv}；留空则跟随宿主 Provider。`
    : "留空跟随宿主的 Provider 与密钥。";
  const dirty =
    config !== null &&
    snapshotRef.current !== null &&
    signature(config, envDraft, apiKey) !== snapshotRef.current;
  const problems = envIssues(envDraft);
  const envCount = Object.keys(parseEnvDraft(envDraft)).length;
  // 桌面端热更新时前端可能是新版本、后端进程还是旧版本，旧响应里没有能力字段；
  // 这里统一兜底，避免直接读 undefined.length 导致整页白屏。
  const providerTools = provider.tools ?? [];
  const capabilityGroups: Array<{
    field: "tools" | "mcpServers" | "skills";
    title: string;
    hint: string;
    supported: boolean;
    reason?: string;
    options: string[];
  }> = [
    {
      field: "tools",
      title: "工具",
      hint: "只允许使用勾选的工具",
      supported: providerTools.length > 0,
      reason: "该执行手没有工具白名单开关",
      options: providerTools,
    },
    {
      field: "mcpServers",
      title: "MCP",
      hint: "只把勾选的 MCP server 交给执行手",
      supported: provider.supportsMcp,
      reason: provider.mcpUnsupportedReason ?? "该执行手不支持由宿主下发 MCP",
      options: mcpNames,
    },
    {
      field: "skills",
      title: "Skills",
      hint: "只加载勾选的技能",
      supported: provider.supportsSkills,
      reason: provider.skillsUnsupportedReason ?? "该执行手没有技能白名单开关",
      options: skillNames,
    },
  ];

  function setValue(
    key: keyof CodeAgentProviderConfig,
    value: string | boolean | undefined,
  ): void {
    setConfig((current) => (current ? { ...current, [key]: value } : current));
  }

  /** 能力白名单：undefined 表示回到执行手默认 */
  function setCapability(
    field: "tools" | "mcpServers" | "skills",
    value: string[] | undefined,
  ): void {
    setConfig((current) => (current ? { ...current, [field]: value } : current));
  }

  const textValue = (key: keyof CodeAgentProviderConfig): string => {
    const value = config?.[key];
    return typeof value === "string" ? value : "";
  };

  function field(
    label: string,
    key: keyof CodeAgentProviderConfig,
    options: { placeholder: string; hint?: string; mono?: boolean } = { placeholder: "" },
  ) {
    return (
      <label className="block min-w-0">
        <span className="text-[12px] font-medium text-zinc-700">{label}</span>
        <input
          type="text"
          value={textValue(key)}
          placeholder={options.placeholder}
          spellCheck={false}
          onChange={(event) => setValue(key, event.target.value)}
          className={
            "mt-1 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none" +
            (options.mono ? " font-mono text-[12px]" : "")
          }
        />
        {options.hint ? (
          <span className="mt-1 block text-[11.5px] leading-relaxed text-zinc-500">{options.hint}</span>
        ) : null}
      </label>
    );
  }

  function numberField(
    label: string,
    key: "taskTimeoutSeconds" | "idleTimeoutSeconds",
    options: { placeholder: string; hint?: string; min?: number; max?: number },
  ) {
    const value = typeof config?.[key] === "number" ? String(config[key]) : "";
    return (
      <label className="block min-w-0">
        <span className="text-[12px] font-medium text-zinc-700">{label}</span>
        <input
          type="number"
          inputMode="numeric"
          min={options.min}
          max={options.max}
          value={value}
          placeholder={options.placeholder}
          onChange={(event) => {
            const raw = event.target.value.trim();
            const parsed = raw ? Number(raw) : undefined;
            setConfig((current) =>
              current
                ? { ...current, [key]: parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined }
                : current,
            );
          }}
          className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
        />
        {options.hint ? (
          <span className="mt-1 block text-[11.5px] leading-relaxed text-zinc-500">{options.hint}</span>
        ) : null}
      </label>
    );
  }

  function choice(
    label: string,
    key: keyof CodeAgentProviderConfig,
    options: Array<{ value: string; label: string }>,
    hint?: string,
  ) {
    return (
      <label className="block min-w-0">
        <span className="text-[12px] font-medium text-zinc-700">{label}</span>
        <select
          value={textValue(key)}
          onChange={(event) => setValue(key, event.target.value)}
          className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
        >
          {withUnknown(options, textValue(key)).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {hint ? (
          <span className="mt-1 block text-[11.5px] leading-relaxed text-zinc-500">{hint}</span>
        ) : null}
      </label>
    );
  }

  async function save(): Promise<void> {
    if (!config) return;
    if (problems.length > 0) {
      setError(problems[0] ?? "环境变量格式不正确");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const input: Omit<Partial<CodeAgentConfigView>, "tools" | "mcpServers" | "skills"> & {
        apiKey?: string;
        tools?: string[] | null;
        mcpServers?: string[] | null;
        skills?: string[] | null;
      } = {
        apiKeyRef: config.apiKeyRef,
        baseUrl: config.baseUrl,
        defaultModel: config.defaultModel,
        taskTimeoutSeconds: config.taskTimeoutSeconds,
        idleTimeoutSeconds: config.idleTimeoutSeconds,
        extraEnv: parseEnvDraft(envDraft),
        // null 表示清除，回到执行手自身默认
        tools: config.tools ?? null,
        mcpServers: config.mcpServers ?? null,
        skills: config.skills ?? null,
      };
      if (isPi) {
        input.modelProvider = config.modelProvider;
        input.thinking = config.thinking;
      } else {
        input.fallbackModel = config.fallbackModel;
        input.authMethod = config.authMethod;
        input.internetEnvironment = config.internetEnvironment;
        input.sandbox = config.sandbox;
      }
      if (apiKey.trim()) input.apiKey = apiKey.trim();
      const updated = await api.updateCodeAgentConfig(provider.provider, input);
      setConfig(updated);
      setApiKey("");
      setSaved(true);
      setNotice("已保存，新启动的执行手会话生效");
      snapshotRef.current = signature(updated, envDraft, "");
      onSaved();
      closeTimer.current = window.setTimeout(onClose, 700);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function clearKey(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateCodeAgentConfig(provider.provider, { apiKey: "" });
      setConfig(updated);
      setApiKey("");
      setConfirmClear(false);
      setNotice("已从保管库移除密钥");
      snapshotRef.current = signature(updated, envDraft, "");
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function resetConfig(): Promise<void> {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.resetCodeAgentConfig(provider.provider);
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setConfirmReset(false);
    } finally {
      setSaving(false);
    }
  }

  function requestClose(): void {
    if (saved) {
      onClose();
      return;
    }
    if (dirty) {
      setCloseAsk(true);
      return;
    }
    onClose();
  }

  return (
    <DialogShell
      title={`${provider.label} 配置`}
      subtitle="全局默认值；单个 Bot 可在「编码助手」Tab 里覆盖"
      onClose={requestClose}
      wide
      footer={
        config === null ? null : (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving || saved || problems.length > 0}
                onClick={() => void save()}
                className="h-10 min-w-[140px] flex-1 rounded-xl bg-zinc-900 text-[13px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50"
              >
                {saved ? "已保存" : saving ? "保存中…" : dirty ? "保存修改" : "保存配置"}
              </button>
              {confirmReset ? (
                <>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void resetConfig()}
                    className="h-10 rounded-xl bg-rose-600 px-4 text-[13px] text-white disabled:opacity-50"
                  >
                    确认恢复默认
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    className="h-10 rounded-xl bg-black/[0.06] px-4 text-[13px] text-zinc-700 hover:bg-black/[0.1]"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={saving || saved}
                  onClick={() => void resetConfig()}
                  className="h-10 rounded-xl bg-black/[0.06] px-4 text-[13px] text-zinc-700 transition hover:bg-black/[0.1] disabled:opacity-50"
                >
                  恢复默认
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-zinc-500">
              <span>保存后对新启动的执行手会话生效，进行中的会话不受影响。</span>
              <span>
                {config.updatedAt
                  ? `上次保存：${new Date(config.updatedAt).toLocaleString()}`
                  : "尚未保存过配置"}
              </span>
            </div>
            {config.updatedAt && !config.effective ? (
              <p className="text-[11.5px] text-amber-700">
                配置已落盘但尚未在运行实例中生效，重启 Host 或重新保存一次即可。
              </p>
            ) : null}
          </div>
        )
      }
    >
      {config === null ? (
        loadError ? (
          <div className="flex flex-col items-center gap-3 px-1 py-8 text-[12px] text-rose-600">
            <p>{loadError}</p>
            <button
              type="button"
              onClick={() => setReloadKey((value) => value + 1)}
              className="rounded-lg border border-black/[0.1] px-3 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
            >
              重试
            </button>
          </div>
        ) : (
          <p className="px-1 py-8 text-center text-[12px] text-zinc-500">加载中…</p>
        )
      ) : (
        <div className="space-y-4">
          {closeAsk ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
              <span className="min-w-0 flex-1">有未保存的修改，关闭后会丢失。</span>
              <button
                type="button"
                onClick={() => setCloseAsk(false)}
                className="rounded-lg bg-white px-2.5 py-1 text-[11.5px] text-amber-900 ring-1 ring-amber-500/30"
              >
                继续编辑
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11.5px] text-white"
              >
                放弃修改
              </button>
            </div>
          ) : null}

          {notice ? (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-800">
              {notice}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-black/[0.03] px-3 py-2.5">
            <span className={"shrink-0 rounded-full px-2 py-0.5 text-[11.5px] " + statusMeta.chip}>
              {statusMeta.label}
            </span>
            {provider.version ? (
              <span className="shrink-0 font-mono text-[11.5px] text-zinc-500">v{provider.version}</span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500" title={provider.hint}>
              {provider.hint ?? "配置会写入本机，密钥加密存进保管库，不落明文"}
            </span>
          </div>

          {provider.status === "needs-auth" ? (
            <p className="rounded-xl bg-amber-50 px-3 py-2 text-[11.5px] leading-relaxed text-amber-800">
              先在终端运行 <code className="font-mono">{provider.provider}</code>
              {isPi ? " 完成登录" : " 扫码登录"}，或直接在上方填入 API key。两者二选一即可。
            </p>
          ) : null}

          <section className="rounded-xl bg-black/[0.03] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-white text-zinc-500 ring-1 ring-black/[0.06]">
                <KeyIcon size={13} />
              </span>
              <span className="text-[13px] font-medium text-zinc-900">凭据</span>
              <span
                className={
                  "rounded-full px-1.5 py-0.5 text-[11.5px] " +
                  (config.hasApiKey
                    ? "bg-emerald-500/10 text-emerald-700"
                    : "bg-black/[0.06] text-zinc-500")
                }
              >
                {config.hasApiKey ? "已配置" : "未配置，沿用 CLI 登录态"}
              </span>
            </div>
            {config.apiKeyLabel ? (
              <div className="mt-1.5 text-[11.5px] text-zinc-500">
                保管库条目：{config.apiKeyLabel}
              </div>
            ) : null}
            <div className="relative mt-2">
              <input
                type={showKey ? "text" : "password"}
                aria-label="API key"
                value={apiKey}
                placeholder={config.hasApiKey ? "留空表示保持不变" : "填入 API key，加密存进保管库"}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setApiKey(event.target.value)}
                className="h-10 w-full rounded-xl border border-black/[0.08] bg-white pr-10 pl-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowKey((value) => !value)}
                aria-label={showKey ? "隐藏 API key" : "显示 API key"}
                className="absolute right-1 top-1 flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
              >
                {showKey ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
              </button>
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-zinc-500">
              {isPi
                ? "留空则沿用 pi 自己的登录态；填入后由宿主注入到对应 provider 的环境变量。"
                : "也可在终端运行 codebuddy 扫码登录；API key 与登录态二选一。"}
            </p>
            {config.hasApiKey ? (
              confirmClear ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="text-rose-700">确认移除保管库里的密钥？</span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void clearKey()}
                    className="rounded-lg bg-rose-600 px-2.5 py-1 text-[12px] text-white disabled:opacity-50"
                  >
                    确认移除
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  className="mt-2 text-[12px] text-rose-600 transition hover:text-rose-700 hover:underline"
                >
                  移除已保存的密钥
                </button>
              )
            ) : null}
          </section>

          {isPi ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-3.5">
                <div className="text-[13px] font-medium text-zinc-900">模型与推理</div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                  pi 按 Provider 读取对应厂商的密钥。只是换个模型的话，改「默认模型」即可。
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {choice("模型 Provider", "modelProvider", PI_PROVIDERS, keyEnvHint)}
                  {field("默认模型", "defaultModel", {
                    placeholder: "留空跟随各 Bot 自己的模型",
                    hint: "优先级：Bot 端执行手模型 > Bot 模型 > 全局默认",
                  })}
                  <div className="sm:col-span-2">
                    {field("自定义端点", "baseUrl", {
                      placeholder: "https://api.example.com/v1",
                      hint: "写进 pi 隔离目录的 models.json；留空用该 provider 的默认地址",
                      mono: true,
                    })}
                  </div>
                  <div className="sm:col-span-2">
                    {choice(
                      "思考强度",
                      "thinking",
                      THINKING_OPTIONS,
                      "通过 session 选项下发；留空默认 low（更省时省钱）。",
                    )}
                  </div>
                </div>
                {modelProvider && !PI_KEY_ENV[modelProvider] ? (
                  <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-amber-800">
                    未识别的 Provider：密钥会按 DeepSeek 注入，建议重新选择。
                  </p>
                ) : null}
              </section>
            </>
          ) : (
            <>
              <section className="rounded-xl bg-black/[0.03] p-3.5">
                <div className="text-[13px] font-medium text-zinc-900">登录与网络</div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                  CodeBuddy 用 CLI 登录态或 API key 二选一；网络环境决定连国内版还是海外版。
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {choice(
                    "登录方式",
                    "authMethod",
                    AUTH_OPTIONS,
                    "仅作记录；除 API key 外都需在终端完成登录。",
                  )}
                  {choice(
                    "网络环境",
                    "internetEnvironment",
                    ENVIRONMENT_OPTIONS,
                    "写入 CODEBUDDY_INTERNET_ENVIRONMENT。",
                  )}
                </div>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-3.5">
                <div className="text-[13px] font-medium text-zinc-900">模型</div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                  主模型不可用时会自动切到备用模型；两者都可留空。
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {field("默认模型", "defaultModel", {
                    placeholder: "例如 deepseek-v4.1-flash",
                    hint: "留空用执行手内置默认",
                  })}
                  {field("备用模型", "fallbackModel", {
                    placeholder: "留空不设置",
                    hint: "主模型不可用时自动切换",
                  })}
                </div>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-3.5">
                <div className="text-[13px] font-medium text-zinc-900">运行</div>
                <div className="mt-3">
                  <label className="flex items-center justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
                    <span className="min-w-0">
                      <span className="block text-[12px] font-medium text-zinc-700">命令隔离沙箱</span>
                      <span className="mt-0.5 block text-[11.5px] text-zinc-500">
                        让执行手的命令跑在隔离层（session 选项 sandbox）
                      </span>
                    </span>
                    <Toggle
                      checked={Boolean(config.sandbox)}
                      label="命令隔离沙箱"
                      onChange={(next) => setValue("sandbox", next)}
                    />
                  </label>
                </div>
              </section>
            </>
          )}

          <section className="rounded-xl bg-black/[0.03] p-3.5">
            <div className="text-[13px] font-medium text-zinc-900">任务超时</div>
            <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
              长编译或大仓库任务可以调大；留空使用执行手默认值。
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {numberField("总时长（秒）", "taskTimeoutSeconds", {
                placeholder: "600",
                hint: "默认 600 秒，范围 30–7200",
                min: 30,
                max: 7200,
              })}
              {numberField("无进展（秒）", "idleTimeoutSeconds", {
                placeholder: "180",
                hint: "连续无进展多久判定卡死；默认 180 秒，范围 30–1800",
                min: 30,
                max: 1800,
              })}
            </div>
          </section>

          <section className="rounded-xl bg-black/[0.03] p-3.5">
            <div className="text-[13px] font-medium text-zinc-900">能力范围（全局默认）</div>
            <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
              所有挂 {provider.label} 的 Bot 默认使用这里的范围；单个 Bot 可以在「编码助手」
              Tab 里覆盖。
            </div>
            <div className="mt-3 space-y-2">
              {capabilityGroups.map((group) => {
                const selected = config?.[group.field];
                const strict = selected !== undefined;
                return (
                  <div
                    key={group.field}
                    className="rounded-lg bg-white px-3 py-2.5 ring-1 ring-black/[0.06]"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-zinc-800">{group.title}</div>
                        <div className="mt-0.5 text-[11.5px] leading-relaxed text-zinc-500">
                          {group.supported ? group.hint : group.reason}
                        </div>
                      </div>
                      {group.supported ? (
                        <Toggle
                          checked={strict}
                          disabled={!config}
                          label={"仅用所选" + group.title}
                          onChange={(next) => setCapability(group.field, next ? group.options : undefined)}
                        />
                      ) : (
                        <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                          不支持
                        </span>
                      )}
                    </div>
                    {group.supported && strict ? (
                      <div className="mt-2 flex flex-wrap gap-1.5 border-t border-black/[0.06] pt-2">
                        {group.options.length === 0 ? (
                          <span className="text-[12px] text-zinc-500">
                            暂无可选项：打开后执行手将完全不使用{group.title}
                          </span>
                        ) : null}
                        {group.options.map((name) => {
                          const checked = (selected ?? []).includes(name);
                          return (
                            <button
                              key={name}
                              type="button"
                              disabled={!config}
                              onClick={() => {
                                const current = config?.[group.field] ?? [];
                                setCapability(
                                  group.field,
                                  checked
                                    ? current.filter((entry) => entry !== name)
                                    : [...current, name],
                                );
                              }}
                              className={
                                "rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-50 " +
                                (checked
                                  ? "bg-zinc-900 text-white"
                                  : "bg-black/[0.05] text-zinc-600 hover:bg-black/[0.09]")
                              }
                            >
                              {name}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="rounded-xl bg-black/[0.03] p-3.5">
            <div className="text-[13px] font-medium text-zinc-900">
              额外环境变量
              <span className="ml-1 font-normal text-zinc-400">
                {envCount > 0 ? `（${envCount} 个）` : ""}
              </span>
            </div>
            <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
              {isPi
                ? "追加给 pi 的进程环境变量，例如打开内嵌上下文。"
                : "追加给 CodeBuddy 的进程环境变量，例如代理或企业网关。"}
            </div>
            <label className="mt-3 block">
              <textarea
                value={envDraft}
                spellCheck={false}
                placeholder={
                  isPi
                    ? "PI_ACP_ENABLE_EMBEDDED_CONTEXT=true"
                    : "HTTPS_PROXY=http://127.0.0.1:7890"
                }
                rows={3}
                onChange={(event) => setEnvDraft(event.target.value)}
                className={
                  "w-full rounded-xl border bg-white px-3 py-2 font-mono text-[12px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:outline-none " +
                  (problems.length > 0
                    ? "border-rose-400 focus:border-rose-500"
                    : "border-black/[0.08] focus:border-black/[0.18]")
                }
              />
              {problems.length > 0 ? (
                <span className="mt-1 block text-[11.5px] text-rose-600">{problems[0]}</span>
              ) : (
                <span className="mt-1 block text-[11.5px] text-zinc-500">
                  每行一个 KEY=value；变量名只能是字母、数字、下划线，不要在这里放密钥。
                </span>
              )}
            </label>
          </section>

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}
        </div>
      )}
    </DialogShell>
  );
}
