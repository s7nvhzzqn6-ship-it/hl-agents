import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function json<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.ok(response.ok, "unexpected status " + response.status + ": " + text);
  return JSON.parse(text) as T;
}

test("记忆页面 UI：时间线/记忆库/变更记录与深链详情", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-memory-ui-"));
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
      botsDir: path.join(dir, "bots-registry"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
    });
    const headers = { "Content-Type": "application/json" };
    const created = await json<{ fact: { id: string } }>(
      await fetch(server.url + "/api/bots/main/memory/facts", {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "我喜欢喝美式", categoryId: "preferences" }),
      }),
    );
    await json(
      await fetch(server.url + "/api/bots/main/memory/journal", {
        method: "POST",
        headers,
        body: JSON.stringify({ date: "2026-12-27", title: "散步", text: "晚上散步 30 分钟" }),
      }),
    );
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

    await page.goto(server.url + "/#?p=memory", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="memory-page"]', { timeout: 15_000 });
    await page.getByText("我喜欢喝美式").first().waitFor({ timeout: 10_000 });
    await page.getByRole("tab", { name: "记忆库" }).click();
    const quickAdd = page.getByLabel("快速添加记忆");
    await quickAdd.waitFor();
    await quickAdd.fill("每周五复盘");
    await page.getByLabel("新记忆分类").selectOption("work");
    await page.getByRole("button", { name: "记住" }).click();
    await page.getByText("每周五复盘").first().waitFor({ timeout: 10_000 });
    await page.getByRole("tab", { name: "变更记录" }).click();
    await page.getByText("新增记忆：每周五复盘").first().waitFor({ timeout: 10_000 });

    // 深链打开记忆库中的事实详情
    await page.goto(server.url + "/#?p=memory&a=library&f=" + encodeURIComponent(created.fact.id), {
      waitUntil: "domcontentloaded",
    });
    await page.getByText("事实详情").first().waitFor({ timeout: 10_000 });
    const detailField = page.locator('[aria-modal="true"] textarea').first();
    await detailField.waitFor({ timeout: 10_000 });
    assert.equal(await detailField.inputValue(), "我喜欢喝美式");

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
