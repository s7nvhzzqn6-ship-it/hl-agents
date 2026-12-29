import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_DIR = path.join(ROOT, "apps/desktop");
const requireFromDesktop = createRequire(path.join(DESKTOP_DIR, "package.json"));
const electronPath = requireFromDesktop("electron");
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const TMP = os.tmpdir();

/** 把临时目录当作 home：Windows 用 USERPROFILE，POSIX 用 HOME（不动 APPDATA，cookie 加密要用真实 DPAPI 密钥） */
function homeEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, ...extra };
  if (process.platform === "win32") env.USERPROFILE = home;
  return env;
}

const only = process.env.HL_SMOKE_ONLY;
const errors = [];

function log(message) {
  process.stdout.write("[desktop-smoke] " + message + "\n");
}

function fail(message) {
  process.stderr.write("[desktop-smoke] FAIL " + message + "\n");
  process.exitCode = 1;
}

function hasDisplay() {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function run(command, args, options = {}) {
  const child = spawn(command, args, { stdio: "inherit", ...options });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  if (code !== 0) throw new Error(command + " " + args.join(" ") + " exited with " + code);
}

/** Windows 上 CDP/进程偶尔不回调，给所有等待加上硬超时，避免冒烟永久挂住 */
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await withTimeout(
      new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true });
        ws.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true });
      }),
      5_000,
      "CDP 连接超时",
    );
    return new Cdp(ws);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 15_000) {
    const result = await withTimeout(
      this.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }),
      timeoutMs,
      "页面脚本执行超时：" + expression.slice(0, 60),
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? "页面脚本执行失败");
    }
    return result.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForTarget(port, predicate, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/json/list", {
        signal: AbortSignal.timeout(2_000),
      });
      const targets = await res.json();
      const page = targets.find(
        (item) => item.type === "page" && item.webSocketDebuggerUrl && predicate(item),
      );
      if (page) return page;
    } catch {
      // 还没起来
    }
    if (Date.now() > deadline) throw new Error("等待 Electron 窗口超时");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

async function startShell(extraEnv) {
  const cdpPort = await freePort();
  const home = extraEnv.HOME ?? os.homedir();
  const args = [];
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    args.push("--no-sandbox");
  }
  // 独立 profile，避免和真实安装的 HL Agents 抢 single-instance 锁
  const profile = path.join(home, "electron-profile");
  args.push(
    "--remote-debugging-port=" + cdpPort,
    "--user-data-dir=" + profile,
    DESKTOP_DIR,
  );

  const child = spawn(electronPath, args, {
    cwd: DESKTOP_DIR,
    env: homeEnv(home, {
      ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
      HL_DESKTOP_USER_DATA: profile,
      ...extraEnv,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    errors.push(text);
    if (process.env.HL_SMOKE_VERBOSE) process.stderr.write(text);
  });
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) errors.push("electron exited with " + code);
  });
  return { child, cdpPort };
}

async function stopShell(shell) {
  if (!shell) return;
  const { child } = shell;
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForUi(cdp, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.evaluate('!!document.querySelector("textarea")').catch(() => false)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

async function readState(cdp) {
  return {
    url: await cdp.evaluate("location.href"),
    title: await cdp.evaluate("document.title"),
    frameControls: await cdp.evaluate('!!document.querySelector(\'[aria-label="最小化窗口"]\')'),
    ui: await cdp.evaluate('!!document.querySelector("textarea")'),
    api: await cdp.evaluate('fetch("/api/bots").then((res) => res.status)'),
    text: (await cdp.evaluate("document.body.innerText")).slice(0, 120),
  };
}

async function screenshot(cdp, file) {
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  await writeFile(file, Buffer.from(shot.data, "base64"));
}

/** 真实鼠标点一下最大化按钮，确认自绘窗口控制没有被拖动区吞掉点击 */
async function probeControls(cdp) {
  const box = await cdp
    .evaluate(`(() => {
      const b = document.querySelector('[aria-label="最大化窗口"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`)
    .catch(() => null);
  if (!box) return { box: null };
  const hit = await cdp
    .evaluate(`(() => {
      const el = document.elementFromPoint(${box.x}, ${box.y});
      return el ? (el.closest('button')?.getAttribute('aria-label') ?? el.tagName) : null;
    })()`)
    .catch(() => null);
  const before = await cdp.evaluate("window.hlDesktop.windowControls.isMaximized()").catch(() => null);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp
      .send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 })
      .catch(() => undefined);
  }
  await new Promise((resolve) => setTimeout(resolve, 600));
  const after = await cdp.evaluate("window.hlDesktop.windowControls.isMaximized()").catch(() => null);
  if (after) {
    await screenshot(cdp, path.join(TMP, "hl-desktop-max.png")).catch(() => undefined);
    await cdp.evaluate("window.hlDesktop.windowControls.maximize()").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return { box, hit, before, after };
}

