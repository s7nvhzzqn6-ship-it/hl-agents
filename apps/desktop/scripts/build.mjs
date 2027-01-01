import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

/** 把宿主视频处理依赖的 ffmpeg/ffprobe 复制到 dist/bin，供 electron-builder 作为 extraResources 打包 */
async function copyVideoBinaries(distDir) {
  const binDir = path.join(distDir, "bin");
  await mkdir(binDir, { recursive: true });
  const exe = (name) => (process.platform === "win32" ? `${name}.exe` : name);
  const pairs = [
    ["@ffmpeg-installer/ffmpeg", exe("ffmpeg")],
    ["@ffprobe-installer/ffprobe", exe("ffprobe")],
  ];
  for (const [pkg, name] of pairs) {
    try {
      const resolved = require(pkg);
      const source = typeof resolved === "string" ? resolved : resolved?.path;
      if (typeof source === "string" && source) {
        await copyFile(source, path.join(binDir, name));
      }
    } catch {
      // 可选：本机未安装时宿主仍可回退系统 ffmpeg
    }
  }
}

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(PACKAGE_DIR, "dist");

/** electron-builder 的 macOS icns 转换要求源图至少 512×512 */
async function assertAppIcon() {
  const icon = path.join(PACKAGE_DIR, "resources/icon.png");
  const data = await readFile(icon);
  if (data.length < 24 || data.toString("ascii", 1, 4) !== "PNG") {
    throw new Error(`应用图标不是有效 PNG：${icon}`);
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width < 512 || height < 512) {
    throw new Error(`应用图标至少需 512×512（macOS 打包要求），当前 ${width}×${height}`);
  }
}

/**
 * 把 Electron 主进程 + 内嵌 host 打成一个 ESM 文件，preload 单独打 CJS。
 * electron 本身保持 external，由 Electron 运行时提供；
 * host/ai/harness 是工作区 TS 源码，直接打进产物，避免运行时依赖 TS 类型剥离。
 */
export async function buildMain() {
  await assertAppIcon();
  const common = {
    absWorkingDir: PACKAGE_DIR,
    bundle: true,
    platform: "node",
    target: "node22",
    // cpu-features 是 ssh2 的可选原生加速模块，ssh2 内部用 try/catch 包裹，拿不到也能工作。
    // 它未编译出 .node 时 esbuild 无法静态解析，标为 external 让运行时按可选依赖处理。
    // sharp 同理：上传预览的可选原生图像库，源码里是 dynamic import + 失败回退原图，不打包进 bundle。
    external: ["electron", "playwright", "playwright-core", "cpu-features", "node-pty", "sharp"],
    sourcemap: true,
    loader: { ".py": "text", ".ps1": "text", ".cs": "text", ".swift": "text" },
    logLevel: "info",
  };

  await mkdir(DIST_DIR, { recursive: true });
  await copyVideoBinaries(DIST_DIR);
  await copyFile(path.join(PACKAGE_DIR, "static/connect.html"), path.join(DIST_DIR, "connect.html"));
  await copyFile(path.join(PACKAGE_DIR, "static/setup.html"), path.join(DIST_DIR, "setup.html"));
  await copyFile(path.join(PACKAGE_DIR, "static/remote.html"), path.join(DIST_DIR, "remote.html"));
  await copyFile(
    path.join(PACKAGE_DIR, "static/webrtc-peer.html"),
    path.join(DIST_DIR, "webrtc-peer.html"),
  );

  await build({
    ...common,
    entryPoints: ["src/main.ts"],
    outfile: "dist/main.mjs",
    format: "esm",
    // 打进产物的 CJS 依赖仍可能需要 require
    banner: {
      js: [
        'import { createRequire as __hlCreateRequire } from "node:module";',
        'import { fileURLToPath as __hlFileURLToPath } from "node:url";',
        'import { dirname as __hlDirname } from "node:path";',
        "const require = __hlCreateRequire(import.meta.url);",
        'const __filename = __hlFileURLToPath(import.meta.url);',
        "const __dirname = __hlDirname(__filename);",
      ].join("\n"),
    },
  });

  // 内嵌 host 单独打成 utilityProcess 入口；与主进程分离，避免写盘/Agent 计算卡住窗口
  await build({
    ...common,
    entryPoints: ["src/embedded-host.ts"],
    outfile: "dist/embedded-host.mjs",
    format: "esm",
    banner: {
      js: [
        'import { createRequire as __hlCreateRequire } from "node:module";',
        'import { fileURLToPath as __hlFileURLToPath } from "node:url";',
        'import { dirname as __hlDirname } from "node:path";',
        "const require = __hlCreateRequire(import.meta.url);",
        'const __filename = __hlFileURLToPath(import.meta.url);',
        "const __dirname = __hlDirname(__filename);",
      ].join("\n"),
    },
  });

  // 内置插件后端单独打包为独立进程入口（Electron 内嵌 host 运行的是 bundle，不能按源码相对路径启动 .ts）
  await build({
    ...common,
    entryPoints: ["../../packages/plugin-smart-home/src/server.ts"],
    outfile: "dist/plugins/smart-home-server.mjs",
    format: "esm",
  });

  // sandbox: true 的 preload 必须是 CommonJS
  await build({
    ...common,
    entryPoints: ["src/preload.ts"],
    outfile: "dist/preload.cjs",
    format: "cjs",
  });

  // 远端 Gateway 客户端窗口的最小安全桥（只暴露连接管理、通知与主题）
  await build({
    ...common,
    entryPoints: ["src/remote-preload.ts"],
    outfile: "dist/remote-preload.cjs",
    format: "cjs",
  });

  // 桌面虚拟形象「悦悦」窗口专用 preload
  await build({
    ...common,
    entryPoints: ["src/avatar-preload.ts"],
    outfile: "dist/avatar-preload.cjs",
    format: "cjs",
  });

  // 桌面原生截图覆盖层专用 preload（只暴露帧接收与确认/取消）
  await build({
    ...common,
    entryPoints: ["src/screenshot-overlay-preload.ts"],
    outfile: "dist/screenshot-preload.cjs",
    format: "cjs",
  });

  // 隐藏 WebRTC peer 窗口的最小安全桥（只暴露请求/命令/事件转发）
  await build({
    ...common,
    entryPoints: ["src/webrtc-peer-preload.ts"],
    outfile: "dist/webrtc-peer-preload.cjs",
    format: "cjs",
  });
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await buildMain();
  process.stdout.write(
    "[desktop] built dist/main.mjs + dist/preload.cjs + dist/screenshot-preload.cjs + dist/avatar-preload.cjs + dist/webrtc-peer-preload.cjs\n",
  );
}
