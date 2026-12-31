/**
 * iOS PWA 浏览器冒烟检查（Chromium 移动仿真 + 本地 Host）：
 *  - 竖屏/横屏输入框字号 ≥16px（防 iOS 聚焦放大）
 *  - visualViewport 键盘避让（模拟键盘高度变化）
 *  - iOS 启动图 / manifest shortcuts 已产出
 *  - 通知深链（冷启动 ?turn= 与 Service Worker postMessage 路由）定位高亮
 *  - Service Worker 新版本激活后的“新版本已就绪”提示
 * 用法：pnpm ios:smoke
 */
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-ios-pwa-"));
const distDir = path.join(workspace, "dist");
await cp(path.resolve("apps/web/dist"), distDir, { recursive: true });

const makeTurn = (text) => [
  { type: "text", delta: text },
  { type: "usage", usage: { inputTokens: 8, outputTokens: 4 } },
  { type: "done", stopReason: "end" },
];
const server = await startWebServer({
  config: {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace: path.join(workspace, "workspace"),
    maxSteps: 4,
    maxToolCalls: 4,
    configPath: null,
  },
  provider: new FakeProvider([makeTurn("reply one"), makeTurn("reply two"), makeTurn("reply three"), makeTurn("reply four")]),
  allowBash: false,
  dataDir: path.join(workspace, "web"),
  botsDir: path.join(workspace, "bots-registry"),
  skillsDir: path.join(workspace, "skills"),
  skillLocalDirs: [],
  port: 0,
  staticDir: distDir,
});

const failures = [];
function check(name, ok, detail = "") {
  if (ok) console.log("✔", name, detail);
  else {
    console.log("✖", name, detail);
    failures.push(name + (detail ? ` (${detail})` : ""));
  }
}

async function apiCreateTurn(input, clientTurnId) {
  const res = await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input, clientTurnId }),
  });
  assert.equal(res.status, 202, "create turn should return 202");
  const body = await res.json();
  assert.ok(body.turnId, "turnId should be returned");
  return body.turnId;
}

async function waitTurnDone(turnId) {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const res = await fetch(server.url + "/api/bots/main/conversation");
    const body = await res.json();
    const turn = body.turns?.find((entry) => entry.id === turnId);
    if (turn && turn.status === "done") return turn;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("turn did not finish in time: " + turnId);
}

