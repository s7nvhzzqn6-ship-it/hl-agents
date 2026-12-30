import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { chromium, type BrowserContext, type Page } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = (
      globalThis as unknown as {
        document: { documentElement: { scrollWidth: number; clientWidth: number } };
      }
    ).document;
    return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
  });
}

test("新前端桌面形象占位页：状态切换、气泡、透明窗口尺寸适配与无横向溢出", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-next-avatar-"));
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const contexts: BrowserContext[] = [];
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
      staticDir,
    });
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }

    for (const viewport of [
      { width: 280, height: 380, name: "中号窗口" },
      { width: 220, height: 300, name: "小号窗口" },
    ]) {
      const context = await browser.newContext({ viewport });
      contexts.push(context);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(server.url + "/avatar.html", { waitUntil: "domcontentloaded" });

      const character = page.getByTestId("avatar-character");
      const stateLabel = page.getByTestId("avatar-state-label");
      const bubble = page.getByTestId("avatar-bubble");
      await character.waitFor({ timeout: 15_000 });
      assert.equal(await page.title(), "悦悦");
      await stateLabel.getByText("待机中", { exact: true }).waitFor();
      assert.equal(await character.getAttribute("data-state"), "idle");
      await bubble.getByText("悦悦待机中 · 点击角色切换状态预览").waitFor();

      const expectedStates = [
        ["listening", "在听你说"],
        ["thinking", "思考中"],
        ["speaking", "说话中"],
        ["working", "处理中"],
        ["waiting", "等你确认"],
        ["celebrating", "完成啦"],
        ["error", "出了点问题"],
        ["idle", "待机中"],
      ] as const;
      for (const [state, label] of expectedStates) {
        await character.click();
        await stateLabel.getByText(label, { exact: true }).waitFor();
        assert.equal(await character.getAttribute("data-state"), state);
        if (state === "speaking") {
          assert.equal(await character.getAttribute("data-speaking"), "true");
        }
      }

      assert.equal(await horizontalOverflow(page), 0, `${viewport.name} 不应横向溢出`);
      const overflowY = await page.evaluate(() => {
        const doc = (
          globalThis as unknown as {
            document: { documentElement: { scrollHeight: number; clientHeight: number } };
          }
        ).document;
        return doc.documentElement.scrollHeight - doc.documentElement.clientHeight;
      });
      assert.equal(overflowY, 0, `${viewport.name} 不应出现外层滚动`);
      assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    }
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
