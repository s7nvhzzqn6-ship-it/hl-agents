import type {
  CodeAgentConfigView,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
} from "@hl/contracts";
import { Input, Select, Switch } from "../../../ui/kit/index.ts";
import { Field } from "../shared.tsx";

export const PI_PROVIDERS = [
  { value: "", label: "跟随宿主默认（DeepSeek）" },
  { value: "deepseek", label: "DeepSeek（DEEPSEEK_API_KEY）" },
  { value: "openai", label: "OpenAI（OPENAI_API_KEY）" },
  { value: "google", label: "Google Gemini（GOOGLE_API_KEY）" },
  { value: "anthropic", label: "Anthropic（ANTHROPIC_API_KEY）" },
  { value: "qwen", label: "通义千问（DASHSCOPE_API_KEY）" },
  { value: "kimi", label: "Kimi（MOONSHOT_API_KEY）" },
];

export const PI_KEY_ENV: Record<string, string> = {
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

export type CapabilityField = "tools" | "mcpServers" | "skills";
type SetField = (key: keyof CodeAgentProviderConfig, value: string | boolean) => void;

function withUnknown(
  options: Array<{ value: string; label: string }>,
  current: string,
): Array<{ value: string; label: string }> {
  if (!current || options.some((option) => option.value === current)) return options;
  return [{ value: current, label: `${current}（未识别）` }, ...options];
}

function textValueOf(config: CodeAgentConfigView, key: keyof CodeAgentProviderConfig): string {
  const value = config[key];
  return typeof value === "string" ? value : "";
}

export function PiModelSection({
  config,
  disabled,
  onFieldChange,
}: {
  config: CodeAgentConfigView;
  disabled: boolean;
  onFieldChange: SetField;
}) {
  const modelProvider = textValueOf(config, "modelProvider");
  const keyEnv = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";
  return (
    <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
      <div className="text-[13px] font-medium text-[var(--text-1)]">模型与推理</div>
      <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
        pi 按 Provider 读取对应厂商密钥；只是换模型的话改「默认模型」即可。
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field
          label="模型 Provider"
          hint={modelProvider ? `密钥会注入 ${keyEnv}。` : "留空跟随宿主 Provider 与密钥。"}
        >
          <Select
            value={modelProvider}
            disabled={disabled}
            onChange={(event) => onFieldChange("modelProvider", event.target.value)}
          >
            {withUnknown(PI_PROVIDERS, modelProvider).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="默认模型" hint="留空跟随各 Bot 自己的模型。">
          <Input
            value={textValueOf(config, "defaultModel")}
            disabled={disabled}
            onChange={(event) => onFieldChange("defaultModel", event.target.value)}
            placeholder="留空跟随各 Bot"
          />
        </Field>
        <Field
          label="自定义端点"
          hint="写进 pi 的 models.json；留空用默认地址。"
          className="sm:col-span-2"
        >
          <Input
            value={textValueOf(config, "baseUrl")}
            disabled={disabled}
            onChange={(event) => onFieldChange("baseUrl", event.target.value)}
            placeholder="https://api.example.com/v1"
            className="font-mono text-[12px]"
          />
        </Field>
        <Field label="思考强度" hint="留空默认 low（更省时省钱）。" className="sm:col-span-2">
          <Select
            value={textValueOf(config, "thinking")}
            disabled={disabled}
            onChange={(event) => onFieldChange("thinking", event.target.value)}
          >
            {withUnknown(THINKING_OPTIONS, textValueOf(config, "thinking")).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </section>
  );
}

export function BuddySection({
  config,
  disabled,
  onFieldChange,
}: {
  config: CodeAgentConfigView;
  disabled: boolean;
  onFieldChange: SetField;
}) {
  return (
    <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
      <div className="text-[13px] font-medium text-[var(--text-1)]">登录与网络</div>
      <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
        CodeBuddy 用 CLI 登录态或 API key 二选一；网络环境决定连国内版还是海外版。
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="登录方式" hint="仅作记录；除 API key 外都需在终端完成登录。">
          <Select
            value={textValueOf(config, "authMethod")}
            disabled={disabled}
            onChange={(event) => onFieldChange("authMethod", event.target.value)}
          >
            {withUnknown(AUTH_OPTIONS, textValueOf(config, "authMethod")).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="网络环境" hint="写入 CODEBUDDY_INTERNET_ENVIRONMENT。">
          <Select
            value={textValueOf(config, "internetEnvironment")}
            disabled={disabled}
            onChange={(event) => onFieldChange("internetEnvironment", event.target.value)}
          >
            {withUnknown(ENVIRONMENT_OPTIONS, textValueOf(config, "internetEnvironment")).map(
              (option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ),
            )}
          </Select>
        </Field>
        <Field label="默认模型" hint="留空用执行手内置默认。">
          <Input
            value={textValueOf(config, "defaultModel")}
            disabled={disabled}
            onChange={(event) => onFieldChange("defaultModel", event.target.value)}
            placeholder="例如 deepseek-v4.1-flash"
          />
        </Field>
        <Field label="备用模型" hint="主模型不可用时自动切换。">
          <Input
            value={textValueOf(config, "fallbackModel")}
            disabled={disabled}
            onChange={(event) => onFieldChange("fallbackModel", event.target.value)}
            placeholder="留空不设置"
          />
        </Field>
      </div>
      <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
        <div className="min-w-0">
          <div className="text-[12px] font-medium text-[var(--text-1)]">命令隔离沙箱</div>
          <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
            让执行手的命令跑在隔离层
          </div>
        </div>
        <Switch
          checked={Boolean(config.sandbox)}
          disabled={disabled}
          aria-label="命令隔离沙箱"
          onCheckedChange={(checked) => onFieldChange("sandbox", checked)}
        />
      </div>
    </section>
  );
}

export function CapabilitiesSection({
  provider,
  config,
  disabled,
  mcpNames,
  skillNames,
  onCapabilityChange,
}: {
  provider: CodeAgentProviderView;
  config: CodeAgentConfigView;
  disabled: boolean;
  mcpNames: string[];
  skillNames: string[];
  onCapabilityChange: (field: CapabilityField, value: string[] | undefined) => void;
}) {
  const providerTools = provider.tools ?? [];
  const groups: Array<{
    field: CapabilityField;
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

  return (
    <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
      <div className="text-[13px] font-medium text-[var(--text-1)]">能力范围（全局默认）</div>
      <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
        所有挂 {provider.label} 的 Bot 默认使用这里的范围；单个 Bot 可覆盖。
      </div>
      <div className="mt-3 space-y-2">
        {groups.map((group) => {
          const selected = config[group.field];
          const strict = selected !== undefined;
          return (
            <div
              key={group.field}
              className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">
                    {group.title}
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    {group.supported ? group.hint : group.reason}
                  </div>
                </div>
                {group.supported ? (
                  <Switch
                    checked={strict}
                    disabled={disabled}
                    aria-label={`仅用所选${group.title}`}
                    onCheckedChange={(next) =>
                      onCapabilityChange(group.field, next ? group.options : undefined)
                    }
                  />
                ) : (
                  <span className="shrink-0 rounded-full bg-[var(--surface-3)] px-1.5 py-0.5 text-[11px] text-[var(--text-2)]">
                    不支持
                  </span>
                )}
              </div>
              {group.supported && strict ? (
                <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[var(--hairline)] pt-2">
                  {group.options.length === 0 ? (
                    <span className="text-[12px] text-[var(--text-3)]">
                      暂无可选项：打开后执行手将完全不使用{group.title}
                    </span>
                  ) : null}
                  {group.options.map((name) => {
                    const checked = (selected ?? []).includes(name);
                    return (
                      <button
                        key={name}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          const current = config[group.field] ?? [];
                          onCapabilityChange(
                            group.field,
                            checked
                              ? current.filter((entry) => entry !== name)
                              : [...current, name],
                          );
                        }}
                        className={
                          "rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-50 " +
                          (checked
                            ? "bg-[var(--accent)] text-[var(--accent-text)]"
                            : "bg-[var(--surface-3)] text-[var(--text-2)] hover:text-[var(--text-1)]")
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
  );
}
