import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function json<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.ok(response.ok, "unexpected status " + response.status + ": " + text);
  return JSON.parse(text) as T;
}

test("新前端页面基线：所有路由可达、统一 PageHeader、无运行时异常", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-next-pages-"));
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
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
      provider: new FakeProvider([[{ type: "text", delta: "新前端测试回复" }, { type: "done", stopReason: "end" }]]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots-registry"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      staticDir,
    });
    const headers = { "Content-Type": "application/json" };
    const createdBot = await json<{ id: string; name: string }>(
      await fetch(server.url + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "测试助手", purpose: "端到端测试" }),
      }),
    );
    const secondBot = await json<{ id: string; name: string }>(
      await fetch(server.url + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "第二位助手", purpose: "端到端测试" }),
      }),
    );
    const botId = createdBot.id;
    const createdRoom = await json<{ room: { id: string } }>(
      await fetch(server.url + "/api/rooms", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "新前端测试群",
          members: [
            { botId, nickname: "测试助手" },
            { botId: secondBot.id, nickname: "第二位助手" },
          ],
        }),
      }),
    );
    const roomId = createdRoom.room.id;

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const routes = [
      "/chats?bot=" + encodeURIComponent(botId),
      "/today",
      "/agents",
      "/agents/" + encodeURIComponent(botId),
      `/rooms/local/${roomId}`,
      "/connections",
      "/gateway",
      "/pwa",
      "/remote-hosts",
      "/remote-bots",
      "/capabilities?bot=" + encodeURIComponent(botId),
      "/templates",
      "/skills?bot=" + encodeURIComponent(botId),
      "/mcp?bot=" + encodeURIComponent(botId),
      "/connectors",
      "/plugins?bot=" + encodeURIComponent(botId),
      "/library?bot=" + encodeURIComponent(botId),
      "/knowledge?bot=" + encodeURIComponent(botId),
      "/memory?bot=" + encodeURIComponent(botId),
      "/documents?bot=" + encodeURIComponent(botId),
      "/vault",
      "/sites?bot=" + encodeURIComponent(botId),
      "/routines?bot=" + encodeURIComponent(botId),
      "/scheduled?bot=" + encodeURIComponent(botId),
      "/workflows?bot=" + encodeURIComponent(botId),
      "/webjobs?bot=" + encodeURIComponent(botId),
      "/inbox",
      "/settings",
      "/ui-kit",
    ];
    for (const route of routes) {
      await page.goto(server.url + route, { waitUntil: "domcontentloaded" });
      try {
        await page.getByRole("button", { name: /^(关闭页面|关闭窗口)$/ }).first().waitFor({ timeout: 15_000 });
      } catch (error) {
        throw new Error(`route ${route} 未渲染统一 PageHeader: ${error instanceof Error ? error.message : String(error)}; pageErrors=${pageErrors.join(" | ")}; body=${(await page.locator("body").innerText()).slice(0, 500)}`);
      }
      assert.equal(await page.locator("header").first().isVisible(), true, `header hidden: ${route}`);
    }
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

