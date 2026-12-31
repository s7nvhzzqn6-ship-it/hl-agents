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

test("新前端截图：框选预览实时刷新、标注后作为图片附件上传", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "ok" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 2, maxToolCalls: 2 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const bot = await json<{ id: string; name: string }>(
      await fetch(host.baseUrl + "/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "截图助手", purpose: "截图测试" }),
      }),
    );
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.addInitScript(() => {
      // 320x240 的截图源在 1200x800 视口中居中显示为 left=440/top=276

      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#00ff00";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const mediaDevices = navigator.mediaDevices ?? {};
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
      Object.defineProperty(mediaDevices, "getDisplayMedia", {
        configurable: true,
        value: async () => {
          const stream = canvas.captureStream(30);
          setInterval(() => {
            ctx.fillStyle = "#00ff00";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }, 30);
          return stream;
        },
      });
    });
    await page.goto(host.baseUrl + "/chats?bot=" + encodeURIComponent(bot.id), {
      waitUntil: "domcontentloaded",
    });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "截图", exact: true }).click();
    const overlay = page.getByTestId("screen-capture-overlay");
    await overlay.waitFor({ timeout: 5_000 });

    // 截图源是纯绿色，框选后选区内应保持亮绿，选区外被半透明遮罩压暗
    await page.mouse.move(480, 300);
    await page.mouse.down();
    await page.mouse.move(700, 460, { steps: 4 });
    await page.mouse.up();
    const pixels = await overlay.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext("2d")!;
      const dpr = window.devicePixelRatio || 1;
      const sample = (x: number, y: number) =>
        Array.from(ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data);
      return { inside: sample(590, 380), outside: sample(450, 290) };
    });
    assert.ok(pixels.inside[1] > 220, `选区内应实时显示原图，实际像素 ${pixels.inside.join(",")}`);
    assert.ok(pixels.outside[1] < 160, `选区外应被压暗，实际像素 ${pixels.outside.join(",")}`);

    // 绘制一个矩形标注后应有实时预览，再确认并上传附件
    await page.getByRole("button", { name: "矩形" }).click();
    await page.mouse.move(500, 330);
    await page.mouse.down();
    await page.mouse.move(650, 430, { steps: 3 });
    await page.mouse.up();
    const annotated = await overlay.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext("2d")!;
      const dpr = window.devicePixelRatio || 1;
      const data = ctx.getImageData(Math.round(575 * dpr), Math.round(330 * dpr), 1, 1).data;
      return Array.from(data);
    });
    assert.ok(annotated[0] > 150 && annotated[1] < 150, `矩形标注应实时绘制为红色，实际 ${annotated.join(",")}`);

    await page.getByRole("button", { name: "完成" }).click();
    await overlay.waitFor({ state: "detached", timeout: 5_000 });
    const attachment = page.locator('img[alt^="screenshot-"]');
    await attachment.waitFor({ timeout: 15_000 });
    await page.getByText(/上传中/).waitFor({ state: "detached", timeout: 15_000 }).catch(() => undefined);
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
