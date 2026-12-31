import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PluginManifest } from "@hl/agent-core";
import { SMART_HOME_MANIFEST } from "@hl/plugin-smart-home";

/** 内置插件描述符：manifest 由宿主直接注入，运行时命令由宿主解析 */
export interface BuiltinPluginDescriptor {
  manifest: PluginManifest;
  /** iframe 模式静态 UI 根目录；component 模式无需提供 */
  staticUiDir?: string;
  resolveRuntime(): {
    command: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
  };
}

/**
 * 解析启动内置插件子进程时要透传的 Node execArgv：
 * 对 `--import <relative>` 的 loaders 路径相对 cwd 解析为绝对路径（存在时），
 * 其它参数原样保留，保证在 TS 直接运行环境下子进程也能加载 .ts 入口。
 */
export function resolvedExecArgv(
  argv: readonly string[] = process.execArgv,
  cwd: string = process.cwd(),
): string[] {
  const result: string[] = [];
  const resolveImportTarget = (target: string): string => {
    if (target.startsWith("--")) return target;
    // Windows 绝对路径（如 D:\...）直接放进 --import 会被 Node 当作非法 URL scheme；
    // 本地文件统一转成 file:// URL 再传给子进程。
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[A-Za-z]:[\\/]/.test(target)) return target;
    const resolved = path.isAbsolute(target) ? target : path.resolve(cwd, target);
    return existsSync(resolved) ? pathToFileURL(resolved).href : target;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--import" && i + 1 < argv.length) {
      result.push(arg, resolveImportTarget(argv[i + 1]!));
      i += 1;
      continue;
    }
    if (arg.startsWith("--import=")) {
      const target = arg.slice("--import=".length);
      result.push("--import=" + resolveImportTarget(target));
      continue;
    }
    result.push(arg);
  }
  return result;
}

/**
 * 桌面端（Electron 内嵌 host）会把内置插件后端单独打包到 dist/plugins/<file>，
 * 由 embedded-host 通过 HL_BUILTIN_PLUGIN_DIR 告知产物目录；存在则优先使用打包产物，
 * 否则回退到开发态源码入口（node + TS loader）。
 */
function resolveBundledPluginEntry(fileName: string): string | null {
  const dir = process.env.HL_BUILTIN_PLUGIN_DIR?.trim();
  if (!dir) return null;
  const candidate = path.join(dir, fileName);
  return existsSync(candidate) ? candidate : null;
}

/** 源码/测试运行环境没有预注入 TS loader 时，为 .ts 内置插件入口显式补上 */
function ensureTsLoaderArgs(args: string[], entry: string): string[] {
  if (!entry.endsWith(".ts")) return args;
  if (args.some((arg) => arg.includes("workspace-ts-loader"))) return args;
  const loader = fileURLToPath(new URL("../../../../scripts/workspace-ts-loader.mjs", import.meta.url));
  return existsSync(loader) ? ["--import", pathToFileURL(loader).href, ...args] : args;
}

export function builtinPluginDescriptors(): BuiltinPluginDescriptor[] {
  return [
    {
      manifest: SMART_HOME_MANIFEST,
      resolveRuntime: () => {
        const bundled = resolveBundledPluginEntry("smart-home-server.mjs");
        if (bundled) {
          // Electron utilityProcess 里 process.execPath 是 electron 可执行文件，
          // 需要 ELECTRON_RUN_AS_NODE=1 才能作为普通 Node 子进程运行插件。
          const isElectron = Boolean(process.versions.electron);
          return {
            command: process.execPath,
            args: [bundled],
            cwd: path.dirname(bundled),
            ...(isElectron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
          };
        }
        const entry = fileURLToPath(
          new URL("../../../plugin-smart-home/src/server.ts", import.meta.url),
        );
        return {
          command: process.execPath,
          args: [...ensureTsLoaderArgs(resolvedExecArgv(), entry), entry],
          cwd: process.cwd(),
        };
      },
    },
  ];
}
