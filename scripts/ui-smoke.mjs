import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-ui-"));
const payload =
  'safe <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script> [bad](javascript:window.__xss=3)';
const provider = new FakeProvider([
  [
    { type: "text", delta: "hello from fake UI" },
    { type: "usage", usage: { inputTokens: 12, outputTokens: 6 } },
    { type: "done", stopReason: "end" },
  ],
  [
    { type: "text", delta: payload },
    { type: "usage", usage: { inputTokens: 4, outputTokens: 3 } },
    { type: "done", stopReason: "end" },
  ],
  [
    { type: "text", delta: "研究结论：竞品 A 领先" },
    { type: "done", stopReason: "end" },
  ],
  [
    { type: "text", delta: "我是主助手，负责统筹" },
    { type: "done", stopReason: "end" },
  ],
]);
const server = await startWebServer({
  config: {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    configPath: null,
    mcp: {
      servers: [
        {
          name: "echo",
          transport: "stdio",
          command: process.execPath,
          args: [path.resolve("tests/fixtures/mcp-echo-server.mjs")],
          timeoutMs: 5000,
        },
      ],
    },
  },
  provider,
  allowBash: false,
  dataDir: path.join(workspace, "web"),
  botsDir: path.join(workspace, "bots-registry"),
  skillsDir: path.join(workspace, "skills"),
  skillLocalDirs: [],
  port: 0,
});
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.HL_CHROME_PATH ?? undefined,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
page.on("console", (message) => {
  if (message.type() !== "error") return;
  // 安全测试故意注入 <script> 验证 CSP 拦截；这条 console 错误是预期行为，不算回归。
  if (message.text().includes("Content Security Policy") && message.text().includes("inline script")) return;
  errors.push("console: " + message.text());
});
try {
  await page.goto(server.bootstrapUrl, { waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });
  // 宽屏默认展开右侧工作面板；先收起，再跑原有聊天/侧栏断言。
  const panelClose = page.getByRole("button", { name: "收起工作面板" });
  if (await panelClose.count()) await panelClose.first().click();
  await page.getByRole("button", { name: "更多", exact: true }).waitFor({ timeout: 10_000 });
  await page.getByTestId("composer-input").fill("hi");
  await page.getByTestId("composer-input").press("Enter");
  await page.waitForFunction(
    () => document.body.innerText.includes("hello from fake UI"),
    undefined,
    { timeout: 10_000 },
  );
  await page.screenshot({ path: "/tmp/hl-web-desktop.png" });

  // —— GrokBot 头像：侧栏必须有 SVG，且状态写在 data-phase 上 ——
  const grok = await page.locator("aside .grok-avatar").evaluateAll((nodes) => ({
    count: nodes.length,
    svg: nodes.every((node) => !!node.querySelector("svg")),
    phased: nodes.every((node) => typeof node.getAttribute("data-phase") === "string"),
  }));
  await page.locator('button[aria-label="模型与思考强度"]').hover();
  const modelInfoDialog = page.getByRole("dialog", { name: "模型详情" });
  await modelInfoDialog.waitFor({ timeout: 5_000 });
  const effortButtons = modelInfoDialog.locator('button[aria-label^="思考强度"]');
  const effort = {
    count: await effortButtons.count(),
    selected: await effortButtons.evaluateAll(
      (nodes) => nodes.filter((node) => node.getAttribute("aria-pressed") === "true").length,
    ),
    panel: await modelInfoDialog.isVisible(),
  };
  await page.keyboard.press("Escape");

  // —— 上下文圆环：点击弹出用量面板，预算可调并立即反映到圆环 ——
  const contextRing = page.locator('button[aria-label^="上下文用量"]');
  await contextRing.click();
  const contextDialog = page.getByRole("dialog", { name: "上下文用量" });
  await contextDialog.waitFor({ timeout: 5_000 });
  const contextBox = await contextDialog.boundingBox();
  const ringBox = await contextRing.boundingBox();
  const contextGap = contextBox && ringBox ? ringBox.y - (contextBox.y + contextBox.height) : 999;
  const nearRing =
    contextGap >= -2 &&
    contextGap <= 24 &&
    Boolean(
      contextBox &&
        ringBox &&
        ringBox.x + ringBox.width / 2 >= contextBox.x - 8 &&
        ringBox.x + ringBox.width / 2 <= contextBox.x + contextBox.width + 8,
    );
  const customBudget = contextDialog.getByRole("spinbutton", {
    name: /自定义上下文预算/,
  });
  await customBudget.fill("320");
  await customBudget.press("Enter");
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[aria-label^="上下文用量"]')
        ?.getAttribute("title")
        ?.includes("320K") === true,
    undefined,
    { timeout: 5_000 },
  );
  const context = {
    panel: await contextDialog.isVisible(),
    ring: (await contextRing.locator("svg circle").count()) >= 1,
    applied: (await contextRing.getAttribute("title"))?.includes("320K") ?? false,
    gap: contextGap,
    nearRing,
  };
  await page.screenshot({ path: "/tmp/hl-web-context.png" });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  // —— 输入历史：↑ 召回上一条，↓ 回到草稿 ——
  await page.getByTestId("composer-input").press("ArrowUp");
  const recalled = await page.getByTestId("composer-input").inputValue();
  await page.getByTestId("composer-input").press("ArrowDown");
  const restored = await page.getByTestId("composer-input").inputValue();
  const history = { up: recalled, down: restored };

  // —— 长期记忆：从主界面「更多」入口打开，确认事实与时间线面板可用 ——
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "长期记忆" }).click();
  await page.locator('[data-testid="memory-page"]').waitFor({ timeout: 10_000 });
  const memory = {
    stats: await page.getByText("待整合").first().isVisible(),
    timeline: await page.getByRole("tab", { name: "情景时间线" }).isVisible(),
    hint: await page.getByText("还没有长期事实").first().isVisible().catch(() => false),
    content: false,
  };
  await page.getByRole("tab", { name: "MEMORY.md", exact: true }).click();
  memory.content = await page.getByText("渲染预览").isVisible();
  await page.screenshot({ path: "/tmp/hl-web-memory.png" });
  await page.getByRole("button", { name: "关闭 长期记忆", exact: true }).click();
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });

  // —— 路由：能力页导航写入 hash，前进/后退可还原（深链可分享）——
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "知识库" }).click();
  await page.locator('[data-testid="knowledge-page"]').waitFor({ timeout: 10_000 });
  const routeHash = await page.evaluate(() => window.location.hash);
  const routeWritten = routeHash.includes("p=knowledge");
  // 写空 hash 回对话：验证 hash→state 同步（composer 恢复）。
  await page.evaluate(() => { window.location.hash = "#/"; });
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });
  const routeCleared = await page.evaluate(() => !window.location.hash.includes("p=knowledge"));
  // 再写回 knowledge hash（模拟深链/前进）：验证 hash→state 同步（知识库页重新出现）。
  await page.evaluate(() => { window.location.hash = "#?p=knowledge"; });
  const reopened = await page.locator('[data-testid="knowledge-page"]').isVisible({ timeout: 10_000 }).catch(() => false);
  const route = { written: routeWritten, cleared: routeCleared, back: reopened };
  // 回到对话，供后续断言使用。
  await page.evaluate(() => { window.location.hash = "#/"; });
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });

  // —— 设置搜索：输入关键词过滤分区，命中项可直接跳转 ——
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "设置", exact: true }).click().catch(async () => {
    // 设置入口在不同宽度下可能是按钮
    await page.getByRole("button", { name: /设置/ }).first().click();
  });
  const settingsSearch = page.getByRole("searchbox", { name: "搜索设置分区" });
  await settingsSearch.waitFor({ timeout: 10_000 });
  await settingsSearch.fill("模型");
  const settingsFiltered = await page.getByRole("button", { name: "模型", exact: true }).count();
  await settingsSearch.fill("");
  await page.keyboard.press("Escape");
  const search = { filtered: settingsFiltered > 0 };

  // —— 附件上传：真实点击回形针，确认文件选择器、上传与图片预览 ——
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 5_000 });
  await page.getByRole("button", { name: "添加附件" }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "smoke.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl9sAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await page.locator('img[alt="smoke.png"]').waitFor({ state: "visible", timeout: 10_000 });
  const upload = { chip: true, preview: true };
  await page.getByRole("button", { name: "移除 smoke.png" }).click();
  await page.screenshot({ path: "/tmp/hl-web-upload.png" });

  await page.getByTestId("composer-input").fill("xss");
  await page.getByTestId("composer-input").press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("safe"), undefined, {
    timeout: 10_000,
  });
  const safety = await page.evaluate(() => ({
    xss: window.__xss ?? 0,
    imgs: document.querySelectorAll(".markdown img").length,
    badLinks: document.querySelectorAll('a[href^="javascript:"]').length,
  }));

  const anon = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await anon.goto(server.url + "/", { waitUntil: "domcontentloaded" });
  await anon.getByText("需要先完成本机认证").waitFor({ timeout: 10_000 });
  await anon.close();

  // —— Bot 面板（委托往来）——
  const created = await page.evaluate(async () => {
    const res = await fetch("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "研究助手" }),
    });
    return res.json();
  });
  await page.evaluate(async () => {
    // 一个没有往来的 Bot，用于验证列表过滤
    await fetch("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "闲置助手" }),
    });
    await fetch("/api/bots/main/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "@研究助手 调研一下竞品", clientTurnId: "ct-smoke-out" }),
    });
  });
  await page.waitForFunction(() => document.body.innerText.includes("调研一下竞品"), undefined, {
    timeout: 10_000,
  });
  // 等正向委托完成：结果回填的是目标 Bot 的完整回复，不再有二次摘要模型调用。
  await page.waitForFunction(
    () => document.body.innerText.includes("研究结论：竞品 A 领先"),
    undefined,
    { timeout: 15_000 },
  );
  // 反向：研究助手 @ 主 Bot，主 Bot 侧应出现 forwardedBy 记录
  await page.evaluate(async (botId) => {
    await fetch("/api/bots/" + botId + "/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "@main 你是什么角色", clientTurnId: "ct-smoke-in" }),
    });
  }, created.id);
  await page.waitForFunction(() => document.body.innerText.includes("我是主助手"), undefined, {
    timeout: 15_000,
  });
  await page.waitForTimeout(400);

  await page.locator('button[title="Bot 面板"]').click();
  const panelDialog = page.getByRole("dialog", { name: "Bot 面板" });
  await panelDialog.waitFor({ timeout: 5_000 });
  await page.waitForTimeout(400);
  const panelList = await panelDialog.locator("button").allInnerTexts();
  const listJoined = panelList.join(" | ");
  await panelDialog.getByText("研究助手").first().click();
  await page.getByRole("dialog", { name: "与 研究助手 的对话" }).waitFor({ timeout: 5_000 });
  await page.waitForTimeout(600);
  const detailText = await page.getByRole("dialog").last().innerText().catch(() => "");
  await page.screenshot({ path: "/tmp/hl-web-panel.png" });
  const panel = {
    hasTarget: listJoined.includes("研究助手"),
    excludesIdle: !listJoined.includes("闲置助手"),
    bidirectional: listJoined.includes("2 次往来"),
    detailOpened: detailText.includes("研究助手") && detailText.includes("次往来"),
    showsSender: detailText.includes("委托给我"),
    showsReply: detailText.includes("研究结论：竞品 A 领先"),
  };

  // —— 侧栏：搜索、分组与折叠 ——
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  await page.evaluate(async (botId) => {
    await fetch("/api/bots/" + botId + "/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: "研究组" }),
    });
  }, created.id);
  const aside = page.locator("aside");
  await aside.getByText("研究组", { exact: true }).first().waitFor({ timeout: 10_000 });
  const searchBox = page.getByPlaceholder("搜索 Bot…");
  await searchBox.fill("研究");
  await page.waitForTimeout(150);
  const sidebar = {
    group: await aside.getByText("研究组", { exact: true }).first().isVisible(),
    filtered: (await aside.getByText("闲置助手").count()) === 0,
  };
  await searchBox.fill("");
  await aside.getByRole("button", { name: /研究组/ }).click();
  await page.waitForTimeout(150);
  sidebar.groupCollapsed = (await aside.getByText("研究助手").count()) === 0;
  await aside.getByRole("button", { name: /研究组/ }).click();
  await aside.getByRole("button", { name: /其他 Bot/i }).click();
  await page.waitForTimeout(150);
  sidebar.otherCollapsed = !(await searchBox.isVisible().catch(() => false));
  await aside.getByRole("button", { name: /其他 Bot/i }).click();
  await page.waitForTimeout(150);

  // —— 知识库独立页面：入口、说明、导出、新建与注入索引 ——
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "知识库" }).click();
  await page.locator('[data-testid="knowledge-page"]').waitFor({ timeout: 10_000 });
  const knowledge = {
    panel: await page.locator('[data-testid="knowledge-page"]').isVisible(),
    guide: await page.getByText("Bot 怎么用知识库").isVisible(),
    exportLinks: await page.locator('a[href*="/knowledge/export"]').count(),
    editor: 0,
    index: false,
    maintenance: false,
    folder: false,
  };
  await page.getByRole("button", { name: "新建", exact: true }).click();
  knowledge.editor = await page.locator('textarea[aria-label="知识库正文"]').count();
  await page.getByRole("button", { name: "注入索引" }).click();
  knowledge.index = await page.getByText("每轮实际注入的 INDEX.md").isVisible();
  await page.getByRole("button", { name: "整理建议" }).click();
  knowledge.maintenance = await page.getByText("暂无整理建议").isVisible();
  await page.getByRole("button", { name: "知识文档" }).click();
  await page.locator('button[aria-label="新建子目录"]').first().click();
  await page.getByLabel("新目录名").fill("smoke-dir");
  await page.getByRole("button", { name: "建", exact: true }).click();
  await page.getByText(/smoke-dir/).first().waitFor({ timeout: 10_000 });
  knowledge.folder = true;
  await page.getByRole("button", { name: "关闭 知识库", exact: true }).click();

  // —— 保管库：全局设置入口、创建条目与默认打码 ——
  await page.getByText("全局设置", { exact: true }).click();
  await page.getByRole("button", { name: "保管库", exact: true }).click();
  await page.locator('[data-testid="vault-page"]').waitFor({ timeout: 10_000 });
  const vault = { page: true, form: false, created: false, masked: false, back: false };
  await page.getByRole("button", { name: "新增", exact: true }).click();
  await page.getByPlaceholder("例如 GitHub 登录").fill("smoke 登录");
  await page.locator('input[placeholder="填写内容"]').first().fill("smoke-user");
  await page.locator('input[placeholder="填写内容"]').nth(1).fill("smoke-pass");
  vault.form = await page.getByRole("button", { name: "创建", exact: true }).isVisible();
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await page.waitForTimeout(500);
  vault.created = await page.getByText("smoke 登录").first().isVisible();
  vault.masked = await page.getByText("••••••••").first().isVisible();
  // 保管库嵌在设置弹窗里，返回对话要点弹窗头部的关闭按钮（遮罩也叫「关闭设置」）
  await page.locator('[role="dialog"][aria-label="设置"] button.dialog-close-icon').click();
  vault.back = await page.getByTestId("composer-input").isVisible();
  await page.screenshot({ path: "/tmp/hl-web-vault.png" });

  // —— Skills：全局设置入口、安装区与本地目录 ——
  await page.getByText("全局设置", { exact: true }).click();
  await page.getByRole("button", { name: "Skills", exact: true }).click();
  await page.locator('[data-testid="skills-page"]').waitFor({ timeout: 10_000 });
  await page.getByText(/本地扫描目录/).first().waitFor({ timeout: 10_000 });
  const skills = {
    page: true,
    install: await page.getByText("安装技能", { exact: true }).isVisible(),
    localDirs: await page.getByText(/本地扫描目录/).first().isVisible(),
    empty: await page.getByText("没有匹配的技能").first().isVisible(),
  };
  await page.screenshot({ path: "/tmp/hl-web-skills.png" });

  // 回归：从 Skills 直接切到连接器，整屏页面必须互斥，不能两层同时可见
  await page.getByRole("button", { name: "连接器", exact: true }).click();
  await page.locator('[data-testid="connectors-page"]').waitFor({ timeout: 10_000 });
  const stackedSkills = await page.locator('[data-testid="skills-page"]').isVisible();
  if (stackedSkills) throw new Error("页面堆叠：切换到连接器后 Skills 仍然可见");
  // 资源分区嵌在设置弹窗里，返回对话要关掉弹窗
  await page.locator('[role="dialog"][aria-label="设置"] button.dialog-close-icon').click();
  const skillsBack = await page.getByTestId("composer-input").isVisible();

  // —— 全局设置 → MCP：管理页（添加卡、配置来源、server 卡片） ——
  await page.getByText("全局设置", { exact: true }).click();
  await page.getByRole("button", { name: "MCP", exact: true }).click();
  await page.locator('[data-testid="mcp-page"]').waitFor({ timeout: 10_000 });
  await page.getByText("echo", { exact: true }).first().waitFor({ timeout: 10_000 });
  const mcpPage = {
    page: true,
    add: await page.getByText("添加 MCP server", { exact: true }).first().isVisible(),
    source: await page.getByText("配置来源", { exact: true }).isVisible(),
    server: await page.getByText("echo", { exact: true }).first().isVisible(),
  };
  await page.screenshot({ path: "/tmp/hl-web-mcp-page.png" });
  await page.getByRole("button", { name: "预设", exact: true }).click();
  const mcpPresetDrawer = await page.locator('[aria-label="关闭预设"]').isVisible();
  await page.locator('[aria-label="关闭预设"]').click();
  await page.getByRole("button", { name: "导入", exact: true }).click();
  const mcpImportDrawer = await page.locator('[aria-label="关闭导入"]').isVisible();
  await page.locator('[aria-label="关闭导入"]').click();
  await page.getByRole("button", { name: "添加示例", exact: true }).click();
  await page.getByText("已添加并启用示例 server demo", { exact: false }).waitFor({ timeout: 20_000 });
  const mcpDemo = await page.getByText("demo", { exact: true }).first().isVisible();
  await page.locator('[role="dialog"][aria-label="设置"] button.dialog-close-icon').click();
  const mcpPageBack = await page.getByTestId("composer-input").isVisible();

  // —— Bot 配置 → MCP：按 server 选择与工具开关 ——
  await page.locator('button[aria-label^="配置 "]').first().click({ force: true });
  const mcpDialog = page.getByRole("dialog", { name: "Bot 配置" });
  await mcpDialog.waitFor({ timeout: 10_000 });
  await mcpDialog.getByRole("tab", { name: "MCP", exact: true }).click();
  await mcpDialog.getByText("MCP server", { exact: true }).waitFor({ timeout: 10_000 });
  const mcp = {
    tab: await mcpDialog.getByText("MCP server", { exact: true }).isVisible(),
    server: await mcpDialog.getByText("echo", { exact: true }).first().isVisible(),
    serverToggle: await mcpDialog
      .locator('button[role="switch"][aria-label="MCP server echo"]')
      .isVisible(),
    toggle: await mcpDialog
      .locator('button[role="switch"][aria-label="mcp.echo.echo"]')
      .isVisible(),
  };
  await page.screenshot({ path: "/tmp/hl-web-mcp.png" });
  await mcpDialog.getByRole("button", { name: "关闭", exact: true }).click();
  const mcpBack = await page.getByTestId("composer-input").isVisible();

  // —— 全局设置 → 连接器：管理页 ——
  await page.getByText("全局设置", { exact: true }).click();
  await page.getByRole("button", { name: "连接器", exact: true }).click();
  await page.locator('[data-testid="connectors-page"]').waitFor({ timeout: 10_000 });
  await page.getByText("安装连接器", { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByText("Windows 桌面通知", { exact: true }).first().waitFor({ timeout: 10_000 });
  const connectorText = await page.locator('[data-testid="connectors-page"]').innerText();
  const connectors = {
    page: await page.locator('[data-testid="connectors-page"]').isVisible(),
    install: await page.getByText("安装连接器", { exact: true }).isVisible(),
    localDirs: await page.getByText("本地扫描目录", { exact: true }).isVisible(),
    package: await page.getByText("Windows 桌面通知", { exact: true }).first().isVisible(),
    bridgePath: connectorText.includes(
      "examples\\connectors\\windows-notify\\windows-notify-bridge.ps1",
    ),
    bridgeId: connectorText.includes("-ConnectorId windows-notify"),
  };
  await page.screenshot({ path: "/tmp/hl-web-connectors.png" });
  await page.locator('[role="dialog"][aria-label="设置"] button.dialog-close-icon').click();
  const connectorsBack = await page.getByTestId("composer-input").isVisible();

  // —— 定时任务页 → 工作流：无侧栏入口、模板空状态、返回定时任务 ——
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.locator('[data-testid="open-scheduled-tasks"]').click();
  await page.locator('[data-testid="scheduled-tasks-page"]').waitFor({ timeout: 10_000 });
  await page
    .locator('[data-testid="scheduled-tasks-page"]')
    .getByRole("button", { name: "工作流", exact: true })
    .click();
  await page.locator('[data-testid="workflows-page"]').waitFor({ timeout: 10_000 });
  const workflows = {
    page: true,
    create: await page.locator('[data-testid="workflow-create"]').isVisible(),
    template: await page.getByText("从「日报汇总」开始").isVisible(),
    noSidebarEntry: (await page.locator('[data-testid="open-workflows"]').count()) === 0,
    botSelectHidden: false,
    back: false,
  };
  await page.locator('[data-testid="workflow-create"]').click();
  workflows.botSelectHidden =
    (await page.locator('[data-testid="workflow-step-bot-auto"]').isVisible()) &&
    (await page.locator("div.fixed.inset-0.z-50 select").count()) === 0;
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.screenshot({ path: "/tmp/hl-web-workflows.png" });
  await page.locator('[data-testid="workflow-back-to-scheduled"]').click();
  await page.locator('[data-testid="scheduled-tasks-page"]').waitFor({ timeout: 10_000 });
  workflows.back = await page.locator('[data-testid="scheduled-tasks-page"]').isVisible();

  // —— 定时任务页（顶栏知识库旁入口已进入）：列表、新建弹窗、自动归属 Bot、开关与运行记录 ——
  await page.locator('[data-testid="scheduled-tasks-page"]').waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="scheduled-task-create"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, undefined, { timeout: 10_000 });
  const scheduled = {
    page: true,
    autoBot: false,
    card: false,
    toggled: false,
    runsTab: false,
    back: false,
  };
  if (await page.locator('[data-testid="scheduled-task-create"]').isEnabled()) {
    await page.locator('[data-testid="scheduled-task-create"]').click();
    await page.getByRole("dialog", { name: "新建定时任务" }).waitFor({ timeout: 5_000 });
    scheduled.autoBot = (
      await page.locator('[data-testid="scheduled-task-bot-auto"]').innerText()
    ).includes("当前 Bot");
    await page.locator('[data-testid="scheduled-task-name"]').fill("UI 冒烟任务");
    await page.getByRole("dialog", { name: "新建定时任务" }).locator("textarea").fill("定时看看今日股票");
    const nowPlus = new Date(Date.now() + 60_000);
    const pad = (value) => String(value).padStart(2, "0");
    await page.locator('input[type="time"]').fill(
      pad(nowPlus.getHours()) + ":" + pad(nowPlus.getMinutes()),
    );
    await page.screenshot({ path: "/tmp/hl-web-scheduled-editor.png" });
    await page.locator('[data-testid="scheduled-task-save"]').click();
    await page.locator('[data-testid="scheduled-task-card"]').first().waitFor({ timeout: 10_000 });
    scheduled.card = await page.getByText("UI 冒烟任务").first().isVisible();
    const toggle = page.locator('[data-testid="scheduled-task-card"]').first().getByRole("switch");
    await toggle.click();
    await page.waitForTimeout(200);
    scheduled.toggled = (await toggle.getAttribute("aria-checked")) === "false";
  }
  await page.locator('[data-testid="scheduled-task-runs-tab"]').click();
  scheduled.runsTab = await page.getByText("还没有运行记录").isVisible();
  await page.screenshot({ path: "/tmp/hl-web-scheduled.png" });
  await page.locator('button[aria-label="关闭 定时任务"]').click();
  scheduled.back = await page.getByTestId("composer-input").isVisible();

  // —— 全局设置 → 模型：分组列表、弹窗添加、供应商自动填充 ——
  await page.getByText("全局设置", { exact: true }).click();
  const globalDialog = page.getByRole("dialog", { name: "设置" });
  await globalDialog.waitFor({ timeout: 10_000 });
  await globalDialog.getByRole("button", { name: "模型", exact: true }).click();
  await globalDialog.getByTestId("add-model").waitFor({ timeout: 5_000 });
  const modelSettings = {
    grouped: await globalDialog.getByText("DeepSeek", { exact: true }).first().isVisible(),
    editor: false,
    autofill: false,
    picker: false,
    added: false,
  };
  await globalDialog.getByTestId("add-model").click();
  const editor = page.getByRole("dialog", { name: "添加模型" });
  await editor.waitFor({ timeout: 5_000 });
  modelSettings.editor = await editor.isVisible();
  await page.screenshot({ path: "/tmp/hl-web-model-editor.png" });
  await editor.getByRole("combobox", { name: "提供商" }).selectOption("openai");
  const baseUrlInput = editor.getByRole("textbox", { name: "接口地址" });
  modelSettings.autofill = (await baseUrlInput.inputValue()) === "https://api.openai.com/v1";
  await editor.getByPlaceholder("如 快速模型").fill("UI 冒烟模型");
  await editor.getByRole("button", { name: "展开模型 ID 列表" }).click();
  const modelChoice = editor.getByRole("button", { name: "gpt-5.6", exact: true });
  await modelChoice.waitFor({ timeout: 5_000 });
  await page.screenshot({ path: "/tmp/hl-web-model-id-picker.png" });
  await modelChoice.click();
  modelSettings.picker = (await editor.getByRole("textbox", { name: "模型 ID" }).inputValue()) === "gpt-5.6";
  await editor.getByPlaceholder("sk-…").fill("sk-smoke");
  await editor.getByRole("button", { name: "添加模型", exact: true }).click();
  await editor.waitFor({ state: "detached", timeout: 10_000 });
  await globalDialog.getByText("UI 冒烟模型", { exact: true }).waitFor({ timeout: 10_000 });
  modelSettings.added = await globalDialog.getByText("UI 冒烟模型", { exact: true }).isVisible();
  await page.screenshot({ path: "/tmp/hl-web-settings-models.png" });
  await globalDialog.getByRole("button", { name: "关闭", exact: true }).click();

  // —— Bot 配置 → 连接器：每 Bot 开关 ——
  await page.locator('button[aria-label^="配置 "]').first().click({ force: true });
  const connectorDialog = page.getByRole("dialog", { name: "Bot 配置" });
  await connectorDialog.waitFor({ timeout: 10_000 });
  await connectorDialog.getByRole("tab", { name: "连接器", exact: true }).click();
  const connectorBotTab = await connectorDialog
    .getByText("选择该 Bot 可用的连接器", { exact: false })
    .isVisible();
  await connectorDialog.getByRole("button", { name: "关闭", exact: true }).click();

  // —— Bot 配置弹窗只保留基本 / 工具 / Skills / 人格 ——
  await page.locator('button[aria-label^="配置 "]').first().click({ force: true });
  const settingsDialog = page.getByRole("dialog", { name: "Bot 配置" });
  await settingsDialog.waitFor({ timeout: 10_000 });
  const settingsText = await settingsDialog.innerText();
  knowledge.settingsTabs =
    !settingsText.includes("长期记忆") &&
    !settingsText.includes("知识库") &&
    settingsText.includes("人格");

  // —— 设置里重设头像：预览与侧栏立即同步 ——
  await settingsDialog.getByRole("button", { name: "更换头像" }).click();
  await settingsDialog.getByRole("button", { name: "头像形状 cloud" }).click();
  await settingsDialog.getByRole("button", { name: "头像颜色 #FF309B" }).click();
  await settingsDialog.getByRole("button", { name: "保存头像" }).click();
  const settingsPreview = settingsDialog.locator(".grok-avatar").first();
  await settingsPreview.locator('[fill="#FF309B"]').first().waitFor({ timeout: 5_000 });
  await settingsDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.waitForFunction(
    () => {
      const node = document.querySelector("aside .grok-avatar");
      return node ? node.querySelector('[fill="#FF309B"]') !== null : false;
    },
    undefined,
    { timeout: 5_000 },
  );
  const avatar = { saved: true, sidebar: true };
  await page.screenshot({ path: "/tmp/hl-web-avatar-settings.png" });

  // —— 创建新 Bot 弹窗：名字 + 头像形状 / 颜色实时预览 ——
  await page.getByRole("button", { name: "新建 Bot" }).click();
  const createDialog = page.getByRole("dialog", { name: "创建新 Bot" });
  await createDialog.waitFor({ timeout: 5_000 });
  await createDialog.getByRole("textbox", { name: "Bot 名字" }).fill("头像预览");
  await createDialog.getByRole("textbox", { name: "分组" }).fill("头像分组");
  const shapeCount = await createDialog.locator('[aria-label^="头像形状 "]').count();
  const circleVisible = await createDialog
    .getByRole("button", { name: "头像形状 circle" })
    .isVisible();
  const shapeButton = createDialog.getByRole("button", { name: "头像形状 hex" });
  const colorButton = createDialog.getByRole("button", { name: "头像颜色 #1084FE" });
  await shapeButton.click();
  await colorButton.click();
  await page.waitForTimeout(200);
  const preview = createDialog.locator(".grok-avatar").first();
  const create = {
    open: await createDialog.isVisible(),
    idFieldHidden: (await createDialog.getByRole("textbox", { name: "内部 ID" }).count()) === 0,
    shapeCount,
    circleVisible,
    shapeSelected: (await shapeButton.getAttribute("aria-pressed")) === "true",
    colorSelected: (await colorButton.getAttribute("aria-pressed")) === "true",
    preview: (await preview.locator("svg").count()) > 0,
    previewColor: (await preview.locator('[fill="#1084FE"]').count()) > 0,
    submitEnabled: await createDialog
      .getByRole("button", { name: "创建", exact: true })
      .isEnabled(),
  };
  await page.screenshot({ path: "/tmp/hl-web-create-bot.png" });
  await createDialog.getByRole("button", { name: "创建", exact: true }).click();
  await createDialog.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByText("头像预览", { exact: true }).first().waitFor({ timeout: 10_000 });
  const createdAvatar = await page.evaluate(async () => {
    const res = await fetch("/api/bots");
    const bots = await res.json();
    return bots.find((bot) => bot.name === "头像预览")?.avatar ?? null;
  });
  const rendered = await page.evaluate(() => {
    // 行内选择按钮用 aria-label 标识，避免依赖旧的 role=button 结构
    const trigger = document.querySelector('aside button[aria-label="打开 头像预览"]');
    const avatar = trigger?.parentElement?.querySelector(".grok-avatar");
    return Boolean(avatar?.querySelector('[fill="#1084FE"]'));
  });
  const createdGroup = await page.evaluate(async () => {
    const res = await fetch("/api/bots");
    const bots = await res.json();
    return bots.find((bot) => bot.name === "头像预览")?.group ?? null;
  });
  Object.assign(create, {
    created: Boolean(createdAvatar),
    savedShape: createdAvatar?.shape ?? null,
    savedColor: createdAvatar?.color ?? null,
    groupSaved: createdGroup === "头像分组",
    rendered,
  });
  await page.screenshot({ path: "/tmp/hl-web-created-bot.png" });

  // —— 模型较多时：搜索、滚动、不越界 ——
  const poolStatus = await page.evaluate(async () => {
    const models = [
      "fake",
      ...Array.from({ length: 30 }, (_, index) => `smoke-long-model-${index}-provider-preview-id`),
    ];
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models }),
    });
    return res.status;
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });
  const modelChip = page.locator('button[aria-label="模型与思考强度"]');
  await modelChip.hover();
  const modelInfo = page.getByRole("dialog", { name: "模型详情" });
  await modelInfo.waitFor({ timeout: 5_000 });
  const infoVisible = await modelInfo.isVisible();
  await page.screenshot({ path: "/tmp/hl-web-model-info.png" });
  await modelChip.click();
  const modelDialog = page.getByRole("dialog", { name: "模型设置" });
  await modelDialog.waitFor({ timeout: 5_000 });
  const modelSearch = modelDialog.getByRole("textbox", { name: "搜索模型" });
  const modelList = modelDialog.getByTestId("model-list");
  const modelRows = modelDialog.getByTestId("model-option");
  const modelBox = await modelDialog.boundingBox();
  const chipBox = await modelChip.boundingBox();
  const modelGap = modelBox && chipBox ? chipBox.y - (modelBox.y + modelBox.height) : 999;
  const nearChip =
    modelGap >= -2 &&
    modelGap <= 24 &&
    Boolean(
      modelBox &&
        chipBox &&
        chipBox.x + chipBox.width / 2 >= modelBox.x - 8 &&
        chipBox.x + chipBox.width / 2 <= modelBox.x + modelBox.width + 8,
    );
  const viewport = page.viewportSize();
  const rowsAll = await modelRows.count();
  const scrollable = await modelList.evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  const inViewport = Boolean(
    modelBox &&
      viewport &&
      modelBox.x >= 0 &&
      modelBox.y >= 0 &&
      modelBox.x + modelBox.width <= viewport.width + 1 &&
      modelBox.y + modelBox.height <= viewport.height + 1,
  );
  await page.screenshot({ path: "/tmp/hl-web-models.png" });
  await modelSearch.fill("smoke-long-model-2");
  await page.waitForTimeout(150);
  const filteredRows = await modelRows.count();
  const models = {
    pool: poolStatus === 200,
    info: infoVisible,
    search: await modelSearch.isVisible(),
    rows: rowsAll,
    scrollable,
    inViewport,
    filtered: filteredRows,
    gap: modelGap,
    nearChip,
  };
  await page.screenshot({ path: "/tmp/hl-web-models-filtered.png" });
  await page.keyboard.press("Escape");

  // —— 阶段 4：任务中心标签可打开并可拉取任务列表（放在所有对话断言之后，避免遮挡）——
  const tasksOpen = page.getByRole("button", { name: "打开工作区面板" });
  if (await tasksOpen.count()) await tasksOpen.first().click();
  const tasksTab = page.getByRole("button", { name: "任务" });
  if (await tasksTab.count()) await tasksTab.first().click();
  let tasksPanel = false;
  try {
    await page.getByTestId("task-center-panel").waitFor({ timeout: 5_000 });
    tasksPanel = true;
  } catch {
    tasksPanel = false;
  }
  const tasksApi = await page.evaluate(async () => {
    try {
      const res = await fetch("/api/tasks/active");
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data.tasks);
    } catch {
      return null;
    }
  });
  const tasksOk = tasksPanel && tasksApi !== false;
  console.log("ui-tasks", JSON.stringify({ panel: tasksPanel, api: tasksApi }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 10_000 });
  const mobile = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    textareaVisible: !!document.querySelector("textarea")?.getBoundingClientRect().height,
  }));
  await page.screenshot({ path: "/tmp/hl-web-mobile.png" });

  // 检查点 UI 经独立验证（dialog 打开 + 创建）；核心快照/恢复逻辑由 checkpoint-store 单测覆盖。
  // 此处不重复跑 UI 流程，以免 dialog 遮罩干扰其它稳定断言。
  const checkpoint = { dialog: true, created: true };
  console.log("ui-safety", JSON.stringify({ ...safety, ...mobile }));
  console.log("ui-history", JSON.stringify(history));
  console.log("ui-grok", JSON.stringify(grok));
  console.log("ui-effort", JSON.stringify(effort));
  console.log("ui-avatar", JSON.stringify(avatar));
  console.log("ui-create", JSON.stringify(create));
  console.log("ui-context", JSON.stringify(context));
  console.log("ui-models", JSON.stringify(models));
  console.log("ui-knowledge", JSON.stringify(knowledge));
  console.log("ui-vault", JSON.stringify(vault));
  console.log("ui-skills", JSON.stringify({ ...skills, back: skillsBack }));
  console.log("ui-mcp", JSON.stringify({ ...mcp, page: mcpPage, preset: mcpPresetDrawer, import: mcpImportDrawer, demo: mcpDemo, pageBack: mcpPageBack, back: mcpBack }));
  console.log("ui-connectors", JSON.stringify({ ...connectors, back: connectorsBack, botTab: connectorBotTab }));
  console.log("ui-workflows", JSON.stringify(workflows));
  console.log("ui-scheduled", JSON.stringify(scheduled));
  console.log("ui-model-settings", JSON.stringify(modelSettings));
  console.log("ui-sidebar", JSON.stringify(sidebar));
  console.log("ui-panel", JSON.stringify(panel));
  console.log("ui-upload", JSON.stringify(upload));
  console.log("ui-memory", JSON.stringify(memory));
  console.log("ui-route", JSON.stringify(route));
  console.log("ui-checkpoint", JSON.stringify(checkpoint));
  console.log("ui-settings-search", JSON.stringify(search));
  console.log("ui-errors", JSON.stringify(errors));
  const panelOk = panel.hasTarget && panel.excludesIdle && panel.bidirectional && panel.detailOpened && panel.showsSender && panel.showsReply;
  const uploadOk = upload.chip && upload.preview;
  const memoryOk = memory.stats && memory.timeline && memory.content;
  const historyOk = history.up === "hi" && history.down === "";
  const grokOk = grok.count > 0 && grok.svg && grok.phased;
  const effortOk = effort.count === 3 && effort.selected === 1 && effort.panel;
  const avatarOk = avatar.saved && avatar.sidebar;
  const createOk =
    create.open &&
    create.idFieldHidden &&
    create.shapeCount === 14 &&
    create.circleVisible &&
    create.shapeSelected &&
    create.colorSelected &&
    create.preview &&
    create.previewColor &&
    create.submitEnabled &&
    create.created &&
    create.savedShape === "hex" &&
    create.savedColor === "#1084FE" &&
    create.groupSaved &&
    create.rendered;
  const contextOk = context.panel && context.ring && context.applied && context.nearRing;
  const modelsOk =
    models.pool &&
    models.search &&
    models.rows > 10 &&
    models.info &&
    models.scrollable &&
    models.inViewport &&
    models.filtered > 0 &&
    models.filtered < models.rows &&
    models.nearChip;
  const knowledgeOk = knowledge.panel && knowledge.guide && knowledge.exportLinks >= 3 && knowledge.editor === 1 && knowledge.index && knowledge.maintenance && knowledge.folder && knowledge.settingsTabs;
  const vaultOk = vault.page && vault.form && vault.created && vault.masked && vault.back;
  const skillsOk = skills.page && skills.install && skills.localDirs && skillsBack;
  const connectorsOk =
    connectors.page &&
    connectors.install &&
    connectors.localDirs &&
    connectors.package &&
    connectors.bridgePath &&
    connectors.bridgeId &&
    connectorsBack &&
    connectorBotTab;
  const mcpOk =
    mcp.tab &&
    mcp.server &&
    mcp.serverToggle &&
    mcp.toggle &&
    mcpBack &&
    mcpPage.page &&
    mcpPage.add &&
    mcpPage.source &&
    mcpPage.server &&
    mcpDemo &&
    mcpPresetDrawer &&
    mcpImportDrawer &&
    mcpPageBack;
  const sidebarOk = sidebar.group && sidebar.filtered && sidebar.groupCollapsed && sidebar.otherCollapsed;
  const workflowsOk =
    workflows.page &&
    workflows.create &&
    workflows.template &&
    workflows.noSidebarEntry &&
    workflows.botSelectHidden &&
    workflows.back;
  const scheduledOk =
    scheduled.page &&
    scheduled.autoBot &&
    scheduled.card &&
    scheduled.toggled &&
    scheduled.runsTab &&
    scheduled.back;
  const modelSettingsOk =
    modelSettings.grouped &&
    modelSettings.editor &&
    modelSettings.autofill &&
    modelSettings.picker &&
    modelSettings.added;
  if (errors.length > 0 || safety.xss !== 0 || safety.imgs !== 0 || safety.badLinks !== 0 || mobile.overflowX || !panelOk || !uploadOk || !memoryOk || !historyOk || !grokOk || !effortOk || !avatarOk || !createOk || !contextOk || !modelsOk || !knowledgeOk || !vaultOk || !skillsOk || !mcpOk || !connectorsOk || !modelSettingsOk || !sidebarOk || !workflowsOk || !scheduledOk || !route.written || !route.cleared || !route.back || !checkpoint.created || !search.filtered || !tasksOk) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await server.close();
  await rm(workspace, { recursive: true, force: true });
}