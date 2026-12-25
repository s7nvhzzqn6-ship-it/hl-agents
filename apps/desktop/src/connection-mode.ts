export const DEFAULT_REMOTE_ENTRY_URL = "https://111.228.50.55:2026";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 校验 Gateway 用户入口地址：允许任意 https；非回环 http 仅用于本机调试 */
export function parseRemoteEntryUrl(
  raw: unknown,
): { ok: true; url: string } | { ok: false; message: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, message: "请填写 Gateway 用户入口地址，例如 https://111.228.50.55:2026" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: "Gateway 用户入口地址格式不对，需要类似 https://111.228.50.55:2026" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "Gateway 用户入口只支持 http/https" };
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, message: "非本机 Gateway 用户入口必须使用 https" };
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  return { ok: true, url: url.origin + basePath };
}
