import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMain } from "./build.mjs";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");
const UI_PORT = 5173;
const VITE_URL = "http://127.0.0.1:" + UI_PORT;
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
const VITE_ARGS = ["--dir", "apps/web", "dev", "--host", "127.0.0.1", "--port", String(UI_PORT), "--strictPort"];
const VITE_VIA_SHELL = process.platform === "win32";

/**
 * Windows 上 pnpm.cmd 会再拉一层 cmd → node(pnpm) → node(vite)，而 spawn 返回的 shell
 * 进程往往在关停前就已退出：此时 taskkill /T 找不到这棵树，vite 的 node 进程会整棵存活，
 * 继续占着 5173，下次 --strictPort 直接启动失败。
 * 所以除了按 pid 杀树，再按端口定位真正监听 5173 的进程补一刀；用 spawnSync 保证在
 * process.exit 之前真正杀完。
 */
function listenerPidOnPort(port) {
  try {
    const result = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true });
    for (const line of (result.stdout ?? "").split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && /^LISTENING$/i.test(cols[3]) && cols[1].endsWith(":" + port)) {
        const pid = Number(cols[4]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    }
  } catch {
    // netstat 不可用时只能靠进程树
  }
  return null;
}

function killProcessTree(pid) {
  spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}

// 重启时 5173 常被上次残留的 Vite 占住。先识别它是否就是本项目的 Vite：
// 是则直接复用；否则杀掉占位进程，避免新 Vite 因 --strictPort 启动失败。
async function isProjectVite() {
  try {
    const res = await fetch(VITE_URL, { signal: AbortSignal.timeout(2_000) });
    const html = await res.text();
    return html.includes("/@vite/client");
  } catch {
    return false;
  }
}

const existingListener = VITE_VIA_SHELL ? listenerPidOnPort(UI_PORT) : null;
let reusableVite = false;
if (existingListener && (await isProjectVite())) {
  log("复用已有 Vite：" + VITE_URL);
  reusableVite = true;
} else if (existingListener) {
  log("清理 5173 端口上的残留进程：" + existingListener);
  killProcessTree(existingListener);
  for (let i = 0; i < 20 && listenerPidOnPort(UI_PORT); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const vite = reusableVite
  ? null
  : spawn(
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
  if (!vite?.pid) return;
  if (process.platform === "win32") {
    killProcessTree(vite.pid);
    // 复用的 Vite 不属于本次启动，不能按端口误杀
    if (!reusableVite) {
      const listener = listenerPidOnPort(UI_PORT);
      if (listener && listener !== vite.pid) killProcessTree(listener);
    }
    return;
  }
  try {
    // pnpm 会再拉一层子进程，整组结束避免残留 Vite 占着 5173
    process.kill(-vite.pid, "SIGTERM");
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
vite?.on("exit", (code) => {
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
// 排查渲染问题时可用 HL_DESKTOP_DEBUG_PORT 开启 CDP 远程调试（不要在生产打包里开启）
const debugPort = process.env.HL_DESKTOP_DEBUG_PORT?.trim();
if (debugPort && /^\d+$/.test(debugPort)) {
  electronArgs.push("--remote-debugging-port=" + debugPort);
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
