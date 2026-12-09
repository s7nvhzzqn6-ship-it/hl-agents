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

// Node 22+ 不再允许直接 spawn .cmd，Windows 下必须交给 shell 解析；
// 而 shell 模式下再传 args 数组会触发 DEP0190，所以自己拼成一条命令（等价于 Node 内部拼接）。
const VITE_ARGS = ["--dir", "apps/web", "dev", "--host", "127.0.0.1", "--port", "5173", "--strictPort"];
const VITE_VIA_SHELL = process.platform === "win32";
const vite = spawn(
  VITE_VIA_SHELL ? [PNPM, ...VITE_ARGS].join(" ") : PNPM,
  VITE_VIA_SHELL ? [] : VITE_ARGS,
  {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: process.env,
    detached: !VITE_VIA_SHELL,
    shell: VITE_VIA_SHELL,
  },
);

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

/**
 * Chromium 在 Windows 上枚举 NS_NLA（网络位置感知）命名空间失败时会刷
 * `WSALookupServiceBegin failed with: 10108`——本机 NlaSvc 未运行时必然出现，
 * 之后 Chromium 自动回落到轮询，功能不受影响，属于纯噪音，这里直接过滤掉。
 * 想从根上消掉，需要用管理员权限启动 NlaSvc（网络位置感知）服务。
 */
const CHROMIUM_NOISE = /WSALookupServiceBegin failed with: 10108/;

function forwardFiltered(stream, target) {
  if (!stream) return;
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!CHROMIUM_NOISE.test(line)) target.write(line + "\n");
    }
  });
  stream.on("end", () => {
    if (pending && !CHROMIUM_NOISE.test(pending)) target.write(pending);
  });
}

// 主进程的「立即重启」用这个退出码请脚本重新拉起 Electron（见 apps/desktop/src/main.ts）：
// 走 app.relaunch() 会脱离本脚本，导致脚本停掉 Vite、新窗口连不上前端。
const SUPERVISED_RESTART_CODE = 75;
childEnv.HL_DESKTOP_SUPERVISED = "1";

function startElectron() {
  const child = spawn(electronPath, electronArgs, {
    cwd: PACKAGE_DIR,
    stdio: ["inherit", "pipe", "pipe"],
    env: childEnv,
  });
  forwardFiltered(child.stdout, process.stdout);
  forwardFiltered(child.stderr, process.stderr);
  // 用 close 而非 exit：保证管道里的日志先转发完再处理退出
  child.on("close", (code) => {
    if (exiting) return;
    if (code === SUPERVISED_RESTART_CODE) {
      log("桌面壳请求重启，重新拉起 Electron（Vite 保持运行）");
      startElectron();
      return;
    }
    shutdown(code ?? 0);
  });
}

startElectron();
