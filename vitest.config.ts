import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

/**
 * 把 @hl/* 工作区包直接指向 packages/<name>/src，避免 Windows 上 node_modules
 * 里的拍平副本过期导致测试跑旧代码。子路径导出（如 @hl/client/core）一并映射。
 */
function workspaceSourceAliases(): Array<{ find: RegExp; replacement: string }> {
  const packagesDir = path.join(root, "packages");
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const pkgFile = path.join(dir, "package.json");
    if (!existsSync(pkgFile)) continue;
    let pkg: { name?: unknown; exports?: Record<string, unknown> };
    try {
      pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { name?: unknown; exports?: Record<string, unknown> };
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || !pkg.name.startsWith("@hl/")) continue;
    const exportsField = pkg.exports ?? { ".": "./src/index.ts" };
    for (const [subpath, target] of Object.entries(exportsField)) {
      const targetPath =
        typeof target === "string"
          ? target
          : target && typeof target === "object"
            ? (target as { import?: unknown; types?: unknown }).import ??
              (target as { types?: unknown }).types
            : undefined;
      if (typeof targetPath !== "string") continue;
      const resolved = path.resolve(dir, targetPath);
      if (!existsSync(resolved)) continue;
      const specifier = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      aliases.push({ find: new RegExp(`^${escaped}$`), replacement: resolved });
    }
  }
  return aliases;
}

// Node 测试通过 workspace-ts-loader 把 .ps1/.cs 当文本模块加载；Vitest/Vite 需要显式插件保持同样语义。
const rawScriptPlugin = {
  name: "hl-raw-script-assets",
  enforce: "pre" as const,
  load(id: string) {
    const file = id.split("?")[0] ?? id;
    if (!/\.(ps1|cs|py|sh|swift|txt|md|sql)$/i.test(file)) return null;
    return `export default ${JSON.stringify(readFileSync(file, "utf8"))};`;
  },
};

const sharedPlugins: ViteUserConfig["plugins"] = [rawScriptPlugin];
const reportDir = process.env.HL_TEST_REPORT_DIR?.trim();

function workerCount(envName: string, fallback: number | string): number | string {
  const raw = process.env[envName];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const reporters = reportDir
  ? [
      "default",
      ["json", { outputFile: `${reportDir}/report.json` }],
      ["junit", { outputFile: `${reportDir}/junit.xml` }],
    ]
  : ["default"];

const sharedNode = {
  environment: "node" as const,
  setupFiles: ["./tests/setup/node-setup.ts"],
  pool: "forks" as const,
};

export default defineConfig({
  plugins: sharedPlugins,
  resolve: {
    alias: workspaceSourceAliases(),
  },
  test: {
    reporters,
    projects: [
      {
        test: {
          ...sharedNode,
          name: "unit",
          root,
          include: ["tests/unit/**/*.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 15_000,
          teardownTimeout: 10_000,
          maxWorkers: workerCount("HL_UNIT_WORKERS", 8),
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...sharedNode,
          name: "contract",
          root,
          include: ["tests/contract/**/*.test.ts"],
          testTimeout: 20_000,
          hookTimeout: 15_000,
          teardownTimeout: 10_000,
          maxWorkers: workerCount("HL_UNIT_WORKERS", 8),
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...sharedNode,
          name: "e2e",
          root,
          include: ["tests/e2e/**/*.test.ts"],
          testTimeout: 90_000,
          hookTimeout: 30_000,
          teardownTimeout: 15_000,
          // e2e 文件各自独立进程+临时目录+随机端口；默认 4 个文件级 worker（调高会因多 Host/Chromium
          // 争抢导致单测耗时膨胀，实测 4 比 2 快很多且比 6 稳）；可用 HL_E2E_WORKERS 覆盖。
          maxWorkers: workerCount("HL_E2E_WORKERS", 4),
          maxConcurrency: 4,
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          ...sharedNode,
          name: "next",
          root,
          include: ["tests/next/**/*.test.ts"],
          testTimeout: 90_000,
          hookTimeout: 30_000,
          teardownTimeout: 15_000,
          // 与 e2e 共用重型组，避免同时起过多 Chromium + Host
          maxWorkers: workerCount("HL_E2E_WORKERS", 4),
          sequence: { groupOrder: 1 },
        },
      },
      "./packages/client-next/vitest.config.ts",
    ],
  },
});


