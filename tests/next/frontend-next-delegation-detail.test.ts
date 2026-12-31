import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium, type Page } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

const LONG_RESULT =
  "### 实测结论\n\n" +
  "- **clish**：5 条中 3 条报错\n" +
  "- **opencli**：4 条均接受但告警\n\n" +
  "细节：" +
  "A".repeat(280) +
  "\n\n详细结果结束标记 END_OF_DELEGATION";

function snapshot() {
  const now = Date.now();
  return {
    conversation: {
      botId: "main",
      status: "active",
      createdAt: new Date(now - 100_000).toISOString(),
      updatedAt: new Date(now).toISOString(),
      usage: { inputTokens: 0, outputTokens: 0 },
    },
    turns: [
      {
        id: "turn-matter",
        botId: "main",
        clientTurnId: "c-matter",
        status: "done",
        startedAt: now - 20_000,
        endedAt: now - 10_000,
        matterId: "m-1",
        matterKind: "synthesis",
        matterTitle: "验证组合规则命令在设备上是否好用",
        startedRound: 1,
        user: { id: "u-matter", role: "user", content: "汇总进展", createdAt: now - 20_000 },
        assistant: {
          id: "a-matter",
          role: "assistant",
          content: "验证完成：整体能用，但 clish 有三条必须改写法。",
          createdAt: now - 10_000,
        },
        tools: [],
      },
      {
        id: "turn-forwarded",
        botId: "main",
        clientTurnId: "c-forwarded",
        status: "done",
        startedAt: now - 9_000,
        endedAt: now - 5_000,
        forwardedBy: "researcher",
        forwardedTask: "完整委托任务正文：逐条实测设备命令",
        forwardedContext: "补充说明：**只读实测**，不要改设备配置",
        user: {
          id: "u-forwarded",
          role: "user",
          content: "完整委托任务正文：逐条实测设备命令",
          createdAt: now - 9_000,
        },
        assistant: {
          id: "a-forwarded",
          role: "assistant",
          content: "已完成实测。",
          createdAt: now - 5_000,
        },
        tools: [],
      },
    ],
    activeTurn: null,
    lastSeq: 10,
    epoch: "delegation-detail-test",
    hasMore: false,
    contextUsage: {
      used: 1200,
      limit: 64000,
      ratio: 0.02,
      breakdown: { system: 400, tools: 400, messages: 400 },
    },
  };
}

async function mockConversation(page: Page) {
  await page.route("**/api/bots/main/conversation*", (route) => route.fulfill({ json: snapshot() }));
  await page.route("**/api/bots/main/events*", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
  await page.route("**/api/matters/m-1*", (route) =>
    route.fulfill({
      json: {
        matter: {
          id: "m-1",
          number: 7,
          title: "验证组合规则命令在设备上是否好用",
          status: "working",
          origin: "assistant",
          assignee: { kind: "bot", botId: "main" },
          ownerBotId: "main",
          doneMeans: "设备命令逐条有结论",
          description: "验证组合规则命令",
          version: 1,
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now(),
          links: { turns: ["turn-matter"], delegations: ["d-1"], facts: [], artifacts: [] },
        },
        events: [
          {
            id: "ev-1",
            matterId: "m-1",
            type: "delegation_result",
            actor: { kind: "bot", botId: "researcher" },
            at: Date.now() - 8_000,
            data: {
              targetName: "设备助理",
              targetBotId: "device-bot",
              done: true,
              summary: LONG_RESULT,
            },
          },
        ],
      },
    }),
  );
}

test("新前端委托详情：进展汇总可查看委托结果全文，转发回合可展开委托内容", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([]),
    allowBash: false,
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await mockConversation(page);
    await page.goto(host.baseUrl + "/chats?bot=main", { waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });

    // 进展汇总头部入口 → 原地展开下拉详情，不弹窗；委派结果全文按 Markdown 格式化展示
    await page.getByRole("button", { name: /查看委托详情/ }).click();
    const detailPanel = page.getByTestId("matter-delegation-details");
    await detailPanel.getByText("委托详情", { exact: true }).waitFor({ timeout: 10_000 });
    await detailPanel.getByText("END_OF_DELEGATION").waitFor();
    await detailPanel.getByRole("heading", { name: "实测结论" }).waitFor();
    await detailPanel.locator("ul li strong").first().waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0, "委托详情应内联展开而不是弹窗");
    const disclosure = page.locator(".hl-disclosure").first();
    assert.equal(await disclosure.getAttribute("data-open"), "true");
    const motion = await disclosure.evaluate((el) =>
      (globalThis as unknown as { getComputedStyle: (node: unknown) => { transitionDuration: string } })
        .getComputedStyle(el).transitionDuration,
    );
    assert.ok(motion.split(",").some((part) => Number.parseFloat(part) > 0), motion);
    await page.getByRole("button", { name: /收起详情/ }).click();
    await page.waitForFunction(() => {
      const doc = (
        globalThis as unknown as {
          document: {
            querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null;
          };
        }
      ).document;
      return doc.querySelector(".hl-disclosure")?.getAttribute("data-open") === "false";
    });

    // 转发回合的委托内容可展开查看任务与补充说明，并按 Markdown 格式化
    await page.getByText("查看委托内容").click();
    await page.getByText("只读实测").waitFor();
    assert.equal(await page.getByText("不要改设备配置", { exact: false }).count() > 0, true);
    assert.equal(await page.getByText("完整委托任务正文：逐条实测设备命令").count() > 0, true);
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
