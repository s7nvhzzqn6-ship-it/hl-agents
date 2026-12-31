import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium, type Page } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

async function createBot(serverUrl: string, input: Record<string, unknown>): Promise<{ id: string; name: string }> {
  const response = await fetch(serverUrl + "/api/bots", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const text = await response.text();
  assert.ok(response.ok, `create bot failed ${response.status}: ${text}`);
  return JSON.parse(text) as { id: string; name: string };
}

async function clickNav(page: Page, label: string): Promise<void> {
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: label, exact: true }).click();
}

async function closeDialogByEscape(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
}

test("新前端逐页点击交互 E2E：模拟人工操作", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([
      [{ type: "text", delta: "交互回复1" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "交互回复2" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "交互回复3" }, { type: "done", stopReason: "end" }],
    ]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const dev = await createBot(host.baseUrl, { name: "开发助手", purpose: "开发", group: "开发组" });
    await createBot(host.baseUrl, { name: "运营助手", purpose: "运营", group: "运营组" });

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

    // ── 对话：侧栏点击 Bot、发送消息、分组折叠/搜索 ───────────────────────
    await page.goto(host.baseUrl + "/", { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/chats/, { timeout: 10_000 });
    await page.getByRole("button", { name: "打开助理 开发助手" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "打开助理 开发助手" }).click();
    await page.waitForURL(new RegExp("bot=" + dev.id), { timeout: 10_000 });
    await page.getByRole("heading", { name: "开发助手" }).waitFor({ timeout: 15_000 });
    const chatInput = page.getByLabel("输入消息");
    await chatInput.waitFor({ timeout: 15_000 });
    await chatInput.fill("你好");
    await chatInput.press("Enter");
    await page.getByText("交互回复1").first().waitFor({ timeout: 20_000 });

    await page.getByLabel("搜索侧栏").fill("运营");
    await page.getByRole("button", { name: "打开助理 运营助手" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "打开助理 开发助手" }).count(), 0);
    await page.getByLabel("搜索侧栏").fill("");
    // 活跃 Bot 所在组不会折叠；其他组可以折叠
    await page.getByRole("button", { name: "开发组" }).click();
    assert.equal(await page.getByRole("button", { name: "打开助理 开发助手" }).count(), 1);
    await page.getByRole("button", { name: "运营组" }).click();
    assert.equal(await page.getByRole("button", { name: "打开助理 运营助手" }).count(), 0);
    await page.getByRole("button", { name: "运营组" }).click();
    await page.getByRole("button", { name: "打开助理 运营助手" }).waitFor();

    // ── 今天：切换四个 Tab、打开/关闭新建事项与个人档案 ────────────────────
    await clickNav(page, "今天");
    await page.waitForURL(/\/today/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "今天" }).waitFor();
    for (const tab of ["在跟进", "建议", "通知", "等你决定"]) {
      await page.getByRole("tab", { name: new RegExp(tab) }).click();
    }
    await page.getByRole("button", { name: "新建事项" }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.getByRole("button", { name: "个人档案" }).click();
    await page.getByRole("dialog").waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
    assert.equal(await page.getByRole("dialog").count(), 0);

    // ── 我的助理：新建 Bot、打开详情逐 Tab 点击、关闭返回 ─────────────────
    await clickNav(page, "我的助理");
    await page.waitForURL(/\/agents/, { timeout: 10_000 });
    await page.getByRole("button", { name: "新建助理" }).first().click();
    await page.getByRole("dialog").waitFor();
    await page.locator("#create-bot-name").fill("交互新助理");
    await page.locator("#create-bot-purpose").fill("交互测试");
    await page.locator("#create-bot-group").fill("测试组");
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click();
    await page.getByText("交互新助理").first().waitFor({ timeout: 10_000 });
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.getByRole("button", { name: "详情" }).first().click();
    await page.waitForURL(/\/agents\//, { timeout: 10_000 });
    for (const tab of ["概览", "身份与工作区", "模型与提示词", "工具", "Skills", "MCP", "连接器", "编码助手", "自学习", "部署与远端", "检查点", "模板", "危险操作"]) {
      const trigger = page.getByRole("tab", { name: tab, exact: true });
      if ((await trigger.count()) > 0) await trigger.click();
    }
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/agents$/, { timeout: 10_000 });

    // ── IM / Gateway：未配置状态提示 + 前往 Gateway 账号 + 返回 ──────────
    await clickNav(page, "IM");
    await page.waitForURL(/\/connections/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "IM", level: 1 }).waitFor();
    await page.getByRole("tab", { name: "私聊" }).click();
    await page.getByRole("button", { name: "前往 Gateway 账号" }).click();
    await page.waitForURL(/\/gateway/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "Gateway 账号", level: 1 }).waitFor();
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/connections/, { timeout: 10_000 });

    // ── 能力分区：点击卡片进入子页、关闭返回 ────────────────────────────
    await clickNav(page, "技能");
    await page.waitForURL(/\/capabilities/, { timeout: 10_000 });
    for (const [linkName, pathPart] of [["技能库", "/skills"], ["MCP", "/mcp"], ["连接器", "/connectors"], ["插件", "/plugins"], ["模板", "/templates"]] as const) {
      await page.getByRole("link", { name: new RegExp(linkName) }).first().click();
      await page.waitForURL(new RegExp(pathPart), { timeout: 10_000 });
      await page.locator("header").first().waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: "关闭页面" }).click();
      await page.waitForURL(/\/capabilities/, { timeout: 10_000 });
    }

    // ── 资源库：点击卡片进入各子页，切换 Tab、打开/关闭弹窗 ──────────────
    await clickNav(page, "资料库");
    await page.waitForURL(/\/library/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "资料库", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: /知识库/ }).first().click();
    await page.waitForURL(/\/knowledge/, { timeout: 10_000 });
    for (const tab of ["注入索引", "整理建议", "知识文档"]) {
      await page.getByRole("tab", { name: tab }).click();
    }
    await page.getByRole("button", { name: "新建", exact: true }).click().catch(() => undefined);
    if ((await page.getByRole("dialog").count()) > 0) await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/library/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "资料库", level: 1 }).waitFor({ timeout: 15_000 });

    await page.getByRole("button", { name: /记忆/ }).first().click();
    await page.waitForURL(/\/memory/, { timeout: 10_000 });
    for (const tab of ["时间线", "长期事实", "情景记录", "MEMORY.md", "变更记录"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
    }
    await page.getByRole("button", { name: "写日记" }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/library/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "资料库", level: 1 }).waitFor({ timeout: 15_000 });

    await page.getByRole("button", { name: /保管库/ }).first().click();
    await page.waitForURL(/\/vault/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "保管库", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "新增" }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/library/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "资料库", level: 1 }).waitFor({ timeout: 15_000 });

    await page.getByRole("button", { name: /站点与手册/ }).first().click();
    await page.waitForURL(/\/sites/, { timeout: 10_000 });
    await page.getByRole("tab", { name: "操作手册" }).click();
    await page.getByRole("tab", { name: "站点账号" }).click();
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/library/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "资料库", level: 1 }).waitFor({ timeout: 15_000 });

    await page.getByRole("button", { name: /^文档/ }).first().click();
    await page.waitForURL(/\/documents/, { timeout: 10_000 });
    await page.getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/library/, { timeout: 10_000 });

    // ── 例行任务：逐子页点击、切换 Tab、打开/关闭新建弹窗 ────────────────
    await clickNav(page, "自动任务");
    await page.waitForURL(/\/routines/, { timeout: 10_000 });
    await page.getByRole("link", { name: /定时任务/ }).first().click();
    await page.waitForURL(/\/scheduled/, { timeout: 10_000 });
    await page.getByRole("tab", { name: /运行记录/ }).click();
    await page.getByRole("tab", { name: /定时任务/ }).click();
    await page.getByRole("button", { name: "新建任务" }).first().click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/routines/, { timeout: 10_000 });

    await page.getByRole("link", { name: /工作流/ }).first().click();
    await page.waitForURL(/\/workflows/, { timeout: 10_000 });
    for (const tab of ["运行记录", "待我审批", "流程定义"]) {
      await page.getByRole("tab", { name: new RegExp(tab) }).click();
    }
    await page.getByRole("button", { name: "新建工作流" }).first().click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/routines/, { timeout: 10_000 });

    await page.getByRole("link", { name: /网页任务/ }).first().click();
    await page.waitForURL(/\/webjobs/, { timeout: 10_000 });
    await page.getByRole("button", { name: "新建网页任务" }).first().click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/routines/, { timeout: 10_000 });

    await page.getByRole("link", { name: /收件箱/ }).first().click();
    await page.waitForURL(/\/inbox/, { timeout: 10_000 });
    await page.getByRole("tab", { name: /未读/ }).click();
    await page.getByRole("tab", { name: /全部/ }).click();
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/routines/, { timeout: 10_000 });

    // ── 设置：逐 Tab 点击、外观主题切换 + 恢复 ───────────────────────────
    await clickNav(page, "设置");
    await page.waitForURL(/\/settings/, { timeout: 10_000 });
    for (const tab of ["外观", "模型与系统", "执行手", "语音", "助手", "数据", "关于与账号", "概览"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
    }
    await page.getByRole("tab", { name: "外观", exact: true }).click();
    await page.getByRole("button", { name: "深色", exact: true }).click();
    assert.equal(
      await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { getAttribute: (name: string) => string | null } } }).document.documentElement.getAttribute("data-theme")),
      "dark",
    );
    await page.getByRole("button", { name: "浅色", exact: true }).click();
    assert.equal(
      await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { getAttribute: (name: string) => string | null } } }).document.documentElement.getAttribute("data-theme")),
      "light",
    );

    // ── UI Kit：弹窗/确认/命令面板/Toast/Tabs 人机点击 ───────────────────
    await page.goto(host.baseUrl + "/ui-kit", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "打开 Modal" }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.getByRole("button", { name: "打开 Confirm" }).click();
    await page.getByRole("alertdialog").waitFor();
    await page.getByRole("button", { name: "取消" }).click();
    assert.equal(await page.getByRole("alertdialog").count(), 0);
    await page.getByRole("button", { name: "打开 Command" }).click();
    await page.getByRole("dialog").waitFor();
    await closeDialogByEscape(page);
    await page.getByRole("button", { name: "Toast" }).click();
    await page.getByText("操作成功").waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "Popover" }).click();
    await page.getByText("Popover 内容").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "配置" }).click();

    // ── 本地群聊：通过 IM → 群聊 弹窗创建，进入群聊发送消息并收到助理回复 ──
    await clickNav(page, "IM");
    await page.waitForURL(/\/connections/, { timeout: 10_000 });
    await page.getByRole("tab", { name: "群聊", exact: true }).click();
    await page.getByRole("button", { name: "新建群聊" }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel("群聊名称").fill("人机交互测试群");
    await createDialog.getByRole("checkbox", { name: "选择 开发助手" }).click();
    await createDialog.getByRole("checkbox", { name: "选择 运营助手" }).click();
    await createDialog.getByRole("button", { name: "创建群聊" }).click();
    await page.getByRole("heading", { name: "人机交互测试群" }).waitFor({ timeout: 15_000 });
    await page.getByRole("tab", { name: "群聊", exact: true }).waitFor();
    const roomInput = page.getByLabel("群聊输入框");
    await roomInput.waitFor({ timeout: 10_000 });
    // 本地群聊输入框同样支持 @ 候选列表
    await roomInput.fill("@开");
    const localMentionList = page.getByRole("listbox", { name: "提及成员" });
    await localMentionList.waitFor({ state: "visible", timeout: 5_000 });
    await localMentionList.getByRole("option", { name: /开发助手/ }).waitFor({ timeout: 5_000 });
    await roomInput.press("Escape");
    await roomInput.fill("@开发助手 群聊交互测试");
    await page.getByText("将询问 @开发助手").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("群聊交互测试").first().waitFor({ timeout: 10_000 });
    await page.getByText("交互回复2").first().waitFor({ timeout: 20_000 });
    // 本地群聊设置提供升级为共享群聊入口
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("button", { name: "升级为共享群聊…" }).waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Escape");
    // 嵌入在 IM 内：会话列表与分区仍保留
    await page.getByRole("tab", { name: "群聊", exact: true }).waitFor();
    await page.getByRole("button", { name: /打开群聊 人机交互测试群/ }).waitFor();

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
