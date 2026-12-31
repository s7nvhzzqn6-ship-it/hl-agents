import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium, type BrowserContext, type Page } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

function makeTool(
  round: number | undefined,
  callId: string,
  name: string,
  summary: string,
  preview: string,
  state: "done" | "error" | "running" = "done",
  errorCode?: string,
) {
  return {
    callId,
    name,
    state,
    ...(round !== undefined ? { round } : {}),
    summary,
    preview,
    ...(errorCode ? { errorCode } : {}),
  };
}

function makeSnapshot(turn: Record<string, unknown>) {
  const now = Date.now();
  return {
    conversation: {
      botId: "main",
      status: "active",
      createdAt: new Date(now - 100_000).toISOString(),
      updatedAt: new Date(now).toISOString(),
      usage: { inputTokens: 0, outputTokens: 0 },
    },
    turns: [turn],
    activeTurn: null,
    lastSeq: 10,
    epoch: "exec-trace-test",
    hasMore: false,
    contextUsage: {
      used: 4200,
      limit: 64000,
      ratio: 0.065,
      breakdown: { system: 1000, tools: 1500, messages: 1700 },
    },
  };
}

function roundSnapshot() {
  const now = Date.now();
  return makeSnapshot({
    id: "turn-rounds",
    botId: "main",
    clientTurnId: "ct-rounds",
    status: "done",
    startedAt: now - 18_000,
    endedAt: now,
    rounds: 5,
    steps: 5,
    usage: { inputTokens: 12_400, outputTokens: 1800 },
    cost: 0.0123,
    user: {
      id: "u-demo",
      role: "user",
      content: "审查最近的提交并推送到远端，确认分支状态",
      createdAt: now - 20_000,
    },
    assistant: {
      id: "a-demo",
      role: "assistant",
      content: "审查通过：提交已创建并已推送，**main** 和远端的提交现在都指向 `3070cee`。",
      createdAt: now,
    },
    tools: [
      makeTool(1, "t1", "bash", "git status --short && git log --oneline -5", "??  notes.md\n3070cee Merge branch 'main'"),
      makeTool(1, "t2", "read", "D:/code/hl-agents/package.json", '{\n  "name": "hl-agents"\n}'),
      makeTool(2, "t3", "bash", "cd repo && git fetch origin", "From https://github.com/example/hl-agents\n * [new branch] main -> origin/main"),
      makeTool(2, "t4", "bash", "git diff --stat origin/main...HEAD", "3 files changed"),
      makeTool(3, "t5", "bash", "git push origin main", "remote rejected", "error", "TOOL_ERROR"),
      makeTool(3, "t6", "bash", "git -c credential.helper=!gh auth git-credential push origin main", "Everything up-to-date"),
      makeTool(4, "t7", "bash", "git rev-parse HEAD && git ls-remote origin refs/heads/main", "3070cee184fd5720df6f9a34029a0d19782f4611\trefs/heads/main"),
      makeTool(4, "t8", "bash", 'echo "--- remote HEAD ---"', "--- remote HEAD ---"),
      makeTool(5, "t9", "bash", "echo done", "done"),
    ],
  });
}

function legacySnapshot() {
  const now = Date.now();
  const tools = Array.from({ length: 12 }, (_, index) =>
    makeTool(
      undefined,
      "legacy-" + index,
      index % 2 === 0 ? "bash" : "read",
      `legacy step ${index + 1}`,
      `legacy output ${index + 1}`,
    ),
  );
  return makeSnapshot({
    id: "turn-legacy",
    botId: "main",
    clientTurnId: "ct-legacy",
    status: "done",
    startedAt: now - 9000,
    endedAt: now,
    steps: 12,
    user: { id: "u-legacy", role: "user", content: "旧版本执行记录", createdAt: now - 10_000 },
    assistant: { id: "a-legacy", role: "assistant", content: "旧记录完成。", createdAt: now },
    tools,
  });
}

