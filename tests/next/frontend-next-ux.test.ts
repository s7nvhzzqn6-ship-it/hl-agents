import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function createBot(serverUrl: string, input: Record<string, unknown>): Promise<{ id: string; name: string }> {
  const response = await fetch(serverUrl + "/api/bots", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const text = await response.text();
  assert.ok(response.ok, `create bot failed ${response.status}: ${text}`);
  return JSON.parse(text) as { id: string; name: string };
}

async function scrollAllContainers(page: import("playwright").Page): Promise<void> {
  await page.evaluate(() => {
    type Scrollable = { scrollHeight: number; clientHeight: number; scrollTop: number };
    const g = globalThis as unknown as {
      document: {
        scrollingElement: Scrollable | null;
        querySelectorAll: (selector: string) => ArrayLike<Scrollable>;
      };
      window: { getComputedStyle: (element: unknown) => { overflowY: string } };
    };
    const doc = g.document;
    const candidates = [doc.scrollingElement, ...Array.from(doc.querySelectorAll("*"))].filter(
      (element): element is Scrollable => Boolean(element),
    );
    for (const element of candidates) {
      const style = g.window.getComputedStyle(element);
      if (element.scrollHeight > element.clientHeight + 4 && /(auto|scroll)/.test(style.overflowY)) {
        element.scrollTop = element.scrollHeight;
      }
    }
  });
}

test("新前端 UX 基线：分组侧栏、头部固定、关闭语义、窗口控制、移动端", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-next-ux-"));
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "workspace"),
        maxSteps: 3,
        maxToolCalls: 3,
        configPath: null,
      },
      provider: new FakeProvider([[{ type: "text", delta: "UX 测试回复" }, { type: "done", stopReason: "end" }]]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots-registry"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      staticDir,
    });
    const primaryBot = await createBot(server.url, { name: "主助手", purpose: "统筹", group: "核心" });
    const dev1 = await createBot(server.url, { name: "开发一号", purpose: "开发", group: "开发组" });
    const dev2 = await createBot(server.url, { name: "开发二号", purpose: "开发", group: "开发组" });
    const ops1 = await createBot(server.url, { name: "运营一号", purpose: "运营", group: "运营组" });
    const ungrouped = await createBot(server.url, { name: "独立助手", purpose: "杂项" });
    const bots = (await fetch(server.url + "/api/bots").then((r) => r.json())) as Array<{ id: string; group?: string }>;
    assert.equal(bots.find((b) => b.id === dev1.id)?.group, "开发组");
    assert.equal(bots.find((b) => b.id === ungrouped.id)?.group, undefined);

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }

    // ── 桌面端（mock Electron 无边框窗口控制） ────────────────────────────
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      const calls: string[] = [];
      const g = globalThis as unknown as { __hlWindowCalls: string[]; hlDesktop: unknown };
      g.__hlWindowCalls = calls;
      g.hlDesktop = {
        windowControls: {
          minimize: () => calls.push("minimize"),
          maximize: () => calls.push("maximize"),
          close: () => calls.push("close"),
          isMaximized: async () => false,
        },
      };
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(server.url + "/ui-kit", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });

    // 窗口控制：最小化 / 最大化 / 关闭
    await page.getByRole("button", { name: "最小化窗口" }).waitFor();
    await page.getByRole("button", { name: "最大化窗口" }).click();
    await page.getByRole("button", { name: "还原窗口" }).waitFor();
    await page.getByRole("button", { name: "最小化窗口" }).click();
    await page.getByRole("button", { name: "关闭窗口" }).click();
    const calls = await page.evaluate(
      () => ((globalThis as unknown as { window: { __hlWindowCalls: string[] } }).window.__hlWindowCalls),
    );
    assert.deepEqual(calls.slice(0, 3), ["maximize", "minimize", "close"]);

    // 侧栏分组：主 Bot 置顶、其他 Bot 按组显示、未分组最后、搜索过滤、折叠持久化
    await page.getByRole("button", { name: "开发组" }).waitFor();
    await page.getByText("其他 Bot · 5（4 组）").waitFor();
    await page.getByText("核心").first().waitFor();
    await page.getByText("开发组").first().waitFor();
    await page.getByText("运营组").first().waitFor();
    await page.getByText("未分组").first().waitFor();
    await page.getByText("2 个").first().waitFor();
    await page.getByLabel("搜索侧栏").fill("开发");
    await page.getByRole("button", { name: "打开 Bot 开发一号" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "打开 Bot 运营一号" }).count(), 0);
    await page.getByLabel("搜索侧栏").fill("");
    await page.getByRole("button", { name: "开发组" }).click();
    assert.equal(await page.getByRole("button", { name: "打开 Bot 开发一号" }).count(), 0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
    assert.equal(await page.getByRole("button", { name: "打开 Bot 开发一号" }).count(), 0);
    await page.getByRole("button", { name: "开发组" }).click();
    await page.getByRole("button", { name: "打开 Bot 开发一号" }).waitFor();

    // 头部固定 + 无横向溢出：滚动每个页面容器到底部后头部位置不变
    const routes = ["/ui-kit", "/settings", "/today", "/library", "/routines", "/connections", "/chats?bot=" + encodeURIComponent(dev1.id)];
    for (const route of routes) {
      await page.goto(server.url + route, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /关闭|返回|关闭页面/ }).first().waitFor({ timeout: 15_000 }).catch(() => undefined);
      const header = page.locator("header").first();
      await header.waitFor({ timeout: 15_000 });
      const before = await header.boundingBox();
      assert.ok(before, `header missing: ${route}`);
      await scrollAllContainers(page);
      const after = await header.boundingBox();
      assert.ok(after, `header disappeared after scroll: ${route}`);
      assert.ok(Math.abs(after.y - before.y) <= 2, `header moved after scroll on ${route}: ${before.y} -> ${after.y}`);
      assert.equal(await header.isVisible(), true, `header hidden: ${route}`);
      const metrics = await page.evaluate(() => {
        const g = globalThis as unknown as {
          window: { scrollY: number };
          document: { documentElement: { scrollWidth: number; clientWidth: number } };
        };
        return {
          scrollY: g.window.scrollY,
          overflow: g.document.documentElement.scrollWidth - g.document.documentElement.clientWidth,
        };
      });
      assert.ok(metrics.scrollY === 0, `body scrolled on ${route}: ${metrics.scrollY}`);
      assert.ok(metrics.overflow <= 1, `horizontal overflow on ${route}: ${metrics.overflow}`);
    }

    // 根页面：桌面端由窗口控制关闭窗口，不再出现无效的页面关闭按钮
    await page.goto(server.url + "/chats?bot=" + encodeURIComponent(dev1.id), { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "窗口控制" }).count().catch(() => 0);
    assert.equal(await page.getByRole("button", { name: "关闭页面" }).count(), 0);
    await page.evaluate(() => {
      (globalThis as unknown as { window: { __hlWindowCalls: string[] } }).window.__hlWindowCalls.length = 0;
    });
    await page.getByRole("button", { name: "关闭窗口" }).click();
    const rootCalls = await page.evaluate(
      () => ((globalThis as unknown as { window: { __hlWindowCalls: string[] } }).window.__hlWindowCalls),
    );
    assert.ok(rootCalls.includes("close"), "根页面关闭应关闭桌面窗口");

    // 子页面：页面关闭 X 回退到上一页 / 无历史时回 /chats
    await page.goto(server.url + "/settings", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "关闭页面" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/chats/, { timeout: 10_000 });

    // 优先验证：无 Bot 时“前往助理团队”可真正进入创建页面
    // 独立浏览器上下文（不 mock 桌面窗口）：根页面显示关闭窗口 X，不显示最小化/最大化
    const browserContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const browserPage = await browserContext.newPage();
    await browserPage.goto(server.url + "/chats?bot=" + encodeURIComponent(dev1.id), { waitUntil: "domcontentloaded" });
    await browserPage.getByRole("button", { name: "关闭窗口" }).waitFor({ timeout: 15_000 });
    assert.equal(await browserPage.getByRole("button", { name: "最小化窗口" }).count(), 0);
    await browserContext.close();

    // 登录页（401）也应有桌面窗口拖动条/控制按钮
    await page.route("**/api/meta", (route) =>
      route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "请先登录" } }) }),
    );
    await page.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "登录 hl-agents" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "关闭窗口" }).waitFor();
    await page.unroute("**/api/meta");

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();

    // ── 移动端 390px ────────────────────────────────────────────────────────
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobile.newPage();
    const mobileErrors: string[] = [];
    mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));
    for (const route of ["/ui-kit", "/settings", "/today", "/library", "/routines", "/connections", "/chats?bot=" + encodeURIComponent(dev1.id)]) {
      await mobilePage.goto(server.url + route, { waitUntil: "domcontentloaded" });
      await mobilePage.locator("header").first().waitFor({ timeout: 15_000 });
      const overflow = await mobilePage.evaluate(() => {
        const doc = (globalThis as unknown as { document: { documentElement: { scrollWidth: number; clientWidth: number } } }).document;
        return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
      });
      assert.ok(overflow <= 1, `mobile horizontal overflow on ${route}: ${overflow}`);
    }
    // 侧栏抽屉：Esc 关闭、角色语义、关闭按钮
    await mobilePage.goto(server.url + "/ui-kit", { waitUntil: "domcontentloaded" });
    await mobilePage.getByRole("button", { name: "收起侧栏" }).click();
    await mobilePage.getByRole("dialog", { name: "侧栏" }).waitFor({ timeout: 10_000 });
    await mobilePage.keyboard.press("Escape");
    assert.equal(await mobilePage.getByRole("dialog", { name: "侧栏" }).count(), 0);
    await mobilePage.getByRole("button", { name: "收起侧栏" }).click();
    await mobilePage.getByRole("dialog", { name: "侧栏" }).waitFor();
    await mobilePage.getByRole("button", { name: "关闭侧栏" }).last().click();
    assert.equal(await mobilePage.getByRole("dialog", { name: "侧栏" }).count(), 0);
    assert.deepEqual(mobileErrors, [], mobileErrors.join("\n"));
    await mobile.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
