import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  session,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import { autoUpdater } from "electron-updater";
import type { NsisUpdater } from "electron-updater";
import type { DesktopPreferences, DesktopPreferencesPatch, HostEvent } from "@hl/contracts";
import {
  DEFAULT_REMOTE_ENTRY_URL,
  connectToHost,
  parseHostInput,
  parseRemoteEntryUrl,
  probeHost,
  readClientConfig,
  writeClientConfig,
  type DesktopGatewayConfig,
  type DesktopRemoteClientConfig,
} from "./client.ts";
import { appendDesktopHostLog, startEmbeddedHostProcess, type EmbeddedHostClient } from "./embedded-client.ts";
import {
  defaultDesktopPreferences,
  mergeDesktopPreferencesPatch,
  normalizeDesktopPreferences,
} from "./preferences.ts";
import { saveSetupConfig } from "./setup.ts";
import {
  createAppWindow,
  createConnectWindow,
  createDesktopOverlay,
  createRemoteAppWindow,
  createRemoteWindow,
  createSetupWindow,
} from "./windows.ts";
import { extractOpenFilePaths } from "./open-file.ts";
import { browserController, type BrowserBounds } from "./browser-view.ts";
import { createAvatarController, type AvatarController } from "./avatar.ts";
import { createScreenshotController, type ScreenshotController } from "./screenshot.ts";

const DIST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONNECT_PAGE = path.join(DIST_DIR, "connect.html");
const SETUP_PAGE = path.join(DIST_DIR, "setup.html");
const REMOTE_PAGE = path.join(DIST_DIR, "remote.html");
const PRELOAD = path.join(DIST_DIR, "preload.cjs");
const SCREENSHOT_PRELOAD = path.join(DIST_DIR, "screenshot-preload.cjs");
const AVATAR_PRELOAD = path.join(DIST_DIR, "avatar-preload.cjs");
const REMOTE_PRELOAD = path.join(DIST_DIR, "remote-preload.cjs");
const WEBRTC_PEER_PRELOAD = path.join(DIST_DIR, "webrtc-peer-preload.cjs");
const WEBRTC_PEER_PAGE = path.join(DIST_DIR, "webrtc-peer.html");
const WINDOW_TITLE = "HL Agents";

