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

test("新前端手机端输入框：换行不误发、+ 菜单、@ 提及与草稿恢复", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([
      [{ type: "text", delta: "手机端回复" }, { type: "done", stopReason: "end" }],
    ]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const headers = { "Content-Type": "application/json" };
    const first = await json<{ id: string; name: string }>(
      await fetch(host.baseUrl + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "移动助手", purpose: "手机端测试" }),
      }),
    );
    const second = await json<{ id: string; name: string }>(
      await fetch(host.baseUrl + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "协作者", purpose: "被 @ 的助手" }),
      }),
    );
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(host.baseUrl + "/chats?bot=" + encodeURIComponent(first.id), {
      waitUntil: "domcontentloaded",
    });
    const input = page.getByLabel("输入消息");
    await input.waitFor({ timeout: 15_000 });

    // 手机端 Enter 只换行，不误发送
    await input.fill("第一行");
    await input.press("Enter");
    await input.type("第二行");
    assert.equal(await input.inputValue(), "第一行\n第二行");

    // 手机端工具栏使用 + 菜单，按钮触控尺寸足够
    const plusButton = page.getByRole("button", { name: "添加附件" });
    const plusBox = await plusButton.boundingBox();
    assert.ok(plusBox && plusBox.width >= 40 && plusBox.height >= 40, "附件按钮触控区域应足够大");
    await plusButton.click();
    const attachDialog = page.getByRole("dialog", { name: "添加附件" });
    await attachDialog.waitFor({ timeout: 5_000 });
    await attachDialog.getByRole("button", { name: /文件或图片/ }).waitFor();
    await page.keyboard.press("Escape");
    await attachDialog.waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);

    // 手机端 @ 按钮可直接打开提及列表
    await input.fill("");
    await page.getByRole("button", { name: "提及其他 Bot" }).click();
    const mentionList = page.getByRole("listbox", { name: "选择要 @ 的 Bot" });
    await mentionList.waitFor({ state: "visible", timeout: 5_000 });
    await mentionList.getByRole("option", { name: new RegExp(second.name) }).click();
    assert.match(await input.inputValue(), new RegExp("@" + second.name));

    // 草稿按 Bot 自动保存，刷新后恢复
    await input.fill("未发送的手机草稿");
    await page.waitForTimeout(450);
    await page.reload({ waitUntil: "domcontentloaded" });
    const reloaded = page.getByLabel("输入消息");
    await reloaded.waitFor({ timeout: 15_000 });
    assert.equal(await reloaded.inputValue(), "未发送的手机草稿");

    // 发送按钮仍可正常发送，且有足够触控尺寸
    await reloaded.fill("手机端发送测试");
    const sendButton = page.getByRole("button", { name: "发送消息" });
    const sendBox = await sendButton.boundingBox();
    assert.ok(sendBox && sendBox.width >= 40 && sendBox.height >= 40, "发送按钮触控区域应足够大");
    await sendButton.click();
    await page.getByText("手机端回复").first().waitFor({ timeout: 20_000 });

    const overflow = await page.evaluate(() => {
      const doc = (globalThis as unknown as {
        document: { documentElement: { scrollWidth: number; clientWidth: number } };
      }).document;
      return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
    });
    assert.ok(overflow <= 1, `手机端输入框页面出现横向溢出：${overflow}`);
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