/** 内嵌模式：壳自己跑 host，加载同一份 dist */
async function runEmbedded() {
  const home = await mkdtemp(path.join(os.tmpdir(), "hl-desktop-embed-"));
  let shell = null;
  let cdp = null;
  try {
    const webDist = path.join(ROOT, "apps/web/dist/index.html");
    if (!existsSync(webDist)) await run(PNPM, ["web:build"], { cwd: ROOT });

    shell = await startShell({
      HOME: home,
      DEEPSEEK_API_KEY: "smoke-no-call",
      HL_DESKTOP_MODE: "embedded",
      HL_DESKTOP_PORT: "0",
      HL_DESKTOP_CWD: path.join(home, "work"),
      HL_DESKTOP_DATA_DIR: path.join(home, "web"),
    });
    const page = await waitForTarget(
      shell.cdpPort,
      (item) => item.url.startsWith("http://127.0.0.1:") && !item.url.includes("/avatar.html"),
    );
    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await waitForUi(cdp);
    const state = await readState(cdp);
    log("embedded " + JSON.stringify(state));
    const probe = await probeControls(cdp);
    log("control-probe " + JSON.stringify(probe));
    await screenshot(cdp, path.join(TMP, "hl-desktop-smoke.png"));
    if (!state.ui) fail("内嵌模式：界面没有渲染出输入框");
    if (state.api !== 200) fail("内嵌模式：会话 cookie 未生效（/api/bots=" + state.api + "）");
    if (!state.url.startsWith("http://127.0.0.1:")) fail("内嵌模式：窗口没加载本机 host：" + state.url);
    const avatarPage = await waitForTarget(
      shell.cdpPort,
      (item) => item.url.includes("/avatar.html"),
      10_000,
    );
    const avatarCdp = await Cdp.connect(avatarPage.webSocketDebuggerUrl);
    try {
      const avatarState = {
        title: await avatarCdp.evaluate("document.title"),
        bridge: await avatarCdp.evaluate('typeof window.hlAvatar?.dragStart === "function"'),
        character: await avatarCdp.evaluate('!!document.querySelector(\'[data-testid="avatar-character"]\')'),
      };
      log("embedded avatar " + JSON.stringify(avatarState));
      if (avatarState.title !== "悦悦") fail("内嵌模式：桌面形象窗口标题不正确");
      if (!avatarState.bridge) fail("内嵌模式：桌面形象窗口没有 avatar preload 桥");
      if (!avatarState.character) fail("内嵌模式：桌面形象窗口没有渲染占位角色");
    } finally {
      avatarCdp.close();
    }
  } finally {
    cdp?.close();
    await stopShell(shell);
    await removeDir(home);
  }
}

async function removeDir(dir) {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Windows 上输入法/Chromium 可能还占着临时 profile，清理失败不影响冒烟结论
    log("跳过清理（目录仍被占用）：" + dir);
  }
}