function quoteWindowsArgument(value: string): string {
  if (value === "") return '""';
  if (!/[\s"]/.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      result += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    result += "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  result += "\\".repeat(backslashes * 2) + '"';
  return result;
}

function isWindowsAdministrator(): boolean {
  if (process.platform !== "win32") return false;
  try {
    const output = execFileSync("whoami", ["/groups"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    // S-1-16-12288 = 高完整性（管理员提升后），S-1-16-16384 = 系统完整性
    return /S-1-16-(?:12288|16384)\b/i.test(output);
  } catch {
    return false;
  }
}

/**
 * Windows 默认以管理员权限启动：
 * - 安装包 exe 的 manifest 设置了 requireAdministrator，正常双击/快捷方式会直接弹 UAC；
 * - 这里兜底处理绕过 manifest 的启动方式（例如便携版/特殊自启动），未提升则用 RunAs 重启自身。
 */
function ensureWindowsAdministrator(): "ok" | "relaunch" | "failed" {
  if (process.platform !== "win32") return "ok";
  if (!app.isPackaged) return "ok";
  if (process.env.HL_DESKTOP_SKIP_ELEVATION === "1") return "ok";
  if (isWindowsAdministrator()) return "ok";
  const executable = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const args = process.argv.slice(1);
  const argLine = args.map(quoteWindowsArgument).join(" ");
  const psQuote = (value: string): string => "'" + value.replace(/'/g, "''") + "'";
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $params = @{ FilePath = ${psQuote(executable)}; Verb = 'RunAs' }`,
    ...(argLine ? [`  $params.ArgumentList = ${psQuote(argLine)}`] : []),
    "  Start-Process @params | Out-Null",
    "} catch { exit 1 }",
  ].join("\n");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, stdio: "ignore" },
    );
    return "relaunch";
  } catch {
    dialog.showErrorBox(
      "需要管理员权限",
      "HL Agents 默认以管理员权限启动，但未获得授权（UAC 已取消或失败）。请重新启动并允许管理员权限。",
    );
    return "failed";
  }
}

/** 开发模式：界面走 Vite（热更新），仅内嵌模式有效 */
const devUiUrl = process.env.HL_DESKTOP_UI_URL?.replace(/\/$/, "");

/**
 * Gateway 统一账号配置：优先使用本次进程环境变量并持久化到 desktop.json，
 * 后续未显式设置环境变量启动时自动恢复（含纯 IP 自签 CA 路径）。
 */
const LOOPBACK_HOSTS_FOR_GATEWAY = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function desktopHostDataDir(): string {
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  return process.env.HL_DESKTOP_DATA_DIR ?? path.join(home, "web");
}

function desktopHostIdentityFile(): string {
  return path.join(desktopHostDataDir(), "gateway-host.json");
}

function parseGatewayUrl(raw: unknown): { ok: true; url: string } | { ok: false; message: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, message: "请填写 Gateway 地址" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: "Gateway 地址格式不对，需要类似 https://111.228.50.55:2025" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "Gateway 地址只支持 http/https" };
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS_FOR_GATEWAY.has(url.hostname)) {
    return { ok: false, message: "非本机 Gateway 地址必须使用 https" };
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  return { ok: true, url: url.origin + basePath };
}

const DEFAULT_GATEWAY_URL = "https://111.228.50.55:2025";

function gatewayCaCertFile(): string {
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  return path.join(home, "gateway-ca.crt");
}

/** 远程客户端用户入口（2026）的 CA 单独存放，避免与本地 Gateway（2025）的 CA 互相覆盖 */
function remoteEntryCaCertFile(): string {
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  return path.join(home, "gateway-entry-ca.crt");
}

async function saveGatewayConfig(input: { url?: unknown; caCertPath?: unknown }): Promise<{ ok: boolean; message?: string; changedUrl?: boolean }> {
  const parsed = parseGatewayUrl(input.url);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  let caCertPath: string | undefined;
  if (typeof input.caCertPath === "string" && input.caCertPath.trim()) {
    caCertPath = input.caCertPath.trim();
    if (!existsSync(caCertPath)) return { ok: false, message: "CA 证书文件不存在：" + caCertPath };
  }
  const current = (await readClientConfig()).gateway;
  const changedUrl = Boolean(current?.url && current.url !== parsed.url);
  // 未手工指定证书时，尝试从 Gateway 下载根证书（纯 IP 自签 HTTPS 免手工配置）
  if (!caCertPath && (!current?.caCertPath || changedUrl)) {
    caCertPath = await ensureGatewayCaCert(parsed.url);
  }
  const gateway: DesktopGatewayConfig = { url: parsed.url };
  const nextCa = caCertPath ?? (changedUrl ? undefined : current?.caCertPath);
  if (nextCa) gateway.caCertPath = nextCa;
  if (!changedUrl) {
    if (current?.hostId) gateway.hostId = current.hostId;
    if (current?.hostSecret) gateway.hostSecret = current.hostSecret;
    if (current?.endpoint) gateway.endpoint = current.endpoint;
  }
  await writeClientConfig({ gateway });
  if (changedUrl) await rm(desktopHostIdentityFile(), { force: true }).catch(() => undefined);
  // 让重启后的子进程从 desktop.json 读取新配置，而不是继承旧环境变量
  delete process.env.HL_GATEWAY_URL;
  delete process.env.HL_GATEWAY_HOST_ID;
  delete process.env.HL_GATEWAY_HOST_SECRET;
  delete process.env.HL_GATEWAY_HOST_ENDPOINT;
  delete process.env.NODE_EXTRA_CA_CERTS;
  return { ok: true, changedUrl };
}

interface GatewayJsonResponse {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

function gatewayRequest(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
  options: { caPem?: string; insecure?: boolean } = {},
): Promise<GatewayJsonResponse> {
  const target = new URL(baseUrl);
  const transport = target.protocol === "https:" ? https : http;
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: target.pathname.replace(/\/$/, "") + pathname,
        method,
        headers: {
          ...(payload
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
        },
        ...(target.protocol === "https:" && options.insecure ? { rejectUnauthorized: false } : {}),
        ...(target.protocol === "https:" && options.caPem ? { ca: options.caPem } : {}),
        timeout: 10_000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          let json: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(text) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              json = parsed as Record<string, unknown>;
            }
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("连接 Gateway 超时")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 首次连接自签 HTTPS Gateway 时，记录服务器证书到指定 CA 文件（默认 ~/.hl/gateway-ca.crt，TOFU）。 */
async function captureGatewayCertificate(baseUrl: string, file = gatewayCaCertFile()): Promise<string> {
  const target = new URL(baseUrl);
  if (target.protocol !== "https:") return "";
  const pem = await new Promise<string>((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname.replace(/\/$/, "") + "/api/health",
        method: "GET",
        rejectUnauthorized: false,
        timeout: 10_000,
      },
      (res) => {
        const socket = res.socket as import("node:tls").TLSSocket;
        const cert = socket.getPeerCertificate?.(true);
        res.resume();
        if (!cert?.raw) {
          reject(new Error("无法读取 Gateway 服务器证书"));
          return;
        }
        let root = cert;
        const seen = new Set<string>();
        while (root.issuerCertificate && !seen.has(root.fingerprint256)) {
          seen.add(root.fingerprint256);
          if (root.issuerCertificate.raw?.equals(root.raw)) break;
          root = root.issuerCertificate;
        }
        const raw = root.raw ?? cert.raw;
        const body = raw.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
        resolve("-----BEGIN CERTIFICATE-----\n" + body + "\n-----END CERTIFICATE-----\n");
      },
    );
    req.on("timeout", () => req.destroy(new Error("读取 Gateway 证书超时")));
    req.on("error", reject);
    req.end();
  });
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, pem, { mode: 0o600 });
  return file;
}

function httpsGetText(target: URL, requestPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: requestPath,
        method: "GET",
        rejectUnauthorized: false,
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error("HTTP " + res.statusCode));
            return;
          }
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("下载 Gateway 证书超时")));
    req.on("error", reject);
    req.end();
  });
}

/** 从 Gateway 下载 CA 根证书；校验其确实签发当前服务器证书后保存到指定 CA 文件。 */
async function ensureGatewayCaCert(baseUrl: string, file = gatewayCaCertFile()): Promise<string | undefined> {
  try {
    return await tryDownloadGatewayCaCert(baseUrl, file);
  } catch {
    // 网络不可用或证书异常时静默失败，由调用方回退（不影响启动与登录）
    return undefined;
  }
}

async function tryDownloadGatewayCaCert(baseUrl: string, file = gatewayCaCertFile()): Promise<string | undefined> {
  const target = new URL(baseUrl);
  if (target.protocol !== "https:") return undefined;
  const prefix = target.pathname.replace(/\/+$/, "");
  const leafPem = await new Promise<Buffer>((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: prefix + "/api/health",
        method: "GET",
        rejectUnauthorized: false,
        timeout: 8_000,
      },
      (res) => {
        const socket = res.socket as import("node:tls").TLSSocket;
        const cert = socket.getPeerCertificate?.(true);
        res.resume();
        if (!cert?.raw) {
          reject(new Error("无法读取 Gateway 服务器证书"));
          return;
        }
        resolve(cert.raw);
      },
    );
    req.on("timeout", () => req.destroy(new Error("读取 Gateway 证书超时")));
    req.on("error", reject);
    req.end();
  });
  const leaf = new X509Certificate(leafPem);
  for (const certPath of ["/api/ca.crt", "/ca.crt"]) {
    let text: string;
    try {
      text = await httpsGetText(target, prefix + certPath);
    } catch {
      continue;
    }
    const match = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!match) continue;
    try {
      const ca = new X509Certificate(match[0]);
      // 必须是 CA 证书且签名验证当前服务器证书，避免下载到不可信内容
      if (!ca.ca || !leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) continue;
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, match[0] + "\n", { mode: 0o600 });
      return file;
    } catch {
      continue;
    }
  }
  return undefined;
}

function gatewayErrorText(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT") {
    return "连不上 Gateway，请检查服务器地址和网络连接";
  }
  if (/certificate|self[- ]signed|CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code + " " + String(error))) {
    return "Gateway 证书校验失败，请检查服务器证书或重新尝试连接";
  }
  return error instanceof Error ? error.message : String(error);
}

/** 用账号密码验证 Gateway 登录；自签 HTTPS 自动记录服务器证书。 */
async function verifyGatewayAccount(input: {
  url?: unknown;
  username?: unknown;
  password?: unknown;
  caCertPath?: unknown;
}): Promise<{ url: string; caCertPath?: string; user: Record<string, unknown> }> {
  const parsed = parseGatewayUrl(typeof input.url === "string" && input.url.trim() ? input.url : DEFAULT_GATEWAY_URL);
  if (!parsed.ok) throw new Error(parsed.message);
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!username || !password) throw new Error("请填写 Gateway 账号和密码");
  const url = parsed.url;
  let caFile = typeof input.caCertPath === "string" ? input.caCertPath.trim() : "";
  if (caFile && !existsSync(caFile)) throw new Error("证书文件不存在：" + caFile);
  let caPem = caFile ? await readFile(caFile, "utf8") : undefined;
  const loginOnce = async (): Promise<GatewayJsonResponse> =>
    gatewayRequest(url, "POST", "/api/auth/login", { username, password }, { caPem });
  let res: GatewayJsonResponse;
  try {
    res = await loginOnce();
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    const certIssue = /certificate|self[- ]signed|CERT|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/i.test(
      code + " " + String(error),
    );
    if (url.startsWith("https:") && !caPem && certIssue) {
      // 优先下载 Gateway 提供的 CA 根证书；老版本未提供下载接口时回退到 TOFU 抓证书
      caFile = (await ensureGatewayCaCert(url)) || (await captureGatewayCertificate(url));
      caPem = await readFile(caFile, "utf8");
      res = await loginOnce();
    } else {
      throw new Error(gatewayErrorText(error));
    }
  }
  if (res.status >= 200 && res.status < 300 && res.json?.user && typeof res.json.user === "object") {
    return {
      url,
      ...(caFile ? { caCertPath: caFile } : {}),
      user: res.json.user as Record<string, unknown>,
    };
  }
  const err = res.json?.error as { message?: unknown } | undefined;
  const message =
    typeof err?.message === "string" && err.message
      ? err.message
      : res.status === 401
        ? "账号或密码不正确"
        : "Gateway 登录失败（" + res.status + "）";
  throw new Error(message);
}

function clearGatewayEnv(): void {
  delete process.env.HL_GATEWAY_URL;
  delete process.env.HL_GATEWAY_HOST_ID;
  delete process.env.HL_GATEWAY_HOST_SECRET;
  delete process.env.HL_GATEWAY_HOST_ENDPOINT;
}

async function loadGatewayConfig(): Promise<void> {
  const savedConfig = await readClientConfig();
  // 显式本地匿名模式：不连接 Gateway，也不自动写入默认 Gateway 地址。
  if (savedConfig.connectionMode === "local") {
    clearGatewayEnv();
    return;
  }
  const saved = savedConfig.gateway;
  const env = {
    url: process.env.HL_GATEWAY_URL?.trim(),
    hostId: process.env.HL_GATEWAY_HOST_ID?.trim(),
    hostSecret: process.env.HL_GATEWAY_HOST_SECRET?.trim(),
    endpoint: process.env.HL_GATEWAY_HOST_ENDPOINT?.trim(),
    caCertPath: process.env.NODE_EXTRA_CA_CERTS?.trim(),
  };
  if (env.url) {
    const next = {
      url: env.url.replace(/\/+$/, ""),
      ...(env.hostId ? { hostId: env.hostId } : saved?.hostId ? { hostId: saved.hostId } : {}),
      ...(env.hostSecret ? { hostSecret: env.hostSecret } : saved?.hostSecret ? { hostSecret: saved.hostSecret } : {}),
      ...(env.endpoint ? { endpoint: env.endpoint } : saved?.endpoint ? { endpoint: saved.endpoint } : {}),
      ...(env.caCertPath ? { caCertPath: env.caCertPath } : saved?.caCertPath ? { caCertPath: saved.caCertPath } : {}),
    };
    if (JSON.stringify(saved) !== JSON.stringify(next)) await writeClientConfig({ gateway: next });
  }
  // 未配置 Gateway 时保持本地匿名模式；不再自动补默认 Gateway 地址。
  let config = (await readClientConfig()).gateway;
  if (config?.url && !config.caCertPath) {
    const ca = await ensureGatewayCaCert(config.url);
    if (ca) {
      await writeClientConfig({ gateway: { ...config, caCertPath: ca } });
      config = (await readClientConfig()).gateway;
    }
  }
  if (!config?.url) {
    clearGatewayEnv();
    return;
  }
  if (!process.env.HL_GATEWAY_URL) process.env.HL_GATEWAY_URL = config.url;
  if (!process.env.HL_GATEWAY_HOST_ID && config.hostId) process.env.HL_GATEWAY_HOST_ID = config.hostId;
  if (!process.env.HL_GATEWAY_HOST_SECRET && config.hostSecret) process.env.HL_GATEWAY_HOST_SECRET = config.hostSecret;
  if (!process.env.HL_GATEWAY_HOST_ENDPOINT && config.endpoint) process.env.HL_GATEWAY_HOST_ENDPOINT = config.endpoint;
  if (!process.env.NODE_EXTRA_CA_CERTS && config.caCertPath) process.env.NODE_EXTRA_CA_CERTS = config.caCertPath;
}

interface RemoteHostView {
  id: string;
  name: string;
  role: string;
  isHome: boolean;
  online: boolean;
}

interface RemotePortalStatus {
  configured: boolean;
  entryUrl?: string;
  defaultEntryUrl: string;
  loggedIn: boolean;
  user?: { id?: string; name: string; role: string };
  hosts?: RemoteHostView[];
  selectedHostId?: string | null;
  online?: boolean;
  trafficLimited?: boolean;
  error?: string;
}

interface PortalResponse {
  status: number;
  ok: boolean;
  json: Record<string, unknown> | null;
  text: string;
}

function portalErrorText(payload: Record<string, unknown> | null, text: string, status: number): string {
  const err = payload?.error as { code?: unknown; message?: unknown } | undefined;
  if (typeof err?.message === "string" && err.message) return err.message;
  if (status === 401) return "用户名或密码错误";
  if (status === 429) return "登录或请求过于频繁，请稍后再试";
  if (status === 503) return "Gateway 暂时不可用";
  return text.slice(0, 200) || "Gateway 请求失败（HTTP " + status + "）";
}

function portalRequest(
  baseUrl: string,
  pathname: string,
  body?: Record<string, unknown>,
): Promise<PortalResponse> {
  const target = baseUrl.replace(/\/+$/, "") + pathname;
  return session.defaultSession
    .fetch(target, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: "include",
    })
    .then(async (res) => {
      const text = await res.text().catch(() => "");
      let json: Record<string, unknown> | null = null;
      try {
        const parsed = text ? JSON.parse(text) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
      return { status: res.status, ok: res.ok, json, text };
    });
}

/**
 * 远程客户端访问自签 HTTPS Gateway：只对当前配置的用户入口 hostname，
 * 且仅当服务器证书确由已保存的 CA 签发时放行；其他情况沿用 Chromium 的校验结果（-3）。
 */
function installCertificateVerifyProc(): void {
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    const trust = remoteTrust;
    if (!trust || String(request.hostname ?? "").toLowerCase() !== trust.hostname) {
      callback(-3);
      return;
    }
    try {
      const caPem = readFileSync(trust.caFile, "utf8");
      const blocks = caPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      const leafData = (request.certificate as { data?: string } | undefined)?.data;
      if (leafData && blocks.length > 0) {
        const leaf = new X509Certificate(leafData);
        for (const block of blocks) {
          try {
            const ca = new X509Certificate(block);
            if (leaf.checkIssued(ca) && leaf.verify(ca.publicKey)) {
              callback(0);
              return;
            }
          } catch {
            // 尝试 CA 链中的下一张证书
          }
        }
      }
    } catch {
      // 证书解析失败时沿用 Chromium 校验结果
    }
    callback(-3);
  });
}

function setRemoteTrust(entryUrl: string, caFile: string): void {
  let next: { hostname: string; caFile: string } | null = null;
  try {
    const url = new URL(entryUrl);
    if (url.protocol === "https:" && caFile && existsSync(caFile)) {
      next = { hostname: url.hostname.toLowerCase(), caFile };
    }
  } catch {
    next = null;
  }
  const changed = next?.hostname !== remoteTrust?.hostname || next?.caFile !== remoteTrust?.caFile;
  remoteTrust = next;
  // Chromium 会缓存证书校验结果；信任目标变化后重新安装校验回调以清掉旧缓存
  if (changed && app.isReady()) installCertificateVerifyProc();
}

/** 为 Gateway 用户入口准备并可持久化 CA 证书（自签纯 IP 部署自动下载/TOFU 抓取） */
async function ensureRemoteTrust(entryUrl: string, explicitCa?: string): Promise<string> {
  let caFile = typeof explicitCa === "string" ? explicitCa.trim() : "";
  if (caFile && !existsSync(caFile)) throw new Error("CA 证书文件不存在：" + caFile);
  const url = new URL(entryUrl);
  if (!caFile && url.protocol === "https:") {
    const config = await readClientConfig();
    const saved =
      config.remoteClient?.entryUrl === entryUrl ? config.remoteClient.caCertPath?.trim() ?? "" : "";
    if (saved && existsSync(saved)) caFile = saved;
  }
  if (!caFile && url.protocol === "https:") {
    const caFileTarget = remoteEntryCaCertFile();
    caFile = (await ensureGatewayCaCert(entryUrl, caFileTarget)) || "";
    if (!caFile) caFile = (await captureGatewayCertificate(entryUrl, caFileTarget)) || "";
  }
  setRemoteTrust(entryUrl, caFile);
  return caFile;
}

async function clearRemoteStorage(entryUrl: string, includeCookies: boolean): Promise<void> {
  try {
    const origin = new URL(entryUrl).origin;
    // 保留 localstorage：远端 Host UI 的外观/侧栏/对话框尺寸等本机偏好也存在这里，切电脑不应重置
    const storages: Array<
      "cookies" | "filesystem" | "indexdb" | "shadercache" | "serviceworkers" | "cachestorage"
    > = ["filesystem", "indexdb", "shadercache", "serviceworkers", "cachestorage"];
    if (includeCookies) storages.push("cookies");
    await session.defaultSession.clearStorageData({ origin, storages });
    if (!includeCookies) await session.defaultSession.clearCache();
  } catch {
    // 清理失败不阻塞 Host 切换；页面仍会重新加载
  }
}

async function configuredRemoteEntry(): Promise<string> {
  const config = await readClientConfig();
  const raw = config.remoteClient?.entryUrl ?? process.env.HL_GATEWAY_ENTRY_URL?.trim() ?? "";
  if (!raw) return "";
  const parsed = parseRemoteEntryUrl(raw);
  return parsed.ok ? parsed.url : "";
}

async function remotePortalStatus(baseUrl?: string): Promise<RemotePortalStatus> {
  const config = await readClientConfig();
  const raw = baseUrl ?? config.remoteClient?.entryUrl ?? process.env.HL_GATEWAY_ENTRY_URL?.trim() ?? "";
  if (!raw) {
    return {
      configured: false,
      defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
      loggedIn: false,
    };
  }
  const parsed = parseRemoteEntryUrl(raw);
  if (!parsed.ok) {
    return {
      configured: false,
      defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
      loggedIn: false,
      error: parsed.message,
    };
  }
  const entryUrl = parsed.url;
  try {
    const ca = await ensureRemoteTrust(
      entryUrl,
      config.remoteClient?.entryUrl === entryUrl ? config.remoteClient.caCertPath : undefined,
    );
    if (
      ca &&
      config.remoteClient?.caCertPath !== ca &&
      (config.remoteClient?.entryUrl === entryUrl || !config.remoteClient?.entryUrl)
    ) {
      await writeClientConfig({
        remoteClient: { ...(config.remoteClient ?? {}), entryUrl, caCertPath: ca },
      });
    }
    const res = await portalRequest(entryUrl, "/portal-api/state");
    if (res.status === 401 || res.status === 403) {
      return {
        configured: true,
        entryUrl,
        defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
        loggedIn: false,
      };
    }
    if (!res.ok || !res.json) {
      return {
        configured: true,
        entryUrl,
        defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
        loggedIn: false,
        error: portalErrorText(res.json, res.text, res.status),
      };
    }
    const payload = res.json;
    const rawUser = payload.user as Record<string, unknown> | null | undefined;
    const user =
      rawUser && typeof rawUser === "object" && typeof rawUser.name === "string"
        ? {
            ...(typeof rawUser.id === "string" ? { id: rawUser.id } : {}),
            name: rawUser.name,
            role: typeof rawUser.role === "string" ? rawUser.role : "member",
          }
        : undefined;
    const hosts = Array.isArray(payload.hosts)
      ? (payload.hosts as Array<Record<string, unknown>>)
          .filter((item) => item && typeof item.id === "string" && typeof item.name === "string")
          .map((item) => ({
            id: String(item.id),
            name: String(item.name),
            role: typeof item.role === "string" ? item.role : "member",
            isHome: item.isHome === true,
            online: item.online === true,
          }))
      : [];
    return {
      configured: true,
      entryUrl,
      defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
      loggedIn: true,
      ...(user ? { user } : {}),
      hosts,
      selectedHostId: typeof payload.selectedHostId === "string" ? payload.selectedHostId : null,
      online: payload.online === true,
      trafficLimited: payload.trafficLimited === true,
    };
  } catch (error) {
    return {
      configured: true,
      entryUrl,
      defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL,
      loggedIn: false,
      error: gatewayErrorText(error),
    };
  }
}

function openRemoteSelector(): void {
  if (remoteWindow && !remoteWindow.isDestroyed()) {
    remoteWindow.show();
    remoteWindow.focus();
    return;
  }
  const win = createRemoteWindow(PRELOAD, REMOTE_PAGE);
  remoteWindow = win;
  win.on("closed", () => {
    if (remoteWindow === win) remoteWindow = null;
  });
}

function openRemoteMain(entryUrl: string): void {
  remoteClientMode = true;
  activeHostUrl = entryUrl;
  const win = createRemoteAppWindow(entryUrl, REMOTE_PRELOAD, APP_ICON, desktopPreferences.hideFromCapture);
  mainWindow = win;
  win.on("close", (event) => {
    if (!quitting && tray && remoteClientMode) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.once("did-finish-load", () => screenshotController?.warmUp());
  void win.loadURL(entryUrl.replace(/\/+$/, "") + "/");
}

async function activateRemoteClient(entryUrl: string): Promise<void> {
  const parsed = parseRemoteEntryUrl(entryUrl);
  if (!parsed.ok) throw new Error(parsed.message);
  const config = await readClientConfig();
  const ca = await ensureRemoteTrust(parsed.url, config.remoteClient?.caCertPath);
  await writeClientConfig({
    connectionMode: "gateway-client",
    remoteClient: { entryUrl: parsed.url, ...(ca ? { caCertPath: ca } : {}) },
  });
  remoteClientMode = true;
  // 换电脑/换账号前清掉同一 Gateway origin 的页面缓存（保留登录与选中 Host cookie）。
  await clearRemoteStorage(parsed.url, false);
  // 先开新主窗口，再关旧窗口，避免关闭过程中出现零窗口导致应用退出。
  const oldRemote = remoteWindow;
  remoteWindow = null;
  const oldSetup = setupWindow;
  setupWindow = null;
  const previousMain = mainWindow;
  mainWindow = null;
  openRemoteMain(parsed.url);
  if (oldRemote && !oldRemote.isDestroyed()) oldRemote.close();
  if (oldSetup && !oldSetup.isDestroyed()) oldSetup.close();
  if (previousMain && !previousMain.isDestroyed()) previousMain.destroy();
  cancelEmbeddedRestart();
  embeddedHostGeneration += 1;
  if (embeddedHost) {
    unsubscribeNotifications?.();
    unsubscribeNotifications = null;
    const closing = embeddedHost;
    embeddedHost = null;
    await closing.close().catch(() => undefined);
  }
}

async function remoteLogin(input: {
  entryUrl?: unknown;
  username?: unknown;
  password?: unknown;
  caCertPath?: unknown;
}): Promise<{ ok: boolean; message?: string; status?: RemotePortalStatus }> {
  const config = await readClientConfig();
  const parsed = parseRemoteEntryUrl(
    typeof input.entryUrl === "string" && input.entryUrl.trim()
      ? input.entryUrl
      : config.remoteClient?.entryUrl ?? DEFAULT_REMOTE_ENTRY_URL,
  );
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!username || !password) return { ok: false, message: "请填写 Gateway 账号和密码" };
  const explicitCa = typeof input.caCertPath === "string" ? input.caCertPath.trim() : "";
  try {
    const ca = await ensureRemoteTrust(parsed.url, explicitCa || undefined);
    if (new URL(parsed.url).protocol === "https:" && !ca) {
      return { ok: false, message: "Gateway 证书校验失败，无法建立安全连接" };
    }
    const res = await portalRequest(parsed.url, "/portal-api/login", { username, password });
    if (!res.ok || !res.json) {
      return { ok: false, message: portalErrorText(res.json, res.text, res.status) };
    }
    const remoteClient: DesktopRemoteClientConfig = {
      entryUrl: parsed.url,
      ...(ca ? { caCertPath: ca } : {}),
    };
    // 登录成功即记住远程客户端模式：即使还没选电脑（例如目标电脑都离线），重启后也回到选电脑窗口
    await writeClientConfig({ connectionMode: "gateway-client", remoteClient });
    const status = await remotePortalStatus(parsed.url);
    return { ok: true, status };
  } catch (error) {
    return { ok: false, message: gatewayErrorText(error) };
  }
}

async function remoteSelectHost(hostIdRaw: unknown): Promise<{ ok: boolean; message?: string }> {
  const hostId = typeof hostIdRaw === "string" ? hostIdRaw.trim() : "";
  if (!hostId) return { ok: false, message: "缺少目标电脑 ID" };
  const entry = await configuredRemoteEntry();
  if (!entry) return { ok: false, message: "尚未配置 Gateway 用户入口" };
  try {
    const config = await readClientConfig();
    await ensureRemoteTrust(entry, config.remoteClient?.caCertPath);
    const res = await portalRequest(entry, "/portal-api/select-host", { hostId });
    if (!res.ok) {
      return { ok: false, message: portalErrorText(res.json, res.text, res.status) };
    }
    await activateRemoteClient(entry);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: gatewayErrorText(error) };
  }
}

async function remoteLogout(): Promise<{ ok: boolean; status?: RemotePortalStatus }> {
  const entry = await configuredRemoteEntry();
  if (entry) {
    try {
      await portalRequest(entry, "/portal-api/logout", {});
    } catch {
      // Gateway 不可达时仍清理本机登录态
    }
    await clearRemoteStorage(entry, true);
  }
  return { ok: true, status: await remotePortalStatus(entry || undefined) };
}

async function runRemote(): Promise<void> {
  remoteClientMode = true;
  const config = await readClientConfig();
  const raw = config.remoteClient?.entryUrl ?? process.env.HL_GATEWAY_ENTRY_URL?.trim() ?? "";
  if (!raw) {
    openRemoteSelector();
    return;
  }
  const parsed = parseRemoteEntryUrl(raw);
  if (!parsed.ok) {
    openRemoteSelector();
    return;
  }
  const status = await remotePortalStatus(parsed.url);
  if (status.loggedIn && status.online && status.selectedHostId && !status.trafficLimited) {
    openRemoteMain(parsed.url);
  } else {
    openRemoteSelector();
  }
}

/**
 * 由 dev 脚本托管（scripts/dev.mjs 会设置该变量）。
 * 这种模式下不能用 app.relaunch()：新进程会脱离脚本，脚本还会把 Vite 一起停掉。
 * 改成用约定退出码请脚本重新拉起 Electron（见 hardQuit）。
 */
const supervisedByDevScript = process.env.HL_DESKTOP_SUPERVISED === "1";
const SUPERVISED_RESTART_CODE = 75;

let embeddedHost: EmbeddedHostClient | null = null;
let mainWindow: BrowserWindow | null = null;
let connectWindow: BrowserWindow | null = null;
let setupWindow: BrowserWindow | null = null;
let remoteWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let screenshotController: ScreenshotController | null = null;
/** 当前进程处于 Gateway 远程客户端模式（包含登录/选电脑窗口与远端主窗口） */
let remoteClientMode = false;
/** Chromium 网络栈信任的用户入口自签证书信息（只对匹配 host/port 且由指定 CA 签发的证书放行） */
let remoteTrust: { hostname: string; caFile: string } | null = null;
/** 桌面端本机偏好；默认值兼容旧 HL_DESKTOP_ALLOW_CAPTURE / HL_BROWSER_PROXY 环境变量 */
let desktopPreferences: DesktopPreferences = defaultDesktopPreferences();
let avatarController: AvatarController | null = null;

async function loadDesktopPreferences(): Promise<void> {
  const saved = await readClientConfig();
  desktopPreferences = normalizeDesktopPreferences(saved.preferences);
  applyDesktopPreferences();
}

async function writeAndApplyDesktopPreferences(next: DesktopPreferences): Promise<DesktopPreferences> {
  await writeClientConfig({ preferences: next });
  desktopPreferences = normalizeDesktopPreferences(next);
  applyDesktopPreferences();
  refreshTrayMenu();
  return desktopPreferences;
}

async function updateDesktopPreferences(patch: DesktopPreferencesPatch): Promise<DesktopPreferences> {
  const merged = mergeDesktopPreferencesPatch(desktopPreferences, patch);
  if (!merged.ok) throw new Error(merged.message);
  return writeAndApplyDesktopPreferences(merged.preferences);
}

function applyDesktopPreferences(): void {
  for (const win of [mainWindow, overlayWindow]) {
    if (win && !win.isDestroyed()) win.setContentProtection(desktopPreferences.hideFromCapture);
  }
  browserController.setProxyPreferences({
    proxy: desktopPreferences.browserProxy,
    bypass: desktopPreferences.browserProxyBypass,
  });
  avatarController?.onPreferencesChanged();
}
let tray: Tray | null = null;
let quitting = false;
let lastInboxId = "";
let embeddedUrl = "";
let unsubscribeNotifications: (() => void) | null = null;
let embeddedHostGeneration = 0;
let embeddedRestartAttempts = 0;
let embeddedRestartTimer: NodeJS.Timeout | null = null;

/** “用本程序打开”队列：先收集本机路径，host 就绪后导入工作区，再发给渲染进程 */
const pendingFilePaths: string[] = [];
const processedFiles = new Set<string>();
const inFlightFiles = new Set<string>();
const openedFiles: Array<{ path: string; name: string; bytes: number }> = [];
let rendererReady = false;
let activeHostUrl = "";

const RESOURCE_DIR = app.isPackaged
  ? process.resourcesPath
  : path.join(DIST_DIR, "..", "resources");
const APP_ICON = path.join(RESOURCE_DIR, "icon.ico");
const APP_ICON_PNG = path.join(RESOURCE_DIR, "icon.png");
const TRAY_ICON = path.join(RESOURCE_DIR, "tray.png");

app.setName(WINDOW_TITLE);
// Windows 任务栏图标来自 AppUserModelID 绑定的快捷方式，而不是 BrowserWindow 的 icon。
// 开发模式复用正式 ID，并把已安装快捷方式的图标刷新为当前 H 图标；
// 否则 Windows 会回退到 electron.exe 的原子图标或旧安装包的 HL 图标。
const APP_ID = "com.hl.agents";
app.setAppUserModelId(APP_ID);
if (!app.isPackaged) {
  try {
    const link = path.join(
      app.getPath("appData"),
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "HL Agents.lnk",
    );
    const details = shell.readShortcutLink(link);
    shell.writeShortcutLink(link, "replace", {
      ...details,
      icon: APP_ICON,
      iconIndex: 0,
      appUserModelId: APP_ID,
    });
  } catch {
    // 没安装过或没有权限时不影响启动，只是任务栏图标会回退
  }
}
// 便携/冒烟场景把 Electron userData 指到别处，避免和正式安装的实例抢锁
const customUserData = process.env.HL_DESKTOP_USER_DATA;
if (customUserData) app.setPath("userData", customUserData);
// 窗口边框跟随系统；页面内的浅色/深色由设置里的 uiTheme 控制
nativeTheme.themeSource = "system";

type Mode = "setup" | "embedded" | "client" | "remote";

/** 本机是否有可用的 hl 配置（有则可以直接内嵌 host） */
function hasLocalConfig(): boolean {
  const explicit = process.env.HL_DESKTOP_CONFIG;
  if (explicit) return existsSync(explicit);
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  return ["config.yaml", "config.yml"].some((name) => existsSync(path.join(home, name)));
}

async function resolveMode(): Promise<Mode> {
  const explicit = process.env.HL_DESKTOP_MODE;
  if (explicit === "remote" || explicit === "gateway-client") return "remote";
  if (explicit === "client" || explicit === "embedded") return explicit;
  if (process.env.HL_DESKTOP_HOST_URL) return "client";
  const saved = await readClientConfig();
  if (saved.hostUrl) return "client";
  if (process.env.HL_GATEWAY_ENTRY_URL?.trim()) return "remote";
  // 显式选择的本地/本机 Host 模式优先于历史 remoteClient 配置（切回本地后不保留远程模式）
  if (saved.connectionMode === "local" || saved.connectionMode === "gateway-host") return "embedded";
  if (saved.connectionMode === "gateway-client" || saved.remoteClient?.entryUrl) return "remote";
  // 旧配置兼容：已有 Gateway 地址视为统一账号本机 Host；否则有本地模型配置则本地匿名模式。
  if (saved.gateway?.url) return "embedded";
  // 有本地配置就自带 host；首次启动先配置本地模型，或从设置页连接已有 host。
  return hasLocalConfig() ? "embedded" : "setup";
}

/** 当前可用的 UI 基址：悬浮窗复用与主机相同的页面（同源共享登录 cookie）。 */
function currentUiBaseUrl(): string | null {
  if (devUiUrl) return devUiUrl;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      return new URL(mainWindow.webContents.getURL()).origin;
    } catch {
      // 忽略异常 URL
    }
  }
  return activeHostUrl || null;
}

/** 打开/切换桌面悬浮远程桌面窗（Skydive 风格的置顶小窗）。 */
function toggleDesktopOverlay(): void {
  // 远程客户端模式没有本机 Host 的浏览器/桌面控制状态，不展示本机 overlay。
  if (remoteClientMode) return;
  const existing = overlayWindow;
  if (existing && !existing.isDestroyed()) {
    if (existing.isVisible()) existing.hide();
    else {
      existing.show();
      existing.focus();
    }
    return;
  }
  const base = currentUiBaseUrl();
  if (!base) return;
  const url = new URL(base);
  url.searchParams.set("overlay", "desktop");
  url.searchParams.set("botId", "main");
  const win = createDesktopOverlay(
    url.toString(),
    PRELOAD,
    url.origin,
    desktopPreferences.hideFromCapture,
  );
  overlayWindow = win;
  win.on("closed", () => {
    overlayWindow = null;
  });
}

/** 全局快捷键 / 托盘触发本机原生截图，结果回到主窗口输入框 */
function triggerScreenshot(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (screenshotController) void screenshotController.capture(win);
}

function showMainWindow(): void {
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  const setup = setupWindow;
  if (setup && !setup.isDestroyed()) {
    setup.show();
    setup.focus();
    return;
  }
  const connect = connectWindow;
  if (connect && !connect.isDestroyed()) {
    connect.show();
    connect.focus();
    return;
  }
  if (remoteClientMode) {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL().startsWith(activeHostUrl)) {
      mainWindow.show();
      mainWindow.focus();
      return;
    }
    openRemoteSelector();
    return;
  }
  if (embeddedHost && embeddedUrl) {
    openMain(embeddedUrl, devUiUrl ? devUiUrl + "/" : embeddedUrl + "/", Boolean(devUiUrl));
    return;
  }
  void bootstrap();
}

function openMain(baseUrl: string, targetUrl: string, allowDevOrigin = false): void {
  activeHostUrl = baseUrl;
  const win = createAppWindow(
    baseUrl,
    allowDevOrigin ? devUiUrl : undefined,
    PRELOAD,
    APP_ICON,
    desktopPreferences.hideFromCapture,
  );
  mainWindow = win;
  browserController.bindWindow(win);
  win.on("close", (event) => {
    if (!quitting && tray && (embeddedHost || embeddedRestartTimer)) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    browserController.unbindWindow(win);
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.once("did-finish-load", () => screenshotController?.warmUp());
  void win.loadURL(targetUrl);
  // 首次启动时用户可能先双击文件再完成连接；host 就绪后继续处理排队文件
  void processPendingFiles();
  // 桌面虚拟形象「悦悦」：与主窗口同源，打开主窗口后按偏好显示
  avatarController?.ensureWindow();
}

function isLocalFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** 导入完成后立即推送；页面还没注册监听时留在队列里等待 hl:file-ready */
function flushOpenedFiles(): void {
  const win = mainWindow;
  if (!rendererReady || !win || win.isDestroyed() || openedFiles.length === 0) return;
  for (const file of openedFiles.splice(0)) win.webContents.send("hl:open-file", file);
}

async function processPendingFiles(): Promise<void> {
  if (!activeHostUrl || pendingFilePaths.length === 0) return;
  const batch = pendingFilePaths.splice(0);
  for (const filePath of batch) {
    if (processedFiles.has(filePath) || inFlightFiles.has(filePath)) continue;
    inFlightFiles.add(filePath);
    try {
      const data = await readFile(filePath);
      const response = await session.defaultSession.fetch(
        activeHostUrl + "/api/bots/main/workspace/import",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            name: path.basename(filePath),
            content: data.toString("base64"),
          }),
        },
      );
      if (!response.ok) throw new Error("HTTP " + response.status);
      const imported = (await response.json()) as { path: string; name: string; bytes: number };
      processedFiles.add(filePath);
      openedFiles.push(imported);
      flushOpenedFiles();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write("[desktop] import file failed: " + message + "\n");
      // 失败时留回队列，等 host 就绪后可重试
      pendingFilePaths.push(filePath);
    } finally {
      inFlightFiles.delete(filePath);
    }
  }
}

/** 系统文件关联 / 命令行传入的文件统一从这里进入 */
function queueOpenFiles(paths: string[]): void {
  // 远程客户端模式不导入本机文件到远端工作区（避免路径/大文件误传）；可用工作区上传。
  if (remoteClientMode) return;
  if (paths.length === 0) return;
  for (const filePath of paths) {
    if (!processedFiles.has(filePath) && !pendingFilePaths.includes(filePath)) pendingFilePaths.push(filePath);
  }
  // macOS 可能在 ready 前派发 open-file，此时只排队，等 bootstrap 完成后再处理
  if (!app.isReady()) return;
  showMainWindow();
  void processPendingFiles();
}

function createTray(): void {
  if (tray) return;
  try {
    const trayImage = nativeImage.createFromPath(TRAY_ICON);
    // tray.png 是透明背景的白色 H；macOS 浅色菜单栏上会看不见，
    // 标记为模板图后由系统按外观自动渲染成黑色或白色。
    if (process.platform === "darwin") trayImage.setTemplateImage(true);
    tray = new Tray(trayImage);
    tray.setToolTip(WINDOW_TITLE + " " + app.getVersion());
    tray.on("double-click", showMainWindow);
    refreshTrayMenu();
  } catch {
    // 无图形环境或系统不支持托盘时退回普通窗口模式
    tray = null;
  }
}

function refreshTrayMenu(): void {
  if (!tray) return;
  let openAtLogin = false;
  try {
    openAtLogin = app.getLoginItemSettings().openAtLogin;
  } catch {
    // 部分 Linux 环境不支持开机自启
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "显示主窗口", click: showMainWindow },
      { label: "悬浮远程桌面 (Ctrl+Shift+D)", click: toggleDesktopOverlay },
      { label: "截图 (Alt+A)", click: triggerScreenshot },
      ...(avatarController?.trayMenuItems() ?? []),
      { type: "separator" },
      {
        label: "开机自启",
        type: "checkbox",
        checked: openAtLogin,
        click: (item) => {
          try {
            app.setLoginItemSettings({ openAtLogin: item.checked });
          } catch {
            item.checked = !item.checked;
          }
          refreshTrayMenu();
        },
      },
      { type: "separator" },
      { label: "检查更新", click: () => void checkForUpdates(true) },
      { label: "版本 " + app.getVersion(), enabled: false },
      {
        label: "退出",
        click: () => hardQuit(false),
      },
    ]),
  );
}

/**
 * 强制退出/重启：先尽力关闭内嵌 host，最多等 1.5 秒，然后直接 app.exit。
 * 走 app.quit() 会被 before-quit 与窗口 close 拦截，导致设置页的「重启」点了没反应。
 */
function hardQuit(relaunch: boolean): void {
  quitting = true;
  cancelEmbeddedRestart();
  embeddedHostGeneration += 1;
  const closing = embeddedHost;
  embeddedHost = null;
  const finish = (): void => {
    if (relaunch && supervisedByDevScript) {
      // 开发模式下自己 relaunch 会丢掉 Vite 连接，交给 dev 脚本重新拉起
      app.exit(SUPERVISED_RESTART_CODE);
      return;
    }
    if (relaunch) {
      // portable 版进程跑在临时解压目录，默认 relaunch 会指向会被清理的临时 exe；
      // 指定 PORTABLE_EXECUTABLE_FILE 让 Electron 在退出后启动原始便携包
      const portable = process.env.PORTABLE_EXECUTABLE_FILE;
      if (portable) app.relaunch({ execPath: portable, args: [] });
      else app.relaunch();
    }
    app.exit(0);
  };
  if (!closing) {
    finish();
    return;
  }
  void Promise.race([
    closing.close().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 1500)),
  ]).then(finish);
}

async function notifyNewInbox(host: EmbeddedHostClient): Promise<void> {
  if (!Notification.isSupported()) return;
  try {
    const view = await host.inboxView();
    const entry = view.entries.find((item) => !item.read);
    if (!entry || entry.id === lastInboxId) return;
    lastInboxId = entry.id;
    const notification = new Notification({
      title: WINDOW_TITLE,
      body: entry.detail || entry.title || "有新的回复",
    });
    notification.on("click", showMainWindow);
    notification.show();
  } catch {
    // 通知失败不阻塞 host
  }
}

function notifyProactive(event: Extract<HostEvent, { type: "proactive.notification" }>): void {
  if (!Notification.isSupported()) return;
  try {
    const notification = new Notification({
      title: event.title,
      body: event.message,
    });
    notification.on("click", showMainWindow);
    notification.show();
  } catch {
    // 系统通知失败不影响主流程
  }
}

let lastAutomationRunId = "";

function showWorkflowRun(runId: string): void {
  showMainWindow();
  const current = mainWindow?.webContents.getURL() || embeddedUrl;
  if (!current) return;
  try {
    const url = new URL(current);
    url.searchParams.set("workflowRun", runId);
    void mainWindow?.webContents.loadURL(url.toString());
  } catch {
    // URL 异常时只唤起窗口
  }
}

/** 定时任务 / 工作流完成或需要人工卡点时给出桌面提示，点击唤起窗口。 */
async function notifyAutomation(host: EmbeddedHostClient, event: HostEvent): Promise<void> {
  if (!Notification.isSupported()) return;
  try {
    if (event.type === "approval.requested") {
      const notification = new Notification({
        title: WINDOW_TITLE,
        body: event.source === "workflow" ? "工作流需要你的确认：" + (event.title || "审批请求") : "Bot 请求确认危险操作",
      });
      notification.on("click", () => {
        if (event.workflowRunId) showWorkflowRun(event.workflowRunId);
        else showMainWindow();
      });
      notification.show();
      return;
    }
    if (event.type === "workflow.changed" && event.action === "run.finished" && event.runId) {
      const view = await host.workflowsView();
      const run = view.runs.find((entry) => entry.id === event.runId);
      if (!run) return;
      const notification = new Notification({
        title: WINDOW_TITLE,
        body: `工作流 ${run.workflowName} ${run.status === "succeeded" ? "完成" : "结束"}`,
      });
      notification.on("click", () => showWorkflowRun(event.runId!));
      notification.show();
      return;
    }
    if (event.type !== "scheduled.changed" || event.action !== "run.finished") return;
    const view = await host.scheduledTasksView();
    // 只有显式勾选「桌面」通知通道的任务才弹运行完成提示；没配就不打扰。
    // 有新消息时的提醒走 bot_notify_main → inbox.changed → notifyNewInbox，不受这里影响。
    const task = view.tasks.find((entry) => entry.id === event.id);
    if (!task?.notifications?.some((channel) => channel.type === "desktop")) return;
    const run = view.runs.find(
      (entry) => entry.taskId === event.id && entry.status !== "running",
    );
    if (!run || run.id === lastAutomationRunId) return;
    lastAutomationRunId = run.id;
    const status = run.status === "succeeded" ? "完成" : "失败";
    const notification = new Notification({
      title: WINDOW_TITLE,
      body: `${run.taskName} ${status}${run.summary ? "：" + run.summary.slice(0, 80) : ""}`,
    });
    notification.on("click", showMainWindow);
    notification.show();
  } catch {
    // 通知失败不阻塞 host
  }
}

let manualUpdateCheck = false;

/** 自动更新：发现新版本先询问，下载完成后由用户决定何时重启 */
function setupAutoUpdater(): void {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  // NSIS 静默更新默认会回落到用户级默认目录（C:\Users\<user>\AppData\Local\Programs），
  // 这里固定为当前 exe 所在目录，保证更新装回用户自己选的位置
  if (process.platform === "win32") {
    (autoUpdater as NsisUpdater).installDirectory = path.dirname(app.getPath("exe"));
  }

  autoUpdater.on("update-not-available", () => {
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    void dialog.showMessageBox({
      type: "info",
      title: WINDOW_TITLE,
      message: "已是最新版本",
      detail: "当前版本 " + app.getVersion(),
    });
  });

  autoUpdater.on("update-available", (info) => {
    // 设置页通过 API 检查时只回结果，不弹窗；托盘手动检查才弹
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    void dialog
      .showMessageBox({
        type: "info",
        title: "发现新版本",
        message: "发现新版本 " + info.version,
        detail: "当前版本 " + app.getVersion() + "，是否立即下载？",
        buttons: ["下载", "稍后"],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) void autoUpdater.downloadUpdate();
      });
  });

  autoUpdater.on("update-downloaded", (info) => {
    manualUpdateCheck = false;
    void dialog
      .showMessageBox({
        type: "info",
        title: "更新已就绪",
        message: info.version + " 已下载完成",
        detail: "立即重启会安装新版本；选择「稍后」则在下次退出时安装。",
        buttons: ["立即重启", "稍后"],
        defaultId: 0,
        cancelId: 1,
      })
      .then(async (result) => {
        if (result.response !== 0) return;
        // 先关掉内嵌 host，避免 before-quit 拦截退出
        quitting = true;
        const closing = embeddedHost;
        embeddedHost = null;
        if (closing) {
          await Promise.race([
            closing.close().catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
        autoUpdater.quitAndInstall();
      });
  });

  autoUpdater.on("error", (error) => {
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    void dialog.showMessageBox({
      type: "warning",
      title: "更新出错",
      message: error.message || "检查更新失败",
    });
  });
}

async function checkForUpdates(manual: boolean): Promise<void> {
  if (!app.isPackaged) {
    if (manual) {
      void dialog.showMessageBox({
        type: "info",
        title: WINDOW_TITLE,
        message: "开发模式不检查更新",
        detail: "安装包运行时才会连接 GitHub Releases 检查更新。",
      });
    }
    return;
  }
  manualUpdateCheck = manual;
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    if (!manual) return;
    manualUpdateCheck = false;
    void dialog.showMessageBox({
      type: "warning",
      title: "检查更新失败",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function openConnect(initial: string, message?: string): void {
  if (connectWindow) {
    connectWindow.focus();
    return;
  }
  const query: Record<string, string> = {};
  if (initial) query.initial = initial;
  if (message) query.message = message;
  const win = createConnectWindow(PRELOAD, CONNECT_PAGE, query);
  connectWindow = win;
  win.on("closed", () => {
    connectWindow = null;
  });
}

function openSetup(): void {
  if (setupWindow) {
    setupWindow.focus();
    return;
  }
  const win = createSetupWindow(PRELOAD, SETUP_PAGE);
  setupWindow = win;
  win.on("closed", () => {
    setupWindow = null;
  });
}

/** 连接成功：记住 host 地址，关掉连接页，打开主窗口 */
async function finishConnect(baseUrl: string): Promise<void> {
  await writeClientConfig({ hostUrl: baseUrl });
  const win = connectWindow;
  connectWindow = null;
  if (win && !win.isDestroyed()) win.close();
  openMain(baseUrl, baseUrl + "/");
}

function cancelEmbeddedRestart(): void {
  if (!embeddedRestartTimer) return;
  clearTimeout(embeddedRestartTimer);
  embeddedRestartTimer = null;
}

function scheduleEmbeddedHostRestart(reason: string): void {
  if (quitting || remoteClientMode || embeddedRestartTimer) return;
  const MAX_RESTART_ATTEMPTS = 20;
  embeddedRestartAttempts += 1;
  if (embeddedRestartAttempts > MAX_RESTART_ATTEMPTS) {
    const message = `embedded host restart abandoned after ${MAX_RESTART_ATTEMPTS} attempts (${reason})`;
    process.stderr.write("[desktop] " + message + "\n");
    appendDesktopHostLog(message);
    return;
  }
  const delays = [800, 2_000, 5_000, 15_000, 30_000];
  const delay = delays[Math.min(embeddedRestartAttempts - 1, delays.length - 1)];
  const message = `scheduling embedded host restart attempt ${embeddedRestartAttempts}/${MAX_RESTART_ATTEMPTS} in ${delay}ms (${reason})`;
  process.stderr.write("[desktop] " + message + "\n");
  appendDesktopHostLog(message);
  embeddedRestartTimer = setTimeout(() => {
    embeddedRestartTimer = null;
    if (quitting || remoteClientMode) return;
    void (async () => {
      try {
        await spawnEmbeddedHost(undefined, { refreshWindow: true });
        appendDesktopHostLog(`embedded host restart succeeded (attempt ${embeddedRestartAttempts})`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[desktop] embedded host restart failed: ${detail}\n`);
        appendDesktopHostLog(`embedded host restart failed: ${detail}`);
        scheduleEmbeddedHostRestart("restart start failed");
      }
    })();
  }, delay);
}

