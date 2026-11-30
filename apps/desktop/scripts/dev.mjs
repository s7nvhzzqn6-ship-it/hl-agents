import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMain } from "./build.mjs";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");
const VITE_URL = "http://127.0.0.1:5173";
// Windows 下 Node 不会自动补 .cmd；pnpm 的启动器是 pnpm.cmd
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const electronPath = (await import("electron")).default;

function log(message) {
  process.stdout.write("[desktop] " + message + "\n");
}

async function waitFor(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      await res.text();
      return;
    } catch {
      if (Date.now() > deadline) throw new Error("Vite 未在超时内启动：" + url);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
}

const vite = spawn(PNPM, ["--dir", "apps/web", "dev", "--host", "127.0.0.1", "--port", "5173", "--strictPort"], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: process.env,
  detached: process.platform !== "win32",
  // Node 22+ 不再允许直接 spawn .cmd，Windows 下交给 shell 解析
  shell: process.platform === "win32",
});

let exiting = false;
function stopVite() {
  if (!vite.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(vite.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // pnpm 会再拉一层子进程，整组结束避免残留 Vite 占着 5173
      process.kill(-vite.pid, "SIGTERM");
    }
  } catch {
    // 已经退出
  }
}

function shutdown(code) {
  if (exiting) return;
  exiting = true;
  stopVite();
  process.exit(code ?? 0);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
vite.on("exit", (code) => {
  if (!exiting) {
    log("Vite 退出（" + code + "），同时停止桌面壳");
    shutdown(code ?? 0);
  }
});

try {
  await waitFor(VITE_URL);
  log("Vite 就绪：" + VITE_URL);
  await buildMain();
} catch (error) {
  process.stderr.write("[desktop] " + (error instanceof Error ? error.message : String(error)) + "\n");
  shutdown(1);
}

// root 下 Chromium 需要 --no-sandbox；Windows/macOS 不需要也不该带
const electronArgs = [];
if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
  electronArgs.push("--no-sandbox");
}
electronArgs.push(PACKAGE_DIR);

const childEnv = {
  ...process.env,
  HL_DESKTOP_UI_URL: VITE_URL,
  HL_DESKTOP_MODE: "embedded",
};
// 开发模式以仓库为工作区；host 会合并 ~/.hl/config.yaml 与仓库 .hl/config.yaml，
// 所以 key 放全局配置或环境变量都能用，不必再指定 HL_DESKTOP_CONFIG。
if (existsSync(path.join(REPO_ROOT, ".hl", "config.yaml"))) {
  childEnv.HL_DESKTOP_CWD ??= REPO_ROOT;
}

const child = spawn(electronPath, electronArgs, {
  cwd: PACKAGE_DIR,
  stdio: "inherit",
  env: childEnv,
});
child.on("exit", (code) => shutdown(code ?? 0));
