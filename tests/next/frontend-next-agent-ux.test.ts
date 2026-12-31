import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { chromium, type Page } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

const DRAFT_BODY = [
  "## 触发条件",
  "读取日志时反复临时写脚本。",
  "## 前置检查",
  "确认已有日志解析脚本与权限。",
  "## 步骤",
  "1. 读取日志路径与目标字段。",
  "2. 调用可复用脚本输出结果。",
  "## 验证",
  "运行最小验证命令，退出码为 0。",
  "## 已知坑",
  "不要忽略工具失败输出。",
].join("\n");

function noHorizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = (
      globalThis as unknown as {
        document: { documentElement: { scrollWidth: number; clientWidth: number } };
      }
    ).document;
    return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
  });
}

test("新前端自学习页与后台任务面板：技能草稿编辑/发布、helper 资产、效率对比与任务取消", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-agent-ux-"));
  const host = await createTestHost({
    provider: new FakeProvider([]),
    allowBash: false,
    skillsDir: path.join(root, "skills"),
    extraServerOptions: { staticDir },
    cleanupWorkspace: true,
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const manager = host.server.manager as unknown as {
      learning: {
        recordCapabilityGaps(
          botId: string,
          turnId: string,
          drafts: Array<{
            summary: string;
            missingCapability: string;
            suggestedSkill?: string;
            evidence: string;
          }>,
        ): Promise<Array<{ id: string }>>;
        upsertSkillDraft(
          botId: string,
          input: {
            gapId: string;
            name: string;
            description: string;
            triggers: string[];
            body: string;
          },
        ): Promise<{ id: string }>;
        recordTurn(
          botId: string,
          turn: Record<string, unknown>,
          options?: Record<string, unknown>,
        ): Promise<unknown>;
      };
      recordWorkerHelperAsset(
        botId: string,
        asset: { workerId: string; mode: string; path: string; content: string },
      ): Promise<void>;
      recordBackgroundWorkerStart(
        botId: string,
        record: { workerId: string; mode: string; tier: string; model: string; task: string },
      ): Promise<void>;
    };
    const gapDraft = {
      summary: "读取日志反复临时写脚本",
      missingCapability: "可复用的日志解析脚本",
      suggestedSkill: "log-parser-draft",
      evidence: "跑 node 脚本失败",
    };
    await manager.learning.recordCapabilityGaps("main", "turn-gap-1", [gapDraft]);
    const gaps = await manager.learning.recordCapabilityGaps("main", "turn-gap-2", [gapDraft]);
    await manager.learning.upsertSkillDraft("main", {
      gapId: gaps[0]!.id,
      name: "log-parser-draft",
      description: "日志解析草稿",
      triggers: ["日志解析", "读取日志"],
      body: DRAFT_BODY,
    });
    await manager.recordWorkerHelperAsset("main", {
      workerId: "w-helper-1",
      mode: "execute",
      path: "scripts/log-helper.sh",
      content: "#!/bin/sh\necho log-parser-helper\n",
    });
    await manager.recordWorkerHelperAsset("main", {
      workerId: "w-helper-2",
      mode: "execute",
      path: "scripts/log-helper.sh",
      content: "#!/bin/sh\necho log-parser-helper\n",
    });
    const now = Date.now();
    const turn = (id: string, steps: number) => ({
      id,
      botId: "main",
      clientTurnId: "c-" + id,
      status: "done",
      startedAt: now - 1000,
      endedAt: now,
      steps,
      user: { id: "u-" + id, role: "user", content: "处理日志", createdAt: now - 1000 },
      assistant: { id: "a-" + id, role: "assistant", content: "完成", createdAt: now },
      tools: [],
      usage: { inputTokens: 100, outputTokens: 50 },
      cost: 0.001,
    });
    await manager.learning.recordTurn("main", turn("trace-recall", 2), {
      lessons: [{ id: "doc-1", title: "日志经验", type: "pitfall", score: 1 }],
      rules: ["rule-1"],
    });
    await manager.learning.recordTurn("main", turn("trace-plain", 5), {});
    // 后台命令任务 + 后台子代理各一条
    const jobDir = path.join(host.workspace, ".hl", "jobs", "job-ui-demo");
    await mkdir(jobDir, { recursive: true });
    await writeFile(
      path.join(jobDir, "meta.json"),
      JSON.stringify({
        jobId: "job-ui-demo",
        command: "echo ui-job-running",
        createdAt: now,
        environment: "windows",
        pidFile: "pid",
      }),
    );
    await writeFile(path.join(jobDir, "output.log"), "ui-job-output\n");
    await manager.recordBackgroundWorkerStart("main", {
      workerId: "w-ui-demo",
      mode: "execute",
      tier: "fast",
      model: "deepseek-v4-flash",
      task: "端到端后台子任务",
    });

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(host.baseUrl + "/agents/main?tab=learning", { waitUntil: "domcontentloaded" });
    await page.getByText("技能草稿", { exact: true }).waitFor({ timeout: 15_000 });
    await page.getByText("读取日志反复临时写脚本").first().waitFor();
    await page.getByText("出现 2 次").first().waitFor();
    await page.getByText("log-helper.sh", { exact: true }).waitFor();
    await page.getByText("召回前后效率对比").waitFor();
    await page.getByText(/规则 rule-1/).waitFor();

    const bodyInput = page.getByLabel("技能正文");
    assert.match(await bodyInput.inputValue(), /## 触发条件/);
    await bodyInput.fill(DRAFT_BODY + "\n补充：E2E 已编辑。");
    await page.getByRole("button", { name: "保存修改" }).click();
    await page.getByText("已保存技能草稿").waitFor({ timeout: 10_000 }).catch(() => undefined);
    await page.getByRole("button", { name: "发布技能" }).click();
    await page.getByText(/log-parser-draft（已发布/).waitFor({ timeout: 15_000 });
    await mkdir("tmp", { recursive: true });
    await page.screenshot({ path: "tmp/ui-check-learning.png", fullPage: true });
    assert.equal(await page.getByRole("button", { name: "发布技能" }).count(), 0);

    // 移动端自学习页无横向溢出
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(host.baseUrl + "/agents/main?tab=learning", { waitUntil: "domcontentloaded" });
    await mobilePage.getByText("技能草稿", { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await noHorizontalOverflow(mobilePage), 0, "移动端自学习页出现横向溢出");
    await mobile.close();

    // 聊天页后台任务面板：真实 API 展示、停止 job、取消 worker
    await page.goto(host.baseUrl + "/chats?bot=main", { waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    await page.getByText("后台任务", { exact: true }).waitFor({ timeout: 15_000 });
    await page.getByText(/job-ui-demo/).waitFor();
    await page.getByText(/端到端后台子任务/).waitFor();
    await page.screenshot({ path: "tmp/ui-check-background.png", fullPage: true });
    // 停止 job 后该行消失；后台子代理仍在运行时面板保留
    await page.getByRole("button", { name: "停止 job-ui-demo" }).click();
    await page.getByText(/job-ui-demo/).waitFor({ state: "detached", timeout: 10_000 });
    await page.getByText(/端到端后台子任务/).waitFor();
    // 取消最后一个运行中任务后面板整体收起，不长期占用输入区空间
    await page.getByRole("button", { name: "取消子任务 w-ui-demo" }).click();
    await page.getByText("后台任务", { exact: true }).waitFor({ state: "detached", timeout: 10_000 });
    assert.deepEqual(errors, [], errors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined);
  }
});

test("新前端执行过程：子代理步骤与护栏拦截使用警告样式而非红色故障", async (t) => {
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
    const now = Date.now();
    const snapshot = {
      conversation: {
        botId: "main",
        status: "active",
        createdAt: new Date(now - 100_000).toISOString(),
        updatedAt: new Date(now).toISOString(),
        usage: { inputTokens: 0, outputTokens: 0 },
      },
      turns: [
        {
          id: "turn-ux-tools",
          botId: "main",
          clientTurnId: "ct-ux-tools",
          status: "done",
          startedAt: now - 12_000,
          endedAt: now,
          steps: 2,
          user: { id: "u1", role: "user", content: "跑测试并检查护栏", createdAt: now - 12_000 },
          assistant: {
            id: "a1",
            role: "assistant",
            content: [
              "## 执行结果",
              "",
              "设备已恢复，**07 测试例** 全部通过。",
              "",
              "- **结果文件**：`liuliangshaixuan/results/007.md`",
              "- **流程**：步骤 1 清场 PASS，56/56 通过。",
              "- **收尾**：7 张表已删除干净。",
              "",
              "> 结论：全部 PASS。",
            ].join("\n"),
            createdAt: now,
          },
          tools: [
            {
              callId: "call-delegate",
              name: "delegate_task",
              state: "done",
              round: 1,
              summary: "跑测试并检查护栏",
              preview: "子代理摘要",
              steps: [
                { name: "bash", state: "done", summary: "npm test", preview: "PASS" },
                { name: "write", state: "done", summary: "src/a.ts", preview: "ok" },
                {
                  name: "bash",
                  state: "done",
                  summary:
                    "cd /root/code/liushai/ceshi && source /root/code/nps-skills/env.sh >/dev/null 2>&1\necho ok",
                  preview: JSON.stringify({ ok: true, lines: ["a", "b"] }),
                },
              ],
            },
            {
              callId: "call-guardrail",
              name: "bash",
              state: "error",
              round: 2,
              summary: "bash 第 7 次直接执行",
              preview: "DELEGATE_REQUIRED: 请改用 delegate_task 分阶段执行",
              errorCode: "DELEGATE_REQUIRED",
            },
          ],
        },
      ],
      activeTurn: null,
      lastSeq: 10,
      epoch: "ux-tools-test",
      hasMore: false,
      contextUsage: {
        used: 4200,
        limit: 64000,
        ratio: 0.065,
        breakdown: { system: 1000, tools: 1500, messages: 1700 },
      },
    };
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/bots/main/conversation*", (route) =>
      route.fulfill({ json: snapshot }),
    );
    await page.route("**/api/bots/main/events*", (route) =>
      route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
    );
    await page.route("**/api/bots/main/background", (route) =>
      route.fulfill({ json: { jobs: [], workers: [] } }),
    );
    await page.goto(host.baseUrl + "/chats?bot=main", { waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    // 执行结果 Markdown 排版：标题分隔线、列表间距、引用块清晰
    const markdown = page.locator(".markdown").first();
    await markdown.getByRole("heading", { name: "执行结果" }).waitFor();
    await markdown.getByText("结果文件").waitFor();
    await markdown.getByText("结论：全部 PASS。").waitFor();
    const mdStyles = await markdown.evaluate((root) => {
      const scope = globalThis as unknown as {
        getComputedStyle: (node: unknown) => {
          borderBottomStyle: string;
          display: string;
          rowGap: string;
          marginTop: string;
        };
      };
      const heading = root.querySelector("h2");
      const list = root.querySelector("ul");
      const blockquote = root.querySelector("blockquote");
      const headingStyle = heading ? scope.getComputedStyle(heading) : null;
      const listStyle = list ? scope.getComputedStyle(list) : null;
      const quoteStyle = blockquote ? scope.getComputedStyle(blockquote) : null;
      return {
        headingBorder: headingStyle?.borderBottomStyle ?? "",
        listDisplay: listStyle?.display ?? "",
        listGap: Number.parseFloat(listStyle?.rowGap ?? "0") || 0,
        quoteMargin: Number.parseFloat(quoteStyle?.marginTop ?? "0") || 0,
      };
    });
    assert.equal(mdStyles.headingBorder, "solid");
    assert.equal(mdStyles.listDisplay, "flex");
    assert.ok(mdStyles.listGap > 0, "列表项应有行间距");
    assert.ok(mdStyles.quoteMargin > 0, "引用块应有上下间距");
    const section = page.locator('section[aria-label="执行过程"]');
    await section.waitFor({ timeout: 15_000 });
    await section.locator("> button").click();
    await section.getByRole("button", { name: /^第 1 轮/ }).click();
    await section.getByRole("button", { name: "展开 子任务 详情" }).click();
    await section.getByText("子代理执行", { exact: true }).waitFor();
    await section.getByText("子代理步骤 · 3").waitFor();
    assert.equal(await page.getByRole("button", { name: "跟随最新" }).count(), 0);
    await section.getByText("npm test").waitFor();
    // 单个执行步骤默认折叠，点击后展开输入/输出；再次点击可收起
    const bashSteps = section.getByRole("button", { name: /^展开 执行命令 详情$/ });
    assert.equal(await bashSteps.count(), 2);
    await bashSteps.nth(0).click();
    await section.getByText("PASS").waitFor();
    await section.getByRole("button", { name: "收起 执行命令 详情" }).click();
    await section.getByText("PASS").waitFor({ state: "detached" });
    // 展开长命令步骤：输入完整换行展示（不是单行截断），JSON 输出格式化缩进
    await bashSteps.nth(1).click();
    const longInput = section.locator("pre").filter({ hasText: "echo ok" }).first();
    await longInput.waitFor();
    assert.match(await longInput.innerText(), /source \/root\/code\/nps-skills\/env\.sh/);
    const inputStyle = await longInput.evaluate((el) => {
      const scope = globalThis as unknown as {
        getComputedStyle: (node: unknown) => { whiteSpace: string; textOverflow: string };
      };
      const style = scope.getComputedStyle(el);
      return { whiteSpace: style.whiteSpace, textOverflow: style.textOverflow };
    });
    assert.equal(inputStyle.whiteSpace, "pre-wrap", "输入应以 pre-wrap 自动换行，不截断");
    assert.equal(inputStyle.textOverflow, "clip", "输入不应使用 ellipsis 截断");
    await section.getByText(/"ok": true/).waitFor();
    await section.getByRole("button", { name: /^第 2 轮/ }).click();
    await section.getByText("1 次护栏拦截").waitFor();
    await section.getByText("1 拦截", { exact: true }).waitFor();
    // 护栏错误显示中文提示而非“失败”/裸错误码
    const guardrailRow = section
      .locator("button")
      .filter({ hasText: "请改用子代理执行" })
      .first();
    await guardrailRow.waitFor({ timeout: 10_000 });
    await guardrailRow.click();
    await section.getByText("拦截说明与改法").waitFor();
    await section.getByText(/DELEGATE_REQUIRED: 请改用 delegate_task/).waitFor();
    await mkdir("tmp", { recursive: true });
    await page.screenshot({ path: "tmp/ui-check-guardrail.png", fullPage: true });
    assert.equal(await section.getByText("失败", { exact: true }).count(), 0);
    assert.deepEqual(errors, [], errors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
