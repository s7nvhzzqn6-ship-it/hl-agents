export const PI_PROVIDERS = [
  { value: "deepseek", label: "DeepSeek（DEEPSEEK_API_KEY）" },
  { value: "openai", label: "OpenAI（OPENAI_API_KEY）" },
  { value: "google", label: "Google Gemini（GOOGLE_API_KEY）" },
  { value: "anthropic", label: "Anthropic（ANTHROPIC_API_KEY）" },
  { value: "qwen", label: "通义千问（DASHSCOPE_API_KEY）" },
  { value: "kimi", label: "Kimi（MOONSHOT_API_KEY）" },
];

export const THINKING_OPTIONS = [
  { value: "", label: "跟随执行手默认" },
  { value: "off", label: "off · 关闭思考" },
  { value: "minimal", label: "minimal · 最少" },
  { value: "low", label: "low · 低" },
  { value: "medium", label: "medium · 中" },
  { value: "high", label: "high · 高" },
  { value: "xhigh", label: "xhigh · 很高" },
  { value: "max", label: "max · 最大" },
];

export const AUTH_OPTIONS = [
  { value: "", label: "不指定（CLI 默认）" },
  { value: "api-key", label: "API key（保存在保管库）" },
  { value: "iOA", label: "iOA 登录" },
  { value: "internal", label: "企业内网 internal" },
  { value: "external", label: "外部账号 external" },
  { value: "selfhosted", label: "自建服务 selfhosted" },
];

export const ENVIRONMENT_OPTIONS = [
  { value: "", label: "海外版（默认）" },
  { value: "internal", label: "中国版 internal" },
  { value: "ioa", label: "iOA 版 ioa" },
];

export function parseEnvDraft(value: string): Record<string, string> {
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

export function envIssues(value: string): string[] {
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

export function withUnknown(
  options: Array<{ value: string; label: string }>,
  current: string,
): Array<{ value: string; label: string }> {
  if (!current || options.some((option) => option.value === current)) return options;
  return [{ value: current, label: `${current}（未识别）` }, ...options];
}
