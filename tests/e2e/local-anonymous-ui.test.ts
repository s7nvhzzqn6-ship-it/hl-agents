import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

test("本地匿名模式 UI：不登录、不显示 Gateway/好友入口，也不请求 Gateway 接口", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-local-ui-"));
  let host: TestHost | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  try {
    host = await createTestHost({
      workspace: path.join(dir, "workspace"),
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      overrides: { maxSteps: 2, maxToolCalls: 2 },
    });
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const pageErrors: string[] = [];
    const gatewayRequests: string[] = [];
    context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("request", (request) => {
      const url = request.url();
      if (url.includes("/gateway-api") || url.includes("/portal-api") || url.includes("/api/push")) {
        gatewayRequests.push(url);
      }
    });

    await page.goto(host.baseUrl + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("textarea", { timeout: 15_000 });
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(text, /需要登录 Gateway|登录后继续|好友管理|尚未连接 Gateway/);
    assert.equal(await page.locator("#login-form").count(), 0);
    // 首页加载不探测 Gateway 接口
    assert.deepEqual(gatewayRequests, [], "本地匿名模式首页不应请求 Gateway 接口：" + gatewayRequests.join(", "));

    // 新界面把好友/群聊/私聊统一放在「IM」：本地匿名模式默认进群聊，Gateway 分区显示未配置提示、不要求登录
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "IM", exact: true })
      .click();
    await page.waitForURL(/\/connections/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "IM", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("tab", { name: "私聊" }).click();
    await page.getByText("尚未连接 Gateway").waitFor({ timeout: 15_000 });
    const pageText = await page.locator("body").innerText();
    assert.match(pageText, /前往 Gateway 账号/);
    assert.doesNotMatch(pageText, /需要登录 Gateway 账号|登录后继续/);
    assert.deepEqual(gatewayRequests, [], "本地匿名模式不应请求 Gateway 接口：" + gatewayRequests.join(", "));
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
    context = undefined;
  } finally {
    if (context) await context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await host?.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
