import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

test("新前端壳层：路由、统一 PageHeader 按钮、旧深链重定向与移动端侧栏", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([]),
    allowBash: false,
    overrides: { maxSteps: 2, maxToolCalls: 2 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(host.baseUrl + "/ui-kit", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "收起侧栏" }).waitFor();
    await page.getByRole("button", { name: "关闭页面" }).waitFor();
    await page.getByRole("navigation", { name: "主导航" }).waitFor({ timeout: 10_000 });
    await page.getByRole("navigation", { name: "主导航" }).getByText("技能", { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("navigation", { name: "主导航" }).getByText("IM", { exact: true }).waitFor({ timeout: 10_000 });

    // 旧 hash 深链 `#?p=knowledge` 自动重定向到新路由
    await page.goto(host.baseUrl + "/#?p=knowledge", { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/knowledge/, { timeout: 10_000 });

    // 关闭按钮回到对话页
    await page.goto(host.baseUrl + "/ui-kit", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/chats/, { timeout: 10_000 });

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();

    // 移动端：顶部菜单按钮打开侧栏抽屉
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(host.baseUrl + "/ui-kit", { waitUntil: "domcontentloaded" });
    await mobilePage.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
    assert.equal(await mobilePage.locator("aside").first().isVisible(), false);
    await mobilePage.getByRole("button", { name: "收起侧栏" }).click();
    await mobilePage.locator("aside").nth(1).waitFor({ timeout: 10_000 });
    assert.equal(await mobilePage.locator("aside").nth(1).isVisible(), true);
    await mobilePage.getByRole("button", { name: "关闭侧栏" }).last().click();
    await mobilePage.locator("aside").nth(1).waitFor({ state: "detached", timeout: 10_000 });
    await mobile.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});

