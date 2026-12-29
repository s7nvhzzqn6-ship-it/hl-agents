import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { ProviderEvent } from "@hl/ai";

test("今天页 UI：待你决定卡片可一键回答，随后进入在跟进并可打开事项详情", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-today-ui-"));
  let server: RunningWebServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const script: ProviderEvent[][] = [
      [{ type: "text", delta: "好的，我按你选的方案继续办。" }, { type: "done", stopReason: "end" }],
    ];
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
      provider: new FakeProvider(script),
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
    const base = server.url.replace(/\/$/, "");
    const headers = { "content-type": "application/json" };
    const created = (await (
      await fetch(base + "/api/matters", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "换护照", doneMeans: "拿到新护照并确认信息无误", botId: "main" }),
      })
    ).json()) as { matter: { id: string } };
    await fetch(base + "/api/matters/" + created.matter.id + "/ask", {
      method: "POST",
      headers,
      body: JSON.stringify({
        context: "换护照需要你选办理方式",
        questions: [
          {
            prompt: "想去哪里办？",
            options: [{ label: "就近出入境大厅", recommended: true }, { label: "线上预约邮寄" }],
          },
        ],
      }),
    });

    const pageErrors: string[] = [];
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(base + "/#?p=today", { waitUntil: "domcontentloaded" });
    await page.getByTestId("today-page").waitFor({ timeout: 15_000 });
    await page.getByText("主助理简报").waitFor({ timeout: 10_000 });
    await page.getByText("换护照", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page.getByText("换护照需要你选办理方式").waitFor({ timeout: 10_000 });

    // 单问题单选：点推荐选项直接提交并唤醒负责助理
    await page.getByRole("button", { name: /就近出入境大厅/ }).click();
    await page.getByText("已回答，负责助理会继续办。").waitFor({ timeout: 10_000 });

    // API 侧确认已离开“等你决定”
    const today = (await (await fetch(base + "/api/today")).json()) as {
      counts: { needsYou: number; following: number };
    };
    assert.equal(today.counts.needsYou, 0);
    assert.equal(today.counts.following, 1);

    // 切到“在跟进”，打开详情抽屉
    await page.getByRole("tab", { name: /在跟进/ }).click();
    await page.getByTestId("today-page").getByRole("button", { name: "换护照" }).click();
    await page.getByRole("dialog", { name: "事项详情" }).waitFor({ timeout: 10_000 });
    await page.getByText("要办成什么样").waitFor({ timeout: 10_000 });
    await page.getByText("拿到新护照并确认信息无误").waitFor({ timeout: 10_000 });
    await page.getByText("已回答，负责助理继续跟进").waitFor({ timeout: 10_000 });
    // 相关对话记录展示可读摘要，不泄露内部提示词
    const drawer = page.getByRole("dialog", { name: "事项详情" });
    await drawer.getByText("你回答了「换护照」的问题").waitFor({ timeout: 10_000 });
    assert.doesNotMatch(await drawer.innerText(), /matter_ask|用户回答了你之前的问题/);

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
