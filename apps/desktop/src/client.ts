import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, session } from "electron";
import type { DesktopPreferences } from "@hl/contracts";
import { normalizeDesktopPreferences } from "./preferences.ts";
export { DEFAULT_REMOTE_ENTRY_URL, parseRemoteEntryUrl } from "./connection-mode.ts";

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

export type DesktopConnectionMode = "local" | "gateway-host" | "gateway-client";

export interface DesktopRemoteClientConfig {
  /** Gateway 用户入口根地址（2026 或反向代理地址），用于远程客户端打开远端 Host 工作台 */
  entryUrl: string;
  /** 用户入口 HTTPS 自签证书的根 CA 路径 */
  caCertPath?: string;
}

export interface ClientConfig {
  hostUrl?: string;
  /** 桌面端运行形态；旧配置缺失时按 hostUrl / gateway 配置推断 */
  connectionMode?: DesktopConnectionMode;
  /** Gateway 统一账号 / 主机连接配置，由主进程持久化 */
  gateway?: DesktopGatewayConfig;
  /** Gateway 远程客户端（连接账号名下的其他电脑）配置 */
  remoteClient?: DesktopRemoteClientConfig;
  /** 桌面端本机偏好（截屏保护、内置浏览器代理等） */
  preferences?: DesktopPreferences;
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
    if (
      parsed?.connectionMode === "local" ||
      parsed?.connectionMode === "gateway-host" ||
      parsed?.connectionMode === "gateway-client"
    ) {
      out.connectionMode = parsed.connectionMode;
    }
    if (parsed?.preferences && typeof parsed.preferences === "object") {
      out.preferences = normalizeDesktopPreferences(parsed.preferences);
    }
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
    if (parsed?.remoteClient && typeof parsed.remoteClient === "object") {
      const raw = parsed.remoteClient as Partial<DesktopRemoteClientConfig>;
      if (typeof raw.entryUrl === "string" && raw.entryUrl.trim()) {
        const remoteClient: DesktopRemoteClientConfig = {
          entryUrl: raw.entryUrl.trim().replace(/\/+$/, ""),
        };
        if (typeof raw.caCertPath === "string" && raw.caCertPath.trim()) {
          remoteClient.caCertPath = raw.caCertPath.trim();
        }
        out.remoteClient = remoteClient;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** 合并写入：只更新传入字段，保留其它配置（含旧版本遗留的未知字段） */
export async function writeClientConfig(patch: ClientConfig): Promise<void> {
  try {
    const file = configPath();
    const current = await readClientConfig();
    // 保留磁盘上当前版本不认识的顶层字段（例如旧版 frp 配置），避免升级后主动破坏用户数据
    let existingRaw: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingRaw = parsed as Record<string, unknown>;
      }
    } catch {
      // 文件不存在或解析失败时从空对象开始
    }
    const merged: Record<string, unknown> = { ...existingRaw, ...current, ...patch };
    // 偏好对象按字段合并，避免只改一项时丢掉其它偏好；patch.preferences 省略即保留原值
    if (patch.preferences) {
      merged.preferences = normalizeDesktopPreferences({
        ...(current.preferences ?? {}),
        ...patch.preferences,
      });
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // 记住地址失败不影响本次连接
  }
}

/** 只接受本机 http 或任意 https；返回 baseUrl */
export function parseHostInput(
  raw: string,
): { ok: true; baseUrl: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (!value) return { ok: false, message: "请填写 Host 地址" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return {
      ok: false,
      message: "地址格式不对，需要类似 http://127.0.0.1:8787 的地址",
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "只支持 http/https 地址" };
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, message: "非本机地址必须用 https" };
  }
  return { ok: true, baseUrl: url.origin };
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

export async function connectToHost(raw: string): Promise<ConnectResult> {
  const parsed = parseHostInput(raw);
  if (!parsed.ok) return parsed;

  const status = await probeHost(parsed.baseUrl);
  if (status === "ok") return { ok: true, baseUrl: parsed.baseUrl };
  if (status === "unauthorized") {
    // 已连上 Host 但尚未登录：打开主窗口，在页面内用 Gateway 账号登录。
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
