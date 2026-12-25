import type { DesktopPreferences, DesktopPreferencesPatch } from "@hl/contracts";

const MAX_PROXY_LENGTH = 1000;
const MAX_BYPASS_LENGTH = 1000;

function envPreferences(env: NodeJS.ProcessEnv): DesktopPreferences {
  const proxy = env.HL_BROWSER_PROXY?.trim() || "direct";
  return {
    hideFromCapture: env.HL_DESKTOP_ALLOW_CAPTURE !== "1",
    browserProxy: proxy.length <= MAX_PROXY_LENGTH ? proxy : "direct",
    browserProxyBypass: (env.HL_BROWSER_PROXY_BYPASS ?? "").trim().slice(0, MAX_BYPASS_LENGTH),
  };
}

export function defaultDesktopPreferences(env: NodeJS.ProcessEnv = process.env): DesktopPreferences {
  const defaults = envPreferences(env);
  return proxyValidationError(defaults.browserProxy) ? { ...defaults, browserProxy: "direct" } : defaults;
}

/** 内置浏览器代理配置校验；空值视为 direct。 */
export function proxyValidationError(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.toLowerCase() === "direct") return null;
  const lower = value.toLowerCase();
  if (lower === "system" || lower === "auto" || lower === "autodetect") return null;
  if (value.length > MAX_PROXY_LENGTH) return `代理配置不能超过 ${MAX_PROXY_LENGTH} 个字符`;
  if (/[=;]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `代理配置不是有效地址：${value}`;
  }
  if (!["http:", "https:", "socks4:", "socks5:"].includes(parsed.protocol)) {
    return `代理配置不支持的协议：${parsed.protocol}`;
  }
  return null;
}

/** 读取持久化偏好并兼容旧环境变量默认值；非法值回落默认值。 */
export function normalizeDesktopPreferences(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): DesktopPreferences {
  const fallback = defaultDesktopPreferences(env);
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);
  const hideFromCapture =
    has("hideFromCapture") && typeof raw.hideFromCapture === "boolean"
      ? (raw.hideFromCapture as boolean)
      : fallback.hideFromCapture;
  let browserProxy =
    has("browserProxy") && typeof raw.browserProxy === "string"
      ? (raw.browserProxy as string).trim().slice(0, MAX_PROXY_LENGTH)
      : fallback.browserProxy;
  if (!browserProxy) browserProxy = "direct";
  if (proxyValidationError(browserProxy)) browserProxy = fallback.browserProxy;
  const browserProxyBypass =
    has("browserProxyBypass") && typeof raw.browserProxyBypass === "string"
      ? (raw.browserProxyBypass as string).trim().slice(0, MAX_BYPASS_LENGTH)
      : fallback.browserProxyBypass;
  return { hideFromCapture, browserProxy, browserProxyBypass };
}

export type DesktopPreferencesPatchResult =
  | { ok: true; preferences: DesktopPreferences }
  | { ok: false; message: string };

const PATCH_KEYS = new Set(["hideFromCapture", "browserProxy", "browserProxyBypass"]);

/** 校验并合并设置页提交的偏好 patch。 */
export function mergeDesktopPreferencesPatch(
  current: DesktopPreferences,
  input: unknown,
): DesktopPreferencesPatchResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, message: "设置格式不正确" };
  }
  const raw = input as DesktopPreferencesPatch & Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!PATCH_KEYS.has(key)) return { ok: false, message: `未知设置项：${key}` };
  }
  const next: DesktopPreferences = { ...current };
  if (raw.hideFromCapture !== undefined) {
    if (typeof raw.hideFromCapture !== "boolean") {
      return { ok: false, message: "截屏时自动隐藏窗口必须是布尔值" };
    }
    next.hideFromCapture = raw.hideFromCapture;
  }
  if (raw.browserProxy !== undefined) {
    if (typeof raw.browserProxy !== "string") {
      return { ok: false, message: "内置浏览器代理必须是字符串" };
    }
    const value = raw.browserProxy.trim() || "direct";
    const error = proxyValidationError(value);
    if (error) return { ok: false, message: error };
    next.browserProxy = value;
  }
  if (raw.browserProxyBypass !== undefined) {
    if (typeof raw.browserProxyBypass !== "string") {
      return { ok: false, message: "代理绕过规则必须是字符串" };
    }
    const value = raw.browserProxyBypass.trim();
    if (value.length > MAX_BYPASS_LENGTH) {
      return { ok: false, message: `代理绕过规则不能超过 ${MAX_BYPASS_LENGTH} 个字符` };
    }
    next.browserProxyBypass = value;
  }
  return { ok: true, preferences: next };
}
