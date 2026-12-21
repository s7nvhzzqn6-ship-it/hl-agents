import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { createProvider } from "@hl/ai";
import { createFileLogger, ensureWorkspace, loadConfig, type BrowserControl } from "@hl/harness";
import { startWebServer, type RunningWebServer, type WebServerOptions } from "@hl/host";
import { providerSupportsImages } from "@hl/contracts";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");
const DEFAULT_PORT = 8787;

function resolveUiDist(): string {
  // utilityProcess 里没有 app 对象；主进程通过环境变量传入已解析好的路径与打包信息
  const explicit = process.env.HL_DESKTOP_UI_DIST;
  if (explicit && existsSync(path.join(explicit, "index.html"))) return explicit;
  const packaged = process.env.HL_DESKTOP_PACKAGED === "1";
  const resources = process.env.HL_DESKTOP_RESOURCES ?? process.resourcesPath ?? "";
  const appPath = process.env.HL_DESKTOP_APP_PATH ?? REPO_ROOT;
  const candidates = packaged
    ? [
        // electron-builder extraResources: resources/apps/web/dist
        path.join(resources, "apps/web/dist"),
        // asar 内布局，兼容把界面直接打进 app 的打包方式
        path.join(appPath, "apps/web/dist"),
      ]
    : [path.join(REPO_ROOT, "apps/web/dist")];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  throw new Error(
    "找不到 Web 界面构建产物：" +
      candidates.join("、") +
      "\n先运行 pnpm web:build，或用 pnpm desktop:dev 开发模式。",
  );
}

function parsePort(): number {
  const raw = Number(process.env.HL_DESKTOP_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(raw) || raw < 0 || raw > 65535) return DEFAULT_PORT;
  return raw;
}

/** bash 工具需要 PATH 里有 bash；Windows 上装了 Git Bash 就能用 */
function bashAvailable(): boolean {
  if (process.platform !== "win32") return true;
  try {
    execFileSync("where.exe", ["bash"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** 把设置写回配置文件，保留其它字段；重启应用后生效 */
async function writeConfigValue(patch: Record<string, unknown>): Promise<void> {
  const target =
    process.env.HL_DESKTOP_CONFIG ??
    path.join(process.env.HL_HOME ?? path.join(os.homedir(), ".hl"), "config.yaml");
  let raw: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(await readFile(target, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    // 配置文件不存在时从空对象开始
  }
  Object.assign(raw, patch);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, stringifyYaml(raw), { mode: 0o600 });
}

/** 内嵌模式：在 utilityProcess 中跑 host，窗口加载它托管的同一份 UI */
export async function startEmbeddedHost(options: {
  devUiUrl?: string;
  version?: string;
  browserControl?: BrowserControl;
  /** 键鼠注入代理：由 Electron 主进程执行，绕开 utilityProcess 的 TCC 限制 */
  computerInputControl?: WebServerOptions["computerInputControl"];
  updater?: WebServerOptions["updater"];
  relaunch?: () => void;
}): Promise<RunningWebServer> {
  // 桌面壳不依赖启动目录：默认以 <HL_HOME|~/.hl>/workspace 为配置/工作区基准
  // （host 禁止把 / 或 $HOME 当工作区，从安装目录启动也不能落到程序目录）
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  const baseCwd = process.env.HL_DESKTOP_CWD ?? path.join(home, "workspace");
  // 桌面端允许首次启动没有 Key：主界面和本地服务照常启动，
  // 用户在「全局设置 → 模型」里补上 Key 后即可对话。
  const config = await loadConfig({
    path: process.env.HL_DESKTOP_CONFIG,
    cwd: baseCwd,
    allowMissingApiKey: true,
  });
  await ensureWorkspace(config);
  const lanEnabled = config.lan === true || process.env.HL_DESKTOP_LAN === "1";
  const provider = createProvider({
    provider: config.provider ?? "deepseek",
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    supportsImages: providerSupportsImages(config.provider ?? "deepseek", config.model),
    temperature: config.temperature,
    maxTokens: config.maxOutputTokens,
    timeoutMs: config.timeoutMs,
  });

  const serverOptions = {
    config,
    provider,
    // bash 工具依赖 PATH 里的 bash（Windows 上由 Git Bash 提供）；没有就关掉
    allowBash: process.env.HL_DESKTOP_BASH === "0" ? false : bashAvailable(),
    // 用户要求默认直接执行，不再逐次弹危险操作确认。
    requireToolApproval: false,
    browserControl: options.browserControl,
    computerInputControl: options.computerInputControl,
    port: parsePort(),
    // 手机扫码连接需要 host 监听局域网；默认仍只绑 loopback，显式 opt-in 才开放
    ...(lanEnabled ? { host: "0.0.0.0" } : {}),
    // 开发模式页面由 Vite 提供；生产模式由 host 直接托管构建产物
    staticDir: options.devUiUrl ? undefined : resolveUiDist(),
    // 便携/冒烟场景可把会话数据指到别处
    dataDir: process.env.HL_DESKTOP_DATA_DIR,
    logger: createFileLogger(path.join(config.home ?? home, "logs")),
    // Windows 通知助手只在 Windows 上有意义
    autoStartBridge: process.platform === "win32",
    version: options.version,
    updater: options.updater,
    // 云端映射地址：加入 Host 白名单并用于配对链接（不改变内部 bootstrap）
    ...(process.env.HL_DESKTOP_REMOTE_URL
      ? { remoteBaseUrl: process.env.HL_DESKTOP_REMOTE_URL }
      : {}),
    lan: {
      enabled: lanEnabled,
      set: async (enabled: boolean) => {
        await writeConfigValue({ lan: enabled });
      },
      // 重启必须回到主进程执行；utilityProcess 启动时总会传入该回调
      relaunch: options.relaunch ?? (() => undefined),
    },
    home: {
      current: config.home ?? home,
      defaultPath: path.join(os.homedir(), ".hl"),
      set: async (value: string) => {
        await writeConfigValue({ home: value });
      },
    },
  };

  try {
    return await startWebServer(serverOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("EADDRINUSE")) throw error;
    // 端口被占用时退回随机端口，不改动其它实例
    return startWebServer({ ...serverOptions, port: 0 });
  }
}
