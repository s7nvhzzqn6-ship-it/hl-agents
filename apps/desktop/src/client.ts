import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, session } from "electron";
import type { FrpConfig } from "@hl/contracts";

export interface DesktopGatewayConfig {
  /** Gateway 根地址，如 https://111.228.50.55:2025 */
  url: string;
  /** Host 注册信息（GatewayLink 使用） */
  hostId?: string;
  hostSecret?: string;
  /** Host 上报给自己的公网直连地址（2026 Bot 界面） */
  endpoint?: string;
  /** 纯 IP 自签证书的根 CA 路径（作为 NODE_EXTRA_CA_CERTS 注入 host 进程） */
  caCertPath?: string;
}

export interface ClientConfig {
  hostUrl?: string;
  /** 云端映射（frp）配置，用户在界面填写，由主进程持久化 */
  frp?: FrpConfig;
  /** Gateway 统一账号 / 主机连接配置，由主进程持久化 */
  gateway?: DesktopGatewayConfig;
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
    const out: ClientConfig = {};
    if (typeof parsed?.hostUrl === "string") out.hostUrl = parsed.hostUrl;
    if (parsed?.frp && typeof parsed.frp === "object") out.frp = parsed.frp;
    if (parsed?.gateway && typeof parsed.gateway === "object") {
      const raw = parsed.gateway as Partial<DesktopGatewayConfig>;
      if (typeof raw.url === "string" && raw.url.trim()) {
        const gateway: DesktopGatewayConfig = { url: raw.url.trim().replace(/\/+$/, "") };
        if (typeof raw.hostId === "string" && raw.hostId.trim()) gateway.hostId = raw.hostId.trim();
        if (typeof raw.hostSecret === "string" && raw.hostSecret.trim()) gateway.hostSecret = raw.hostSecret.trim();
        if (typeof raw.endpoint === "string" && raw.endpoint.trim()) gateway.endpoint = raw.endpoint.trim();
        if (typeof raw.caCertPath === "string" && raw.caCertPath.trim()) gateway.caCertPath = raw.caCertPath.trim();
        out.gateway = gateway;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** 合并写入：只更新传入字段，保留 frp 等其它配置 */
export async function writeClientConfig(patch: ClientConfig): Promise<void> {
  try {
    const file = configPath();
    const current = await readClientConfig();
    const merged: ClientConfig = { ...current, ...patch };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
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
    return res.ok;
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
        message: "bootstrap 链接无效或已经用过。请重新启动 pnpm web，复制新的链接再试。",
      };
    }
    status = await probeHost(parsed.baseUrl);
  }

  if (status === "ok") return { ok: true, baseUrl: parsed.baseUrl };
  if (status === "unauthorized") {
    // 已连上 Host 但没有会话：打开主窗口，在页面内用 Gateway 账号登录（或独立模式首次 bootstrap）。
    return { ok: true, baseUrl: parsed.baseUrl };
  }
  return {
    ok: false,
    message:
      "连不上 " +
      parsed.baseUrl +
      "。请先在本机或远程机器上运行 pnpm web，并确认端口一致（默认 8787）。",
  };
}