function handleEmbeddedHostExit(
  generation: number,
  info: { code: number | null; expected: boolean; uptimeMs: number },
): void {
  if (generation !== embeddedHostGeneration) return;
  if (info.expected || quitting || remoteClientMode) return;
  // 启动阶段就失败时由 spawnEmbeddedHost 的 Promise 拒绝统一重试，这里只处理已就绪 Host 的意外退出
  if (!embeddedHost) return;
  embeddedHost = null;
  unsubscribeNotifications?.();
  unsubscribeNotifications = null;
  // 稳定运行超过 60s 的 Host 再次异常退出时，从最短退避重新开始
  if (info.uptimeMs > 60_000) embeddedRestartAttempts = 0;
  scheduleEmbeddedHostRestart(`code=${info.code ?? "null"} uptimeMs=${info.uptimeMs}`);
}

async function spawnEmbeddedHost(
  autoLogin?: { username: string; password: string },
  spawnOptions: { refreshWindow?: boolean } = {},
): Promise<void> {
  // 恢复 Gateway 连接配置（账号统一 + 主机心跳）
  await loadGatewayConfig();
  const generation = ++embeddedHostGeneration;
  const host = await startEmbeddedHostProcess({
    devUiUrl,
    version: app.getVersion(),
    p2pPeer: {
      preloadPath: WEBRTC_PEER_PRELOAD,
      pagePath: WEBRTC_PEER_PAGE,
    },
    relaunch: () => hardQuit(true),
    updater: {
      check: async () => {
        const current = app.getVersion();
        if (!app.isPackaged) {
          return { status: "unsupported" as const, current, message: "开发模式不检查更新" };
        }
        try {
          const result = await autoUpdater.checkForUpdates();
          const latest = result?.updateInfo.version;
          if (!latest || latest === current) return { status: "latest" as const, current };
          return { status: "available" as const, current, latest };
        } catch (error) {
          return {
            status: "error" as const,
            current,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
      download: async () => {
        await autoUpdater.downloadUpdate();
        return { started: true, message: "已开始下载，完成后会提示重启安装" };
      },
    },
    onExit: (info) => {
      handleEmbeddedHostExit(generation, info);
    },
  });
  embeddedHost = host;
  // 桌面内部一律走 loopback；手机等远程访问统一走 Gateway 用户入口。
  const localUrl = "http://127.0.0.1:" + host.port;
  embeddedUrl = localUrl;
  activeHostUrl = localUrl;
  // 首次初始化向导已拿到账号密码：直接通过本机 Host 登录并写入会话 cookie，主窗口打开即已登录
  if (autoLogin) {
    try {
      const res = await session.defaultSession.fetch(localUrl + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(autoLogin),
        credentials: "include",
      });
      await res.text().catch(() => undefined);
    } catch {
      // 自动登录失败时仍打开主窗口，由登录页兜底
    }
  }
  // Gateway 统一账号模式下进入页面后用 Gateway 账号登录；本地设备模式自动为本机 owner
  unsubscribeNotifications?.();
  unsubscribeNotifications = host.subscribeHostEvents((event) => {
    if (event.type === "inbox.changed") void notifyNewInbox(host);
    if (event.type === "proactive.notification") notifyProactive(event);
    void notifyAutomation(host, event);
  });
  const targetUrl = devUiUrl ? devUiUrl + "/" : localUrl + "/";
  if (spawnOptions.refreshWindow && mainWindow && !mainWindow.isDestroyed()) {
    appendDesktopHostLog(`reloading main window after host restart port=${host.port}`);
    try {
      await mainWindow.loadURL(targetUrl);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[desktop] reload after host restart failed: ${detail}\n`);
      appendDesktopHostLog(`reload after host restart failed: ${detail}`);
    }
  } else {
    openMain(localUrl, targetUrl, Boolean(devUiUrl));
  }
}

async function runEmbedded(autoLogin?: { username: string; password: string }): Promise<void> {
  await spawnEmbeddedHost(autoLogin);
}

async function runClient(): Promise<void> {
  const saved = await readClientConfig();
  const target = process.env.HL_DESKTOP_HOST_URL ?? saved.hostUrl ?? "";

  if (!target) {
    openConnect("");
    return;
  }

  const parsed = parseHostInput(target);
  if (!parsed.ok) {
    openConnect(target, parsed.message);
    return;
  }

  const status = await probeHost(parsed.baseUrl);
  if (status === "ok" || status === "unauthorized") {
    // 未登录时直接打开主窗口，由页面内的登录页完成 Gateway 账号登录
    await finishConnect(parsed.baseUrl);
    return;
  }
  openConnect(
    target,
    "连不上 " + parsed.baseUrl + "：请先在本机或远程机器上运行 pnpm web",
  );
}

let bootstrapStarted = false;

async function bootstrap(): Promise<void> {
  // 托盘双击、activate 与 whenReady 可能同时触发；内嵌 host 有进程锁，重复启动会报错
  if (bootstrapStarted) return;
  bootstrapStarted = true;
  await loadDesktopPreferences();
  const mode = await resolveMode();
  if (mode === "setup") openSetup();
  else if (mode === "client") await runClient();
  else if (mode === "remote") await runRemote();
  else await runEmbedded();
}

// 桌面悬浮远程桌面窗：主进程创建/关闭，页面只发指令
ipcMain.on("hl:overlay-toggle", () => toggleDesktopOverlay());
ipcMain.on("hl:overlay-close", () => {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.hide();
});

// 产物面板就绪后再推送导入结果，避免首屏加载时丢消息
ipcMain.on("hl:file-ready", (event) => {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) return;
  rendererReady = true;
  flushOpenedFiles();
});

// 界面字号：由页面按设置发送缩放系数，主进程限制在安全范围内
ipcMain.on("hl:set-zoom", (event, factor: unknown) => {
  if (typeof factor !== "number" || !Number.isFinite(factor)) return;
  const clamped = Math.min(1.6, Math.max(0.7, factor));
  event.sender.setZoomFactor(clamped);
});

// 页面内主题变化时同步窗口边框；只接受主窗口发来的合法取值
ipcMain.on("hl:set-theme", (event, source: unknown) => {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) return;
  if (source !== "light" && source !== "dark" && source !== "system") return;
  nativeTheme.themeSource = source;
  const dark = source === "dark" || (source === "system" && nativeTheme.shouldUseDarkColors);
  mainWindow.setBackgroundColor(dark ? "#1c1c1e" : "#fbfbfd");
});

// 无边框主窗口：只允许主窗口自己控制窗口状态
function mainWindowSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!mainWindow && event.sender.id === mainWindow.webContents.id;
}

ipcMain.on("hl:window-minimize", (event) => {
  if (mainWindowSender(event)) mainWindow?.minimize();
});
ipcMain.on("hl:window-maximize", (event) => {
  if (!mainWindowSender(event) || !mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on("hl:window-close", (event) => {
  if (mainWindowSender(event)) mainWindow?.close();
});
ipcMain.handle("hl:window-is-maximized", (event) =>
  mainWindowSender(event) ? (mainWindow?.isMaximized() ?? false) : false,
);

// ---- 桌面端本机偏好（截屏自动隐藏、内置浏览器代理）----
ipcMain.handle("hl:desktop-preferences-get", async (event) => {
  if (!mainWindowSender(event)) return { ok: false, message: "非法请求" };
  return { ok: true, preferences: { ...desktopPreferences } };
});

ipcMain.handle("hl:desktop-preferences-update", async (event, input: unknown) => {
  if (!mainWindowSender(event)) return { ok: false, message: "非法请求" };
  const merged = mergeDesktopPreferencesPatch(desktopPreferences, input);
  if (!merged.ok) return merged;
  const next = await writeAndApplyDesktopPreferences(merged.preferences);
  return { ok: true, preferences: { ...next } };
});

/** 右侧浏览器面板：只有主窗口能控制，页面区域坐标由 React 占位元素计算后传入 */
function parseBrowserBounds(value: unknown): BrowserBounds | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const numbers = ["x", "y", "width", "height"].map((key) => input[key]);
  if (numbers.some((item) => typeof item !== "number" || !Number.isFinite(item))) return null;
  return {
    x: numbers[0] as number,
    y: numbers[1] as number,
    width: numbers[2] as number,
    height: numbers[3] as number,
  };
}

ipcMain.handle("hl:browser-open", (event) =>
  mainWindowSender(event) ? browserController.show() : null,
);
ipcMain.handle("hl:browser-close", (event) =>
  mainWindowSender(event) ? browserController.hide() : null,
);
ipcMain.handle("hl:browser-state", (event) =>
  mainWindowSender(event) ? browserController.state() : null,
);
ipcMain.handle("hl:browser-navigate", async (event, url: unknown) =>
  mainWindowSender(event) ? await browserController.navigate(String(url ?? "")) : null,
);
ipcMain.handle("hl:browser-back", (event) =>
  mainWindowSender(event) ? browserController.back() : null,
);
ipcMain.handle("hl:browser-forward", (event) =>
  mainWindowSender(event) ? browserController.forward() : null,
);
ipcMain.handle("hl:browser-reload", (event) =>
  mainWindowSender(event) ? browserController.reload() : null,
);
ipcMain.handle("hl:browser-new-tab", (event, url: unknown) =>
  mainWindowSender(event)
    ? browserController.newTab(typeof url === "string" && url ? url : undefined)
    : null,
);
ipcMain.handle("hl:browser-select-tab", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.selectTab(String(id ?? "")) : null,
);
ipcMain.handle("hl:browser-close-tab", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.closeTab(String(id ?? "")) : null,
);
ipcMain.handle("hl:browser-open-external", async (event, url: unknown) =>
  mainWindowSender(event) ? await browserController.openExternal(String(url ?? "")) : false,
);
ipcMain.handle("hl:browser-set-bounds", (event, value: unknown) => {
  if (!mainWindowSender(event)) return false;
  const bounds = parseBrowserBounds(value);
  if (!bounds) return false;
  browserController.setBounds(bounds);
  return true;
});
ipcMain.handle("hl:browser-spaces", (event) =>
  mainWindowSender(event) ? browserController.listSpaces({}) : [],
);
ipcMain.handle("hl:browser-space-select", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.selectSpace(String(id ?? "")) : null,
);
ipcMain.handle("hl:browser-space-pause", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.pauseSpace(String(id ?? "")) : false,
);
ipcMain.handle("hl:browser-space-resume", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.resumeSpace(String(id ?? "")) : false,
);
ipcMain.handle("hl:browser-space-takeover", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.takeoverSpace(String(id ?? "")) : false,
);
ipcMain.handle("hl:browser-space-close", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.closeSpace(String(id ?? ""), {}) : false,
);
ipcMain.handle("hl:browser-handoff-resolve", (event, id: unknown) =>
  mainWindowSender(event) ? browserController.resolveHandoff(String(id ?? "")) : false,
);
ipcMain.handle("hl:browser-handoff-cancel", (event, id: unknown) =>
  mainWindowSender(event)
    ? browserController.cancelHandoff(typeof id === "string" && id ? id : undefined)
    : false,
);

/** 目录选择：WSL 环境用 wsl.exe 读取发行版与 home，选中后把 UNC 转回 Linux 路径 */
ipcMain.handle(
  "hl:select-directory",
  async (event, opts: { env?: "windows" | "wsl" } = {}): Promise<{ ok: boolean; canceled: boolean; path: string; error?: string }> => {
    if (!mainWindowSender(event) || !mainWindow) return { ok: false, canceled: true, path: "" };
    const isWsl = opts.env === "wsl" && process.platform === "win32";
    let defaultPath: string | undefined;
    if (isWsl) {
      try {
        const distro = await defaultWslDistro();
        const home = wslHome(distro);
        defaultPath = `\\\\wsl$\\${distro}\\${home.replace(/\//g, "\\").replace(/^\\/, "")}`;
      } catch {
        // 取不到时用 UNC 根，仍可浏览
        defaultPath = "\\\\wsl$";
      }
    }
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: isWsl ? "选择 WSL 中的工作目录" : "选择工作目录",
        properties: ["openDirectory"],
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: true, canceled: true, path: "" };
      }
      const picked = result.filePaths[0] ?? "";
      const pathValue = isWsl ? uncToLinux(picked) || picked : picked;
      return { ok: true, canceled: false, path: pathValue };
    } catch (error) {
      return { ok: false, canceled: false, path: "", error: error instanceof Error ? error.message : String(error) };
    }
  },
);

