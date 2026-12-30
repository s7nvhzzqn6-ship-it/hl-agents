import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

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
    alias: [
      // root package.json 未声明 @hl/transport，但单测直接从源码导入；避免依赖 workspace 链接
      {
        find: /^@hl\/transport$/,
        replacement: fileURLToPath(new URL("./packages/transport/src/index.ts", import.meta.url)),
      },
    ],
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


