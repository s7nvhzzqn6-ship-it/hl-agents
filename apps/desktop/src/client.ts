import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, session } from "electron";

export interface ClientConfig {
  hostUrl?: string;
}

export type ProbeResult = "ok" | "unauthorized" | "offline";

export type ConnectResult =
  | { ok: true; baseUrl: string }
  | { ok: false; message: string };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function configPath(): string {
  return path.join(app.getPath("userData"), "desktop.json");
}

export async function readClientConfig(): Promise<ClientConfig> {
  try {
    const raw = await readFile(configPath(), "utf8");
    const parsed = JSON.parse(raw) as ClientConfig;
    return typeof parsed?.hostUrl === "string" ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeClientConfig(config: ClientConfig): Promise<void> {
  try {
    const file = configPath();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // 记住地址失败不影响本次连接
  }
}

/** 只接受本机 http 或任意 https；返回 baseUrl，bootstrap 链接额外返回原始地址 */
export function parseHostInput(
  raw: string,
): { ok: true; baseUrl: string; bootstrapUrl?: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (!value) return { ok: false, message: "请粘贴 host 地址或 bootstrap 链接" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return {
      ok: false,
      message: "地址格式不对，需要类似 http://127.0.0.1:8787/auth?token=… 的链接",
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "只支持 http/https 地址" };
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, message: "非本机地址必须用 https" };
  }
  const isBootstrap = url.pathname === "/auth" || url.searchParams.has("token");
  return {
    ok: true,
    baseUrl: url.origin,
    ...(isBootstrap ? { bootstrapUrl: url.toString() } : {}),
  };
}

async function fetchWithSession(url: string): Promise<Response> {
  return session.defaultSession.fetch(url, { credentials: "include" });
}

export async function probeHost(baseUrl: string): Promise<ProbeResult> {
  try {
    const res = await fetchWithSession(baseUrl + "/api/bots");
    await res.text();
    if (res.ok) return "ok";
    if (res.status === 401 || res.status === 403) return "unauthorized";
    return "offline";
  } catch {
    return "offline";
  }
}

/** 一次性 bootstrap 链接换取会话 cookie（跟随 302 走完 /auth） */
export async function attachBootstrap(bootstrapUrl: string): Promise<boolean> {
  try {
    const res = await fetchWithSession(bootstrapUrl);
    await res.text();
    return true;
  } catch {
    return false;
  }
}

/** 有已有 cookie 就直接用；否则用 bootstrap 链接建立会话 */
export async function ensureSession(baseUrl: string, bootstrapUrl?: string): Promise<ProbeResult> {
  const current = await probeHost(baseUrl);
  if (current === "ok" || !bootstrapUrl) return current;
  if (!(await attachBootstrap(bootstrapUrl))) return current;
  return probeHost(baseUrl);
}

export async function connectToHost(raw: string): Promise<ConnectResult> {
  const parsed = parseHostInput(raw);
  if (!parsed.ok) return parsed;

  let status = await probeHost(parsed.baseUrl);
  if (status !== "ok" && parsed.bootstrapUrl) {
    if (!(await attachBootstrap(parsed.bootstrapUrl))) {
      return {
        ok: false,
        message: "bootstrap 链接无效或已经用过。请在 WSL 重新启动 pnpm web，复制新的链接再试。",
      };
    }
    status = await probeHost(parsed.baseUrl);
  }

  if (status === "ok") return { ok: true, baseUrl: parsed.baseUrl };
  if (status === "unauthorized") {
    return {
      ok: false,
      message: "已经连上 host，但还没有会话：请粘贴完整的 bootstrap 链接（带 token）。",
    };
  }
  return {
    ok: false,
    message:
      "连不上 " +
      parsed.baseUrl +
      "。先在 WSL 里运行 pnpm web，并确认端口一致（默认 8787，Windows 与 WSL 共用 localhost）。",
  };
}
