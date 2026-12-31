import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

async function json<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.ok(response.ok, "unexpected status " + response.status + ": " + text);
  return JSON.parse(text) as T;
}

test("新前端交互基线：对话发送与流式回复、新建本地群聊弹窗", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "你好，我是新前端测试回复" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const headers = { "Content-Type": "application/json" };
    const first = await json<{ id: string }>(
      await fetch(host.baseUrl + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "测试助手", purpose: "端到端测试" }),
      }),
    );
    await json<{ id: string }>(
      await fetch(host.baseUrl + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "第二位助手", purpose: "端到端测试" }),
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

    await page.goto(host.baseUrl + "/chats?bot=" + encodeURIComponent(first.id), { waitUntil: "domcontentloaded" });
    const input = page.getByLabel("输入消息");
    await input.waitFor({ timeout: 15_000 });
    await input.fill("你好");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByText("你好，我是新前端测试回复").first().waitFor({ timeout: 20_000 });

    // 从 IM → 群聊 新建本地群聊：至少选择两个助理，创建后跳转到群聊页
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "IM", exact: true }).click();
    await page.waitForURL(/\/connections/, { timeout: 10_000 });
    await page.getByRole("tab", { name: "群聊", exact: true }).click();
    await page.getByRole("button", { name: "新建群聊" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("群聊名称").fill("新前端交互测试群");
    await dialog.getByRole("checkbox", { name: "选择 测试助手" }).click();
    await dialog.getByRole("checkbox", { name: "选择 第二位助手" }).click();
    await dialog.getByRole("button", { name: "创建群聊" }).click();
    await page.getByRole("heading", { name: "新前端交互测试群" }).waitFor({ timeout: 15_000 });
    await page.getByLabel("群聊输入框").waitFor({ timeout: 10_000 });
    // 群聊在 IM 右栏内直接打开，左侧 IM 分区与群聊列表仍然保留
    await page.getByRole("tab", { name: "群聊", exact: true }).waitFor();
    await page.getByRole("button", { name: /打开群聊 新前端交互测试群/ }).waitFor();

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});

