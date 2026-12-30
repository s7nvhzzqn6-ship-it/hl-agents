import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { chromium, type BrowserContext, type Locator, type Page } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function sidebarWidth(page: Page): Promise<number> {
  const box = await page.getByTestId("right-sidebar").boundingBox();
  assert.ok(box, "右侧边栏缺少布局盒子");
  return box.width;
}

async function activeElementLabel(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as {
      document: { activeElement: { getAttribute: (name: string) => string | null } | null };
    }).document;
    return doc.activeElement?.getAttribute("aria-label") ?? null;
  });
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as {
      document: { documentElement: { scrollWidth: number; clientWidth: number } };
    }).document;
    return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
  });
}

async function assertTabSelected(tab: Locator, name: string): Promise<void> {
  await tab.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await tab.getAttribute("aria-selected"), "true", `标签应处于激活态：${name}`);
}

test("新前端右侧多标签侧边栏：桌面打开/新建/关闭/拖拽持久化/最大化/键盘焦点/导航隐藏与移动端弹窗", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-next-right-sidebar-"));
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let desktopContext: BrowserContext | undefined;
  let mobileContext: BrowserContext | undefined;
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
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots-registry"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      staticDir,
    });

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }

    // ── 桌面端 1440x900 ──────────────────────────────────────────────────
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    desktopContext = context;
    const page = await context.newPage();
    // 屏蔽终端/远程桌面 WebSocket，避免测试进程因长连接句柄无法退出（面板 UI 仍完整渲染）
    await page.routeWebSocket("**/api/shell/ws*", (ws) => ws.close());
    await page.routeWebSocket("**/api/computer/live/ws*", (ws) => ws.close());
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });

    // 1. 点击头部按钮打开右侧边栏，位置在主区右侧、全高，默认生成并激活“文件”标签
    await page.getByRole("button", { name: "侧边面板" }).click();
    const sidebar = page.getByTestId("right-sidebar");
    await sidebar.waitFor({ state: "visible", timeout: 10_000 });
    const metrics = await page.evaluate(() => {
      const g = globalThis as unknown as { window: { innerWidth: number } };
      return { innerWidth: g.window.innerWidth };
    });
    const sidebarBox = await sidebar.boundingBox();
    assert.ok(sidebarBox, "右侧边栏缺少布局盒子");
    assert.ok(
      sidebarBox.x + sidebarBox.width / 2 > metrics.innerWidth / 2,
      `右侧边栏应位于右半边：left=${sidebarBox.x}, width=${sidebarBox.width}, innerWidth=${metrics.innerWidth}`,
    );
    assert.ok(sidebarBox.height >= 800, `右侧边栏应接近全高：height=${sidebarBox.height}`);

    await page.getByRole("tablist", { name: "右侧边栏标签" }).waitFor({ timeout: 10_000 });
    const fileTab = page.getByRole("tab", { name: "文件", exact: true });
    await assertTabSelected(fileTab, "文件");
    await page.getByTestId("side-panel-workspace").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("side-panel-workspace").isVisible(), true);

    // 2. 新建标签 → 终端 / 浏览器 / 产物 / 远程桌面
    await page.getByRole("button", { name: "新建标签" }).click();
    await page.getByTestId("side-panel-new").waitFor({ state: "visible", timeout: 10_000 });
    await assertTabSelected(page.getByRole("tab", { name: "新建", exact: true }), "新建");
    await page.getByRole("button", { name: "打开终端" }).click();
    const terminalTab = page.getByRole("tab", { name: "终端", exact: true });
    await assertTabSelected(terminalTab, "终端");
    await page.getByTestId("side-panel-terminal").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByTestId("terminal-host").waitFor({ timeout: 20_000 });

    const extraPanels: Array<{ tabName: string; openLabel: string; panelTestId: string }> = [
      { tabName: "浏览器", openLabel: "打开浏览器", panelTestId: "side-panel-browser" },
      { tabName: "产物", openLabel: "打开产物", panelTestId: "side-panel-artifact" },
      { tabName: "远程桌面", openLabel: "打开远程桌面", panelTestId: "side-panel-remote-desktop" },
    ];
    for (const panel of extraPanels) {
      await page.getByRole("button", { name: "新建标签" }).click();
      await page.getByTestId("side-panel-new").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByRole("button", { name: panel.openLabel }).click();
      await assertTabSelected(page.getByRole("tab", { name: panel.tabName, exact: true }), panel.tabName);
      const panelLocator = page.getByTestId(panel.panelTestId);
      await panelLocator.waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await panelLocator.isVisible(), true, `内容容器应可见：${panel.panelTestId}`);
    }

    // 3. 切回“文件”标签，关闭“终端”标签
    await fileTab.click();
    await page.getByTestId("side-panel-workspace").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("side-panel-terminal").isVisible(), false, "非激活终端容器应隐藏或移除");
    await page.getByRole("button", { name: "关闭标签 终端" }).click();
    await page.getByRole("tab", { name: "终端", exact: true }).waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await page.getByRole("tab", { name: "终端", exact: true }).count(), 0);
    assert.equal(await page.getByTestId("side-panel-terminal").count(), 0);

    // 4. 拖拽分隔条向左 120px 改变宽度，刷新后保持宽度
    const separator = page.getByRole("separator", { name: "调整侧边栏宽度" });
    await separator.waitFor({ state: "visible", timeout: 10_000 });
    const beforeDragWidth = await sidebarWidth(page);
    const sepBox = await separator.boundingBox();
    assert.ok(sepBox, "分隔条缺少布局盒子");
    const startX = sepBox.x + sepBox.width / 2;
    const startY = sepBox.y + Math.max(sepBox.height / 2, 20);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let step = 1; step <= 10; step += 1) {
      await page.mouse.move(startX - 12 * step, startY);
    }
    await page.mouse.up();
    await page.waitForTimeout(200);
    const afterDragWidth = await sidebarWidth(page);
    assert.ok(afterDragWidth > beforeDragWidth + 40, `向左拖拽后侧边栏应变宽：${beforeDragWidth} -> ${afterDragWidth}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    if (!(await page.getByTestId("right-sidebar").isVisible().catch(() => false))) {
      await page.getByRole("button", { name: "侧边面板" }).click();
    }
    await page.getByTestId("right-sidebar").waitFor({ state: "visible", timeout: 10_000 });
    const afterReloadWidth = await sidebarWidth(page);
    assert.ok(
      Math.abs(afterReloadWidth - afterDragWidth) <= 40,
      `刷新后侧边栏宽度应保持：${afterDragWidth} -> ${afterReloadWidth}`,
    );

    // 5. 最大化 / 还原
    await page.getByRole("button", { name: "最大化面板" }).click();
    await page.locator('[data-testid="right-sidebar"][data-maximized="true"]').waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("right-sidebar").getAttribute("data-maximized"), "true");
    const maximizedWidth = await sidebarWidth(page);
    assert.ok(
      maximizedWidth > 0.7 * metrics.innerWidth,
      `最大化宽度应大于视口 70%：${maximizedWidth} / ${metrics.innerWidth}`,
    );
    await page.getByRole("button", { name: "还原面板" }).click();
    await page.locator('[data-testid="right-sidebar"][data-maximized="false"]').waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("right-sidebar").getAttribute("data-maximized"), "false");
    await page.getByLabel("输入消息").waitFor({ state: "visible", timeout: 10_000 });

    // 6. 关闭面板，再次打开后按 Escape：隐藏且焦点回到“侧边面板”按钮
    await page.getByRole("button", { name: "关闭面板" }).click();
    await page.getByTestId("right-sidebar").waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await page.getByTestId("right-sidebar").isVisible().catch(() => false), false);

    const sidePanelButton = page.getByRole("button", { name: "侧边面板" });
    await sidePanelButton.click();
    await page.getByTestId("right-sidebar").waitFor({ state: "visible", timeout: 10_000 });
    await page.keyboard.press("Escape");
    await page.getByTestId("right-sidebar").waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await page.getByTestId("right-sidebar").isVisible().catch(() => false), false);
    await page
      .waitForFunction(
        () => {
          const doc = (globalThis as unknown as {
            document: { activeElement: { getAttribute: (name: string) => string | null } | null };
          }).document;
          return doc.activeElement?.getAttribute("aria-label") === "侧边面板";
        },
        undefined,
        { timeout: 3_000 },
      )
      .catch(() => undefined);
    assert.equal(await activeElementLabel(page), "侧边面板", "按 Escape 关闭后焦点应回到“侧边面板”按钮");

    // 7. 切换到“今天”后右侧边栏不显示
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "今天", exact: true })
      .click();
    await page.waitForURL(/\/today/, { timeout: 10_000 });
    assert.equal(await page.getByTestId("right-sidebar").count(), 0);

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();

    // ── 移动端 390x844 ──────────────────────────────────────────────────
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    mobileContext = mobile;
    const mobilePage = await mobile.newPage();
    await mobilePage.routeWebSocket("**/api/shell/ws*", (ws) => ws.close());
    await mobilePage.routeWebSocket("**/api/computer/live/ws*", (ws) => ws.close());
    const mobileErrors: string[] = [];
    mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));

    await mobilePage.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
    await mobilePage.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    await mobilePage.getByRole("button", { name: "更多操作" }).click();
    await mobilePage.getByRole("menuitem", { name: "工作区" }).click();

    const dialog = mobilePage.getByRole("dialog");
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    const dialogSidebar = dialog.getByTestId("right-sidebar");
    await dialogSidebar.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await dialogSidebar.isVisible(), true);

    await dialog.getByRole("button", { name: "新建标签" }).click();
    await dialog.getByTestId("side-panel-new").waitFor({ state: "visible", timeout: 10_000 });
    await dialog.getByRole("button", { name: "打开终端" }).click();
    await assertTabSelected(dialog.getByRole("tab", { name: "终端", exact: true }), "终端");
    await dialog.getByTestId("side-panel-terminal").waitFor({ state: "visible", timeout: 20_000 });
    await dialog.getByRole("tab", { name: "文件", exact: true }).click();
    await dialog.getByTestId("side-panel-workspace").waitFor({ state: "visible", timeout: 10_000 });

    const overflow = await horizontalOverflow(mobilePage);
    assert.ok(overflow <= 1, `移动端侧边栏不应横向溢出：${overflow}`);
    assert.equal(overflow, 0, `移动端横向溢出应为 0：${overflow}`);

    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await mobilePage.getByRole("dialog").waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await mobilePage.getByRole("dialog").count(), 0);

    assert.deepEqual(mobileErrors, [], mobileErrors.join("\n"));
    await mobile.close();
  } finally {
    await desktopContext?.close().catch(() => undefined);
    await mobileContext?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