const browser = await chromium.launch({ headless: true });
try {
  // 预置两个回合：深链（冷启动 + SW 消息路由）测试用
  const turn1 = await apiCreateTurn("first question", "ct-ios-1");
  await waitTurnDone(turn1);
  const turn2 = await apiCreateTurn("second question", "ct-ios-2");
  await waitTurnDone(turn2);

  // —— 竖屏 iPhone 14/13 尺寸（390x844@3），模拟 visualViewport ——
  const portrait = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  });
  await portrait.addInitScript(() => {
    const fake = new EventTarget();
    Object.assign(fake, {
      height: window.innerHeight,
      width: window.innerWidth,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
    });
    try {
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    } catch {
      // 浏览器不允许覆盖时后续键盘检查会失败并暴露
    }
    window.__setFakeViewport = (height, offsetTop = 0) => {
      fake.height = height;
      fake.offsetTop = offsetTop;
      fake.dispatchEvent(new Event("resize"));
    };
  });
  const page = await portrait.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(server.url + "/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 15_000 });

  // 1) 元信息：apple-touch-startup-image / manifest shortcuts / 触摸优化
  const meta = await page.evaluate(() => {
    const splash = [...document.querySelectorAll('link[rel="apple-touch-startup-image"]')].map((el) => el.getAttribute("href"));
    const viewport = document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
    return {
      splashCount: splash.length,
      splashSample: splash[0] ?? null,
      manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? null,
      viewportFitCover: viewport.includes("viewport-fit=cover"),
      viewportZoomLocked: viewport.includes("maximum-scale=1") && viewport.includes("user-scalable=no"),
      pointerCoarse: window.matchMedia("(pointer: coarse)").matches,
      htmlTouchAction: getComputedStyle(document.documentElement).touchAction,
      bodyTouchAction: getComputedStyle(document.body).touchAction,
    };
  });
  check("启动图链接已注入", meta.splashCount >= 20, `count=${meta.splashCount}`);
  check("viewport-fit=cover 存在", meta.viewportFitCover);
  check("viewport 锁定缩放（禁止聚焦放大/手动放大）", meta.viewportZoomLocked);
  check(
    "根元素禁止双击缩放",
    meta.htmlTouchAction === "manipulation" && meta.bodyTouchAction === "manipulation",
    `html=${meta.htmlTouchAction} body=${meta.bodyTouchAction}`,
  );
  const gesturePrevented = await page.evaluate(() => {
    const event = new Event("gesturestart", { cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  });
  check("iOS 捏合手势被拦截", gesturePrevented);

  const splashRes = await fetch(server.url + "/splash/1179x2556-light.png");
  check("启动图文件可访问", splashRes.status === 200 && (splashRes.headers.get("content-type") ?? "").includes("png"));
  const manifestRes = await fetch(server.url + "/manifest.webmanifest");
  const manifest = await manifestRes.json();
  check("manifest shortcuts 存在", Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 2);

  // 2) 16px 输入框（竖屏）
  const portraitInput = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="composer-input"]');
    if (!el) return null;
    const style = getComputedStyle(el);
    return { fontSize: parseFloat(style.fontSize), touchAction: style.touchAction };
  });
  check("竖屏输入框字号 ≥16px", Boolean(portraitInput && portraitInput.fontSize >= 16), JSON.stringify(portraitInput));

  // 3) 键盘避让：聚焦输入框后模拟 visualViewport 缩小
  await page.getByTestId("composer-input").focus();
  await page.evaluate(() => window.__setFakeViewport(430));
  const keyboardOpened = await page
    .waitForFunction(() => document.documentElement.classList.contains("keyboard-open"), undefined, { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const keyboardState = await page.evaluate(() => {
    const shell = document.querySelector(".app-shell");
    return {
      height: shell ? Math.round(shell.getBoundingClientRect().height) : null,
      top: shell ? Math.round(shell.getBoundingClientRect().top) : null,
      cssVar: getComputedStyle(document.documentElement).getPropertyValue("--app-vv-height").trim(),
      cssTop: getComputedStyle(document.documentElement).getPropertyValue("--app-vv-top").trim(),
      open: document.documentElement.classList.contains("keyboard-open"),
    };
  });
  const composerDock = await page.evaluate(() => {
    const dock = document.querySelector(".composer-dock");
    return dock ? parseFloat(getComputedStyle(dock).paddingBottom) : null;
  });
  check("键盘弹起时输入框底部留白收紧到 8px", composerDock === 8, `paddingBottom=${composerDock}`);
  check(
    "键盘弹起时壳保持贴顶且高度跟随可视区域",
    keyboardOpened && keyboardState.open && keyboardState.top === 0 && Math.abs((keyboardState.height ?? 0) - 430) <= 1,
    JSON.stringify(keyboardState),
  );

  await page.evaluate(() => {
    document.activeElement?.blur();
    window.__setFakeViewport(844);
  });
  const keyboardClosed = await page
    .waitForFunction(() => !document.documentElement.classList.contains("keyboard-open"), undefined, { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  check("键盘收起后恢复 100dvh", keyboardClosed);

  // 3.1) 多行输入自动长高 + 触屏移动端回车键为换行（enter），由发送按钮提交
  const composer = page.getByTestId("composer-input");
  check("触屏输入框回车键类型为换行", (await composer.getAttribute("enterkeyhint")) === "enter");
  const baseHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  await composer.fill("第一行\n第二行\n第三行\n第四行\n第五行\n第六行");
  const grownHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  check(
    "多行输入框自动长高且不超过上限",
    grownHeight > baseHeight + 20 && grownHeight <= 192.5,
    `base=${baseHeight} grown=${grownHeight}`,
  );
  await composer.fill("");

  // 4) 冷启动深链：?bot=main&turn=<id> 定位并高亮该回合
  await page.goto(server.url + `/?bot=main&turn=${turn1}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  await page.locator("#turn-" + turn1).waitFor({ timeout: 10_000 });
  const coldHighlighted = await page
    .waitForFunction((id) => document.getElementById(`turn-${id}`)?.classList.contains("deep-link-highlight") === true, turn1, {
      timeout: 5000,
    })
    .then(() => true)
    .catch(() => false);
  check("冷启动通知深链定位回合并高亮", coldHighlighted);

  // 5) Service Worker postMessage 路由：已打开页面不刷新，直接定位第二个回合
  await page.evaluate((url) => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "hl:navigate", url } }));
  }, server.url + `/?bot=main&turn=${turn2}`);
  const messageHighlighted = await page
    .waitForFunction((id) => document.getElementById(`turn-${id}`)?.classList.contains("deep-link-highlight") === true, turn2, {
      timeout: 5000,
    })
    .then(() => true)
    .catch(() => false);
  check("SW postMessage 路由定位回合并高亮", messageHighlighted);

  // 6) SW 更新提示：先注册并 reload 获得 controller，再改 dist/sw.js 触发更新
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  const hasController = await page.evaluate(async () => {
    if (navigator.serviceWorker.controller) return true;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 4000);
      navigator.serviceWorker.addEventListener(
        "controllerchange",
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        { once: true },
      );
    });
    return Boolean(navigator.serviceWorker.controller);
  });
  check("Service Worker 已接管页面", hasController);
  const swPath = path.join(distDir, "sw.js");
  const originalSw = await readFile(swPath, "utf8");
  await writeFile(swPath, originalSw.replace("hl-pwa-v3", "hl-pwa-v3-smoke"), "utf8");
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
  });
  const updatePrompt = await page
    .getByText("新版本已就绪，刷新后生效")
    .waitFor({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  check("新版本 Service Worker 激活后显示刷新提示", updatePrompt);

  // 7) 横屏 16px：宽度 >768px 时依赖 pointer: coarse
  const landscape = await browser.newContext({
    viewport: { width: 844, height: 390 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  });
  const landscapePage = await landscape.newPage();
  await landscapePage.goto(server.url + "/", { waitUntil: "domcontentloaded" });
  await landscapePage.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  const landscapeState = await landscapePage.evaluate(() => {
    const el = document.querySelector('[data-testid="composer-input"]');
    return {
      pointerCoarse: window.matchMedia("(pointer: coarse)").matches,
      fontSize: el ? parseFloat(getComputedStyle(el).fontSize) : null,
    };
  });
  check(
    "横屏输入框字号仍 ≥16px",
    Boolean(landscapeState.fontSize !== null && landscapeState.fontSize >= 16),
    JSON.stringify(landscapeState),
  );

  check("页面无未捕获 JS 错误", pageErrors.length === 0, pageErrors.join(" | "));
} finally {
  await browser.close().catch(() => undefined);
  await server.close().catch(() => undefined);
  await rm(workspace, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error("ios:smoke failed:", failures.join("; "));
  process.exit(1);
}
console.log("ios:smoke passed");