async function startHost(home, cwd) {
  const loader = pathToFileURL(path.join(ROOT, "scripts/workspace-ts-loader.mjs")).href;
  const child = spawn(process.execPath, ["--import", loader, path.join(ROOT, "packages/host/bin/hl-web.mjs"), "--no-bash", "--port", "0"], {
    cwd,
    env: homeEnv(home, { DEEPSEEK_API_KEY: "smoke-no-call" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host 启动超时")), 30_000);
    const onData = (chunk) => {
      buffer += chunk.toString();
      const url = buffer.match(/^hl-web listening on (http:\/\/\S+)$/m)?.[1];
      const bootstrap = buffer.match(/^bootstrap: (\S+)$/m)?.[1];
      if (url && bootstrap) {
        clearTimeout(timer);
        resolve({ url, bootstrap });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk) => {
      if (process.env.HL_SMOKE_VERBOSE) process.stderr.write(chunk.toString());
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (process.env.HL_SMOKE_VERBOSE) log("host 退出：" + code);
      reject(new Error("host 提前退出：" + code));
    });
  });
  const info = await ready;
  return { child, ...info };
}

/** 客户端模式：壳不跑 host，连已运行的本地/远程 host；覆盖首次连接页 */
async function runClient() {
  const hostHome = await mkdtemp(path.join(os.tmpdir(), "hl-desktop-host-"));
  const shellHome = await mkdtemp(path.join(os.tmpdir(), "hl-desktop-shell-"));
  const work = await mkdtemp(path.join(os.tmpdir(), "hl-desktop-work-"));
  let host = null;
  let shell = null;
  let cdp = null;
  try {
    host = await startHost(hostHome, work);
    log("client host " + host.url);

    // 第一次：只给 host 地址，没有会话 → 应停在连接页
    shell = await startShell({
      HOME: shellHome,
      DEEPSEEK_API_KEY: "smoke-no-call",
      HL_DESKTOP_MODE: "client",
      HL_DESKTOP_HOST_URL: host.url,
    });
    const connectPage = await waitForTarget(shell.cdpPort, (item) => item.url.startsWith("file://"));
    cdp = await Cdp.connect(connectPage.webSocketDebuggerUrl);
    const connectState = {
      title: await cdp.evaluate("document.title"),
      hasInput: await cdp.evaluate('!!document.querySelector("#host")'),
      hasBridge: await cdp.evaluate("typeof window.hlDesktop?.connect === \"function\""),
    };
    await screenshot(cdp, path.join(TMP, "hl-desktop-connect.png"));
    log("client connect-page " + JSON.stringify(connectState));
    if (!connectState.hasInput) fail("连接页没有渲染输入框");
    if (!connectState.hasBridge) fail("连接页没有 preload 桥");

    // 在连接页里提交 bootstrap 链接（等同用户粘贴后点连接）。
    // 连接成功会立刻关闭这个窗口，所以不等待返回值，直接等主窗口出现。
    void cdp
      .evaluate("window.hlDesktop.connect(" + JSON.stringify(host.bootstrap) + ")")
      .catch(() => undefined);

    const mainPage = await waitForTarget(
      shell.cdpPort,
      (item) => item.url.startsWith(host.url) && !item.url.includes("/avatar.html"),
      30_000,
    );
    cdp.close();
    cdp = await Cdp.connect(mainPage.webSocketDebuggerUrl);
    await waitForUi(cdp);
    const state = await readState(cdp);
    await screenshot(cdp, path.join(TMP, "hl-desktop-client.png"));
    log("client main " + JSON.stringify(state));
    if (!state.ui) fail("客户端模式：界面没有渲染出输入框");
    if (state.api !== 200) fail("客户端模式：会话 cookie 未生效（/api/bots=" + state.api + "）");
    if (!state.url.startsWith(host.url)) fail("客户端模式：窗口没加载 host：" + state.url);

    // 关掉壳重开：地址应被记住，直接用已有 cookie 进主界面。
    // 用 Page.close 走正常关窗流程，让 Chromium 把 cookie 落盘（强杀进程会丢会话 cookie）。
    await withTimeout(cdp.send("Page.close"), 3_000, "关闭窗口超时").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    cdp.close();
    cdp = null;
    await stopShell(shell);
    shell = await startShell({
      HOME: shellHome,
      DEEPSEEK_API_KEY: "smoke-no-call",
      HL_DESKTOP_MODE: "client",
      HL_DESKTOP_HOST_URL: host.url,
    });
    const reopened = await waitForTarget(
      shell.cdpPort,
      (item) =>
        !item.url.includes("/avatar.html") &&
        (item.url.startsWith(host.url) || item.url.startsWith("file://")),
      30_000,
    );
    if (reopened.url.startsWith("file://")) {
      fail("重启后没有复用会话：壳回到了连接页");
      return;
    }
    cdp = await Cdp.connect(reopened.webSocketDebuggerUrl);
    await waitForUi(cdp);
    const again = await readState(cdp);
    log("client reopen " + JSON.stringify(again));
    if (again.api !== 200) fail("重启后没有复用会话（/api/bots=" + again.api + "）");
  } finally {
    cdp?.close();
    await stopShell(shell);
    if (host?.child && host.child.exitCode === null) {
      host.child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        host.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    for (const dir of [hostHome, shellHome, work]) await removeDir(dir);
  }
}

try {
  if (process.platform === "linux" && !hasDisplay()) {
    log("没有图形显示（DISPLAY/WAYLAND_DISPLAY 均为空），跳过桌面冒烟");
    process.exit(0);
  }

  const { buildMain } = await import("../apps/desktop/scripts/build.mjs");
  await buildMain();

  if (only !== "client") await runEmbedded();
  if (only !== "embedded") await runClient();

  const fatal = errors.filter(
    (line) =>
      /startup failed|Uncaught|net::ERR|Cannot find module/.test(line) &&
      !/Fontconfig|GPU|dri3|libva|Vulkan|MESA/.test(line),
  );
  if (fatal.length > 0) fail("壳日志出现错误：\n" + fatal.join("").slice(0, 2000));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (process.exitCode) {
  process.stderr.write("[desktop-smoke] 失败\n");
} else {
  log("通过");
}

// Electron 子进程会持有事件循环；显式退出，避免 Windows 上冒烟结束后挂住
process.exit(process.exitCode ?? 0);