function detectWslDistro(): string {
  try {
    const out = execFileSync("wsl.exe", ["-l", "-v"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
    const line = out.replace(/\0/g, "").split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")).find((l) => /^\*\s+\S+/.test(l));
    return line?.match(/^\*\s+(\S+)/)?.[1] ?? "Ubuntu";
  } catch {
    return "Ubuntu";
  }
}

/** 目录选择器与内嵌 host 共用设置：优先读取本机 settings.json 的 runtime.wslDistro，旧环境变量兜底 */
async function defaultWslDistro(): Promise<string> {
  try {
    const file = path.join(desktopHostDataDir(), "settings.json");
    const raw = JSON.parse(await readFile(file, "utf8")) as {
      runtime?: { wslDistro?: unknown };
    };
    if (raw?.runtime && typeof raw.runtime === "object" && typeof raw.runtime.wslDistro === "string") {
      const saved = raw.runtime.wslDistro.trim();
      return saved || detectWslDistro();
    }
  } catch {
    // 没有本地设置文件时回退环境变量/系统默认
  }
  if (process.env.HL_WSL_DISTRO?.trim()) return process.env.HL_WSL_DISTRO.trim();
  return detectWslDistro();
}

function wslHome(distro: string): string {
  try {
    const out = execFileSync("wsl.exe", ["-d", distro, "--", "sh", "-c", 'printf %s "$HOME"'], {
      encoding: "utf8", windowsHide: true, timeout: 8000,
    });
    const value = (out ?? "").trim();
    return value.startsWith("/") ? value : `/home/${os.userInfo().username}`;
  } catch {
    return `/home/${os.userInfo().username}`;
  }
}

function uncToLinux(value: string): string {
  const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(\\.*)?$/.exec(value);
  if (!match) return "";
  return (match[2] ?? "").replace(/\\/g, "/") || "/";
}

ipcMain.handle("hl:connect", async (event, input: unknown) => {
  if (!connectWindow || event.sender.id !== connectWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  const result = await connectToHost(typeof input === "string" ? input : "");
  if (!result.ok) return result;
  await finishConnect(result.baseUrl);
  return { ok: true };
});

ipcMain.handle("hl:setup-test-gateway", async (event, input: unknown) => {
  if (!setupWindow || event.sender.id !== setupWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  try {
    const raw = (input ?? {}) as Record<string, unknown>;
    const verified = await verifyGatewayAccount({
      url: raw.url,
      username: raw.username,
      password: raw.password,
      caCertPath: raw.caCertPath,
    });
    return {
      ok: true,
      url: verified.url,
      ...(verified.caCertPath ? { caCertPath: verified.caCertPath } : {}),
      user: { name: String(verified.user.name ?? ""), role: String(verified.user.role ?? "") },
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle("hl:save-setup", async (event, input: unknown) => {
  if (!setupWindow || event.sender.id !== setupWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  try {
    const payload = (input ?? {}) as Record<string, unknown>;
    const gatewayUsername =
      typeof payload.gatewayUsername === "string" ? payload.gatewayUsername.trim() : "";
    const gatewayPassword =
      typeof payload.gatewayPassword === "string" ? payload.gatewayPassword : "";
    let gatewayUrl =
      typeof payload.gatewayUrl === "string" && payload.gatewayUrl.trim()
        ? payload.gatewayUrl.trim()
        : "";
    let gatewayCaCertPath =
      typeof payload.caCertPath === "string" && payload.caCertPath.trim()
        ? payload.caCertPath.trim()
        : "";
    if (gatewayUrl && gatewayUsername) {
      // 保存前再验证一次，并自动记录自签 HTTPS 证书
      const verified = await verifyGatewayAccount({
        url: gatewayUrl,
        username: gatewayUsername,
        password: gatewayPassword,
        caCertPath: gatewayCaCertPath,
      });
      gatewayUrl = verified.url;
      if (verified.caCertPath) gatewayCaCertPath = verified.caCertPath;
    }
    await saveSetupConfig({
      ...payload,
      workspace:
        typeof payload.workspace === "string" && payload.workspace.trim()
          ? payload.workspace
          : "~/.hl/workspace",
    });
    // 明确记录本次初始化选择的运行模式：未连接 Gateway 就是本地匿名模式，不再自动补默认 Gateway。
    await writeClientConfig({ connectionMode: gatewayUrl ? "gateway-host" : "local" });
    if (gatewayUrl) {
      const saved = await saveGatewayConfig({
        url: gatewayUrl,
        caCertPath: gatewayCaCertPath,
      });
      if (!saved.ok) throw new Error(saved.message || "Gateway 配置无效");
      await loadGatewayConfig();
    } else {
      clearGatewayEnv();
    }
    await runEmbedded(
      gatewayUrl && gatewayUsername && gatewayPassword
        ? { username: gatewayUsername, password: gatewayPassword }
        : undefined,
    );
    const win = setupWindow;
    setupWindow = null;
    if (win && !win.isDestroyed()) win.close();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle("hl:connect-existing", async (event) => {
  if (!setupWindow || event.sender.id !== setupWindow.webContents.id) {
    return { ok: false };
  }
  const win = setupWindow;
  setupWindow = null;
  if (win && !win.isDestroyed()) win.close();
  openConnect("");
  return { ok: true };
});

// ---- Gateway 远程客户端（连接账号名下的其他电脑）----

function remoteWindowSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return Boolean(remoteWindow && !remoteWindow.isDestroyed() && event.sender.id === remoteWindow.webContents.id);
}

ipcMain.handle("hl:remote-open", async (event) => {
  const fromSetup = Boolean(setupWindow && !setupWindow.isDestroyed() && event.sender.id === setupWindow.webContents.id);
  const fromMain = mainWindowSender(event);
  if (!fromSetup && !fromMain) return { ok: false, message: "非法请求" };
  if (fromSetup && setupWindow && !setupWindow.isDestroyed()) {
    const win = setupWindow;
    setupWindow = null;
    win.close();
  }
  openRemoteSelector();
  return { ok: true };
});

ipcMain.handle("hl:remote-status", async (event) => {
  if (!remoteWindowSender(event) && !mainWindowSender(event)) {
    return { configured: false, defaultEntryUrl: DEFAULT_REMOTE_ENTRY_URL, loggedIn: false };
  }
  return await remotePortalStatus();
});

ipcMain.handle("hl:remote-login", async (event, input: unknown) => {
  if (!remoteWindowSender(event)) return { ok: false, message: "非法请求" };
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return await remoteLogin({
    entryUrl: raw.entryUrl,
    username: raw.username,
    password: raw.password,
    caCertPath: raw.caCertPath,
  });
});

ipcMain.handle("hl:remote-select-host", async (event, hostId: unknown) => {
  if (!remoteWindowSender(event)) return { ok: false, message: "非法请求" };
  return await remoteSelectHost(hostId);
});

ipcMain.handle("hl:remote-selector-open", async (event) => {
  if (!remoteClientMode || !mainWindowSender(event)) return { ok: false, message: "非法请求" };
  openRemoteSelector();
  return { ok: true };
});

ipcMain.handle("hl:remote-logout", async (event) => {
  const fromSelector = remoteWindowSender(event);
  const fromRemoteMain = remoteClientMode && mainWindowSender(event) && !fromSelector;
  if (!fromSelector && !fromRemoteMain) return { ok: false, message: "非法请求" };
  const result = await remoteLogout();
  if (fromRemoteMain) {
    setTimeout(() => {
      const old = mainWindow;
      mainWindow = null;
      openRemoteSelector();
      if (old && !old.isDestroyed()) old.destroy();
    }, 120);
  }
  return result;
});

ipcMain.handle("hl:remote-use-local", async (event) => {
  const fromSelector = remoteWindowSender(event);
  const fromRemoteMain = remoteClientMode && mainWindowSender(event) && !fromSelector;
  if (!fromSelector && !fromRemoteMain) return { ok: false, message: "非法请求" };
  await writeClientConfig({ connectionMode: "local" });
  // 重启回本机匿名模式：不保留本机 Host 绑定/登录要求，也不删除已有的 Gateway 配置记录。
  setTimeout(() => hardQuit(true), 120);
  return { ok: true };
});

// 本机 Host 界面（登录页 / 全局设置）直接切回本地匿名模式：保留 Gateway 配置记录，仅改运行模式并重启
ipcMain.handle("hl:use-local-mode", async (event) => {
  if (!mainWindowSender(event)) return { ok: false, message: "非法请求" };
  await writeClientConfig({ connectionMode: "local" });
  setTimeout(() => hardQuit(true), 120);
  return { ok: true };
});

// 本地匿名模式切回 Gateway 本机 Host 模式：需要已有保存的 Gateway 配置，重启后进入登录页
ipcMain.handle("hl:use-gateway-host-mode", async (event) => {
  if (!mainWindowSender(event)) return { ok: false, message: "非法请求" };
  const config = await readClientConfig();
  if (!config.gateway?.url) {
    return { ok: false, message: "尚未保存 Gateway 账号配置，请先在首次配置向导中填写 Gateway 地址与账号" };
  }
  await writeClientConfig({ connectionMode: "gateway-host" });
  setTimeout(() => hardQuit(true), 120);
  return { ok: true };
});

ipcMain.handle("hl:remote-close", async (event) => {
  if (!remoteWindowSender(event)) return { ok: false, message: "非法请求" };
  const win = remoteWindow;
  remoteWindow = null;
  if (win && !win.isDestroyed()) win.close();
  return { ok: true };
});

ipcMain.on("hl:notify", (event, payload: unknown) => {
  if (!remoteClientMode || !mainWindowSender(event) || !Notification.isSupported()) return;
  const raw = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const title = typeof raw.title === "string" ? raw.title.slice(0, 120) : WINDOW_TITLE;
  const body = typeof raw.body === "string" ? raw.body.slice(0, 500) : "";
  try {
    const notification = new Notification({ title: title || WINDOW_TITLE, body });
    notification.on("click", showMainWindow);
    notification.show();
  } catch {
    // 通知失败不影响主流程
  }
});

// ---- Gateway 统一账号配置（桌面端设置）----

ipcMain.handle("hl:gateway-status", async () => {
  const gateway = (await readClientConfig()).gateway;
  return {
    configured: Boolean(gateway?.url),
    ...(gateway?.url ? { url: gateway.url } : {}),
    ...(gateway?.caCertPath ? { caCertPath: gateway.caCertPath } : {}),
    ...(gateway?.hostId ? { hostId: gateway.hostId } : {}),
  };
});

ipcMain.handle("hl:gateway-save", async (event, input: unknown) => {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const saved = await saveGatewayConfig({ url: raw.url, caCertPath: raw.caCertPath });
  if (!saved.ok) return { ok: false, message: saved.message };
  setTimeout(() => hardQuit(true), 400);
  return { ok: true, restarting: true };
});

ipcMain.handle("hl:gateway-choose-ca", async (event) => {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    return { ok: false, canceled: true, path: "" };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择 Gateway 根证书 (PEM/CRT)",
    properties: ["openFile"],
    filters: [{ name: "证书", extensions: ["pem", "crt", "cer"] }],
  });
  if (result.canceled || result.filePaths.length === 0) return { ok: true, canceled: true, path: "" };
  return { ok: true, canceled: false, path: result.filePaths[0] ?? "" };
});

ipcMain.handle("hl:gateway-reset", async (event) => {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  const current = (await readClientConfig()).gateway;
  if (current?.url) {
    await writeClientConfig({
      gateway: {
        url: current.url,
        ...(current.caCertPath ? { caCertPath: current.caCertPath } : {}),
      },
    });
  }
  await rm(desktopHostIdentityFile(), { force: true }).catch(() => undefined);
  delete process.env.HL_GATEWAY_HOST_ID;
  delete process.env.HL_GATEWAY_HOST_SECRET;
  delete process.env.HL_GATEWAY_HOST_ENDPOINT;
  try {
    await session.defaultSession.clearStorageData({ storages: ["cookies"] });
  } catch {
    // 清理 cookie 失败时仍重新启动，页面登录态会被 Host 拒绝
  }
  setTimeout(() => hardQuit(true), 300);
  return { ok: true };
});

// macOS 在 ready 之前就可能派发 open-file，必须先注册监听
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  queueOpenFiles([filePath]);
});

const elevationResult =
  process.platform === "win32" && app.isPackaged ? ensureWindowsAdministrator() : "ok";
if (elevationResult === "relaunch") {
  app.exit(0);
} else if (elevationResult === "failed" || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    queueOpenFiles(extractOpenFilePaths(argv, isLocalFile));
    const win = mainWindow ?? connectWindow;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.on("window-all-closed", () => {
    if (!tray || quitting || (!embeddedHost && !remoteClientMode && !embeddedRestartTimer)) app.quit();
  });

  app.on("activate", showMainWindow);

  app.on("before-quit", (event) => {
    avatarController?.dispose();
    screenshotController?.dispose();
    cancelEmbeddedRestart();
    if (quitting || !embeddedHost) return;
    event.preventDefault();
    quitting = true;
    globalShortcut.unregisterAll();
    const closing = embeddedHost;
    embeddedHost = null;
    void closing.close().finally(() => app.quit());
  });

  void app.whenReady().then(async () => {
    installCertificateVerifyProc();
    // 桌面键鼠操作需要辅助功能权限。开发模式没有独立 .app 图标可手动授权，
    // 用 Electron 官方 API 让系统弹出授权窗；用户允许后，本进程及其 spawn 的
    // CGEvent helper 才能注入键鼠（否则 osascript 报 1002、CGEvent 被静默丢弃）。
    if (process.platform === "darwin") {
      const trusted = systemPreferences.isTrustedAccessibilityClient(true);
      process.stdout.write(`[desktop] 辅助功能权限（键鼠操作）：${trusted ? "已授权" : "未授权，已弹出授权请求"}\n`);
    }
    // 渲染层的截图按钮走 getDisplayMedia，Electron 需要主进程提供捕获源。
    // 只授权应用自身页面且由用户手势发起的请求，避免内嵌浏览器里的第三方页面静默截屏。
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      const origin = request.frame?.origin ?? request.securityOrigin;
      const originOf = (url: string): string => {
        try { return new URL(url).origin; } catch { return ""; }
      };
      const allowed = new Set(
        [mainWindow?.webContents.getURL() ?? "", devUiUrl ?? ""]
          .map(originOf)
          .filter(Boolean),
      );
      if (!request.userGesture || !allowed.has(origin)) {
        callback(null);
        return;
      }
      void desktopCapturer
        .getSources({ types: ["screen"], fetchWindowIcons: false })
        .then((sources) => {
          const source = sources.find((entry) => entry.id.startsWith("screen")) ?? sources[0];
          callback(source ? { video: source } : null);
        })
        .catch(() => callback(null));
    });
    // 语音通话需要麦克风（getUserMedia）：只对受信 Host / 桌面自带页面放行 media，其余权限一律拒绝，
    // 避免内嵌浏览器里的第三方页面或非受信来源静默申请设备权限。
    const originOfUrl = (url: string): string => {
      try { return new URL(url).origin; } catch { return ""; }
    };
    const trustedMediaOrigin = (origin: string): boolean => {
      if (!origin) return false;
      const allowed = new Set(
        [
          mainWindow?.webContents.getURL() ?? "",
          overlayWindow?.webContents.getURL() ?? "",
          avatarController?.getWindowUrl() ?? "",
          activeHostUrl,
          devUiUrl ?? "",
        ]
          .map(originOfUrl)
          .filter(Boolean),
      );
      return allowed.has(origin);
    };
    const isMediaPermission = (permission: string): boolean =>
      permission === "media" || permission === "display-capture";
    const isClipboardPermission = (permission: string): boolean =>
      permission === "clipboard-read" ||
      permission === "clipboard-sanitized-write" ||
      permission === "clipboard-write";
    const trustedMediaRequest = (
      webContents: Electron.WebContents | null,
      requestingOrigin: string,
      securityOrigin?: string,
    ): boolean => {
      if (trustedMediaOrigin(requestingOrigin)) return true;
      if (securityOrigin && trustedMediaOrigin(securityOrigin)) return true;
      if (!webContents || webContents.isDestroyed()) return false;
      return trustedMediaOrigin(originOfUrl(webContents.getURL()));
    };
    session.defaultSession.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin, details) => {
        // 剪贴板复制（navigator.clipboard.writeText）也需要权限放行，否则按钮点击会被静默拒绝
        if (!isMediaPermission(permission) && !isClipboardPermission(permission)) return false;
        return trustedMediaRequest(webContents, requestingOrigin, details?.securityOrigin);
      },
    );
    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        if (!isMediaPermission(permission) && !isClipboardPermission(permission)) {
          callback(false);
          return;
        }
        const securityOrigin =
          details && "securityOrigin" in details && typeof details.securityOrigin === "string"
            ? details.securityOrigin
            : undefined;
        callback(trustedMediaRequest(webContents, "", securityOrigin));
      },
    );

    type MediaKind = "microphone" | "camera" | "screen";
    const parseMediaKind = (value: unknown): MediaKind | null =>
      value === "microphone" || value === "camera" || value === "screen" ? value : null;
    const mediaSenderTrusted = (event: Electron.IpcMainInvokeEvent): boolean => {
      let url = event.senderFrame?.url ?? "";
      try {
        if (!url && !event.sender.isDestroyed()) url = event.sender.getURL();
      } catch {
        // ignore destroyed sender
      }
      return trustedMediaOrigin(originOfUrl(url));
    };
    ipcMain.handle("hl:media-status", async (event, rawKind: unknown) => {
      if (!mediaSenderTrusted(event)) return { ok: false, message: "非法请求" };
      const kind = parseMediaKind(rawKind);
      if (!kind) return { ok: false, message: "无效的媒体类型" };
      try {
        return { ok: true, status: systemPreferences.getMediaAccessStatus(kind) };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    });
    ipcMain.handle("hl:media-request-access", async (event, rawKind: unknown) => {
      if (!mediaSenderTrusted(event)) return { ok: false, message: "非法请求" };
      const kind = parseMediaKind(rawKind);
      if (!kind) return { ok: false, message: "无效的媒体类型" };
      if (kind === "screen") return { ok: true, granted: true, status: "granted" };
      try {
        if (process.platform === "darwin") {
          const before = systemPreferences.getMediaAccessStatus(kind);
          if (before === "not-determined" || before === "unknown") {
            const granted = await systemPreferences.askForMediaAccess(kind);
            return {
              ok: true,
              granted,
              status: systemPreferences.getMediaAccessStatus(kind),
            };
          }
          return { ok: true, granted: before === "granted", status: before };
        }
        const status = systemPreferences.getMediaAccessStatus(kind);
        return {
          ok: true,
          granted: status !== "denied" && status !== "restricted",
          status,
        };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    });
    ipcMain.handle("hl:media-open-settings", async (event, rawKind: unknown) => {
      if (!mediaSenderTrusted(event)) return { ok: false, message: "非法请求" };
      const kind = parseMediaKind(rawKind);
      if (!kind) return { ok: false, message: "无效的媒体类型" };
      let target = "";
      if (process.platform === "win32") {
        target =
          kind === "microphone"
            ? "ms-settings:privacy-microphone"
            : kind === "camera"
              ? "ms-settings:privacy-camera"
              : "ms-settings:privacy-screenshots";
      } else if (process.platform === "darwin") {
        target =
          kind === "microphone"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
            : kind === "camera"
              ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"
              : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
      } else {
        return { ok: false, message: "当前系统请手动打开系统隐私设置" };
      }
      try {
        await shell.openExternal(target);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    });
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    screenshotController = createScreenshotController({
      preloadPath: SCREENSHOT_PRELOAD,
      getUiBaseUrl: () => currentUiBaseUrl(),
      getTargetWindow: () => mainWindow,
      showMainWindow,
    });
    avatarController = createAvatarController({
      preloadPath: AVATAR_PRELOAD,
      getBaseUrl: () => {
        if (remoteClientMode || !mainWindow || mainWindow.isDestroyed()) return null;
        return currentUiBaseUrl();
      },
      getPreferences: () => desktopPreferences,
      updatePreferences: updateDesktopPreferences,
      showMainWindow,
      refreshTrayMenu,
    });
    // 全局快捷键唤起/收起桌面悬浮远程桌面窗（Skydive 风格）与桌面形象「悦悦」
    try {
      globalShortcut.register("CommandOrControl+Shift+D", () => toggleDesktopOverlay());
      globalShortcut.register("CommandOrControl+Shift+Y", () => {
        void avatarController?.toggleVisible();
      });
      // 微信同款截图热键 Alt+A；被占用时退回 Ctrl+Shift+A
      let screenshotHotkeyBound = false;
      try {
        screenshotHotkeyBound = globalShortcut.register("Alt+A", triggerScreenshot);
      } catch {
        screenshotHotkeyBound = false;
      }
      if (!screenshotHotkeyBound) {
        try {
          globalShortcut.register("CommandOrControl+Shift+A", triggerScreenshot);
        } catch {
          // 快捷键被占用时忽略，仍可从托盘或输入框按钮截图
        }
      }
    } catch {
      // 快捷键被占用时忽略，仍可从 IPC 入口打开
    }
    // 未打包启动会使用 Electron 默认 Dock 图标，这里统一指定项目图标（打包时也一致）。
    if (process.platform === "darwin" && app.dock) app.dock.setIcon(APP_ICON_PNG);
    createTray();
    setupAutoUpdater();
    try {
      await bootstrap();
      queueOpenFiles(extractOpenFilePaths(process.argv, isLocalFile));
      // 启动后静默检查一次，避免和首屏加载抢资源
      setTimeout(() => void checkForUpdates(false), 8000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write("[desktop] startup failed: " + message + "\n");
      dialog.showErrorBox("HL Agents 启动失败", message);
      quitting = true;
      if (embeddedHost) {
        const closing = embeddedHost;
        embeddedHost = null;
        await closing.close().catch(() => undefined);
      }
      app.quit();
    }
  });
}