async function mockConversation(page: Page, snapshot: unknown): Promise<void> {
  await page.route("**/api/bots/main/conversation*", (route) =>
    route.fulfill({ json: snapshot }),
  );
  await page.route("**/api/bots/main/events*", (route) =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
}

async function openChat(page: Page, url: string): Promise<void> {
  await page.goto(url + "/chats?bot=main", { waitUntil: "domcontentloaded" });
  await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
}

test("新前端执行过程：轮次分组、首次调用摘要、步骤详情、旧记录平铺与移动端", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([]),
    allowBash: false,
    overrides: { maxSteps: 4, maxToolCalls: 4 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const contexts: BrowserContext[] = [];
  try {
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }

    // ── 桌面端：轮次轨迹 ────────────────────────────────────────────────
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    contexts.push(context);
    await context.addInitScript(() => {
      try {
        localStorage.setItem("hl.theme", "dark");
      } catch {
        // ignore
      }
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await mockConversation(page, roundSnapshot());
    await openChat(page, host.baseUrl);

    const section = page.locator('section[aria-label="执行过程"]');
    await section.waitFor({ timeout: 15_000 });
    // 折叠态：展示轮数、步数、用时、异常摘要，以及第一次工具调用
    await section.getByText("5 轮", { exact: true }).waitFor();
    await section.getByText("9 步操作", { exact: true }).waitFor();
    await section.getByText("用时 18 秒", { exact: true }).waitFor();
    await section.getByText("1 次异常已恢复", { exact: true }).waitFor();
    await section.getByText("首次调用 执行命令").waitFor();
    await section.getByText("git status --short && git log --oneline -5").waitFor();
    assert.equal(await section.getByRole("button", { name: /第 1 轮/ }).count(), 0);

    // 展开执行过程 → 看到轮次分组
    await section.locator("> button").click();
    await section.getByText("5 个轮次分组").waitFor({ timeout: 10_000 });
    for (const round of [1, 2, 3, 4, 5]) {
      await section.getByRole("button", { name: new RegExp(`^第 ${round} 轮`) }).waitFor();
    }
    await section.getByText("1 异常", { exact: true }).waitFor();

    // 展开第 1 轮并展开第一步详情
    await section.getByRole("button", { name: /^第 1 轮/ }).click();
    await section.getByRole("button", { name: "展开 执行命令 详情" }).first().click();
    await section.getByText("命令 / 参数").waitFor();
    await section.getByText("??  notes.md").waitFor();
    await section.getByRole("button", { name: "收起 执行命令 详情" }).waitFor();
    await section.getByRole("button", { name: "收起 执行命令 详情" }).click();
    assert.equal(await section.getByText("命令 / 参数").count(), 0);

    // 展开全部 / 全部折叠
    await section.getByRole("button", { name: "展开全部" }).click();
    await section.getByRole("button", { name: "全部折叠" }).waitFor();
    assert.ok((await section.getByRole("button", { name: "展开 执行命令 详情" }).count()) >= 5);
    await section.getByRole("button", { name: "全部折叠" }).click();
    await section.getByRole("button", { name: "展开全部" }).waitFor();

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));

    // ── 旧记录平铺分页 ──────────────────────────────────────────────────
    const legacyPage = await context.newPage();
    const legacyErrors: string[] = [];
    legacyPage.on("pageerror", (error) => legacyErrors.push(error.message));
    await mockConversation(legacyPage, legacySnapshot());
    await openChat(legacyPage, host.baseUrl);
    const legacySection = legacyPage.locator('section[aria-label="执行过程"]');
    await legacySection.waitFor({ timeout: 15_000 });
    await legacySection.getByText("12 轮", { exact: true }).waitFor();
    await legacySection.getByText("12 步操作", { exact: true }).waitFor();
    await legacySection.getByText("首次调用 执行命令").waitFor();
    await legacySection.locator("> button").click();
    await legacySection.getByText("旧版本未保存每步所属轮次，以下按执行顺序展示").waitFor();
    await legacySection.getByRole("button", { name: "显示全部 12 步" }).click();
    await legacySection.getByRole("button", { name: "收起", exact: true }).waitFor();
    assert.equal(await legacySection.getByRole("button", { name: /^再显示/ }).count(), 0);
    await legacySection.getByRole("button", { name: "收起", exact: true }).click();
    await legacySection.getByRole("button", { name: "再显示 4 步（还剩 4 步）" }).waitFor();
    assert.deepEqual(legacyErrors, [], legacyErrors.join("\n"));

    // ── 移动端 390×844 ──────────────────────────────────────────────────
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    contexts.push(mobile);
    await mobile.addInitScript(() => {
      try {
        localStorage.setItem("hl.theme", "dark");
      } catch {
        // ignore
      }
    });
    const mobilePage = await mobile.newPage();
    const mobileErrors: string[] = [];
    mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));
    await mockConversation(mobilePage, roundSnapshot());
    await openChat(mobilePage, host.baseUrl);
    const mobileSection = mobilePage.locator('section[aria-label="执行过程"]');
    await mobileSection.waitFor({ timeout: 15_000 });
    await mobileSection.getByText("5 轮", { exact: true }).waitFor();
    await mobileSection.getByText("首次调用 执行命令").waitFor();
    await mobileSection.locator("> button").click();
    await mobileSection.getByRole("button", { name: /^第 1 轮/ }).click();
    await mobileSection.getByRole("button", { name: "展开 执行命令 详情" }).first().click();
    await mobileSection.getByText("命令 / 参数").waitFor();
    const overflow = await mobilePage.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number; clientWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
    });
    assert.equal(overflow, 0, `移动端执行过程横向溢出：${overflow}`);
    assert.deepEqual(mobileErrors, [], mobileErrors.join("\n"));
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
});

