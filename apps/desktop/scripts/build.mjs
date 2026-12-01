import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(PACKAGE_DIR, "dist");

/**
 * 把 Electron 主进程 + 内嵌 host 打成一个 ESM 文件，preload 单独打 CJS。
 * electron 本身保持 external，由 Electron 运行时提供；
 * host/ai/harness 是工作区 TS 源码，直接打进产物，避免运行时依赖 TS 类型剥离。
 */
export async function buildMain() {
  const common = {
    absWorkingDir: PACKAGE_DIR,
    bundle: true,
    platform: "node",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
    logLevel: "info",
  };

  await mkdir(DIST_DIR, { recursive: true });
  await copyFile(path.join(PACKAGE_DIR, "static/connect.html"), path.join(DIST_DIR, "connect.html"));
  await copyFile(path.join(PACKAGE_DIR, "static/setup.html"), path.join(DIST_DIR, "setup.html"));

  await build({
    ...common,
    entryPoints: ["src/main.ts"],
    outfile: "dist/main.mjs",
    format: "esm",
    // 打进产物的 CJS 依赖仍可能需要 require
    banner: {
      js: [
        'import { createRequire as __hlCreateRequire } from "node:module";',
        "const require = __hlCreateRequire(import.meta.url);",
      ].join("\n"),
    },
  });

  // sandbox: true 的 preload 必须是 CommonJS
  await build({
    ...common,
    entryPoints: ["src/preload.ts"],
    outfile: "dist/preload.cjs",
    format: "cjs",
  });
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await buildMain();
  process.stdout.write("[desktop] built dist/main.mjs + dist/preload.cjs\n");
}
