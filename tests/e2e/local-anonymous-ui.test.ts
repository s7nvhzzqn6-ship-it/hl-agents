import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

test("本地匿名模式 UI：不登录、不显示 Gateway/好友入口，也不请求 Gateway 接口", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-local-ui-"));
  let server: RunningWebServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "workspace"),
        maxSteps: 2,
        maxToolCalls: 2,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
    });
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const pageErrors: string[] = [];
    const gatewayRequests: string[] = [];
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("request", (request) => {
      const url = request.url();
      if (url.includes("/gateway-api") || url.includes("/portal-api") || url.includes("/api/push")) {
        gatewayRequests.push(url);
      }
    });

    await page.goto(server.url + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("textarea", { timeout: 15_000 });
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(text, /Gateway|登录后继续|好友与私聊|好友管理|未配置 Gateway/);

    const connections = page.locator('[data-destination="connections"]');
    if (await connections.count()) {
      await connections.click();
      await page.waitForTimeout(300);
      const pageText = await page.locator("body").innerText();
      assert.match(pageText, /远端主机|远端 Bot|连接/);
      assert.doesNotMatch(pageText, /Gateway 账号|好友与私聊|手机端与通知/);
    }

    assert.deepEqual(gatewayRequests, [], "本地匿名模式不应请求 Gateway 接口：" + gatewayRequests.join(", "));
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