function runningSnapshot() {
  const now = Date.now();
  return makeSnapshot({
    id: "turn-running",
    botId: "main",
    clientTurnId: "ct-running",
    status: "running",
    startedAt: now - 8_000,
    rounds: 2,
    steps: 3,
    user: { id: "u-running", role: "user", content: "执行长时间任务", createdAt: now - 9_000 },
    assistant: { id: "a-running", role: "assistant", content: "", createdAt: now - 9_000 },
    tools: [
      makeTool(1, "r1", "bash", "echo step1", "step1", "done"),
      makeTool(1, "r2", "delegate_task", "子任务", "正在处理", "done"),
      makeTool(2, "r3", "bash", "sleep 60", "", "running"),
    ],
  });
}

test("新前端运行中布局稳定：计时不引起执行过程头部高度抖动、聊天滚动区固定槽位", async (t) => {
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
  let context: BrowserContext | undefined;
  try {
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    await mockConversation(page, runningSnapshot());
    await openChat(page, host.baseUrl);

    const scroller = page.locator(".chat-scroll");
    await scroller.waitFor({ timeout: 15_000 });
    const scrollStyles = await scroller.evaluate((el) => {
      const style = (globalThis as unknown as { getComputedStyle: (node: unknown) => {
        overflowAnchor: string;
        scrollbarGutter: string;
      } }).getComputedStyle(el);
      return { overflowAnchor: style.overflowAnchor, scrollbarGutter: style.scrollbarGutter };
    });
    assert.equal(scrollStyles.overflowAnchor, "none");
    assert.ok(scrollStyles.scrollbarGutter.includes("stable"), scrollStyles.scrollbarGutter);

    const section = page.locator('section[aria-label="执行过程"]');
    await section.waitFor({ timeout: 15_000 });
    const header = section.locator("> button");
    const meta = header.locator("div > span.overflow-hidden").first();
    const whiteSpace = await meta.evaluate((el) =>
      (globalThis as unknown as { getComputedStyle: (node: unknown) => { whiteSpace: string } }).getComputedStyle(el).whiteSpace,
    );
    assert.equal(whiteSpace, "nowrap");
    const before = await header.boundingBox();
    await page.waitForTimeout(1_300);
    const after = await header.boundingBox();
    assert.ok(before && after);
    assert.equal(Math.round(after.height), Math.round(before.height), "计时刷新不应改变执行过程头部高度");
  } finally {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
});
