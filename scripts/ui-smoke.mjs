import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer, TaskStore } from "@hl/host";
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
  },
  provider,
  allowBash: false,
  dataDir: path.join(workspace, "web"),
  botsDir: path.join(workspace, "bots-registry"),
  port: 0,
  // 冒烟覆盖旧的 @ 提及 / 多 main 面板；Phase 5 默认关闭
  compat: { mentions: true, multiMain: true },
});
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.HL_CHROME_PATH ?? undefined,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});
try {
  await page.goto(server.bootstrapUrl, { waitUntil: "domcontentloaded" });
  await page.locator("textarea").waitFor({ timeout: 10_000 });
  await page.locator("textarea").fill("hi");
  await page.locator("textarea").press("Enter");
  await page.waitForFunction(
    () => document.body.innerText.includes("hello from fake UI"),
    undefined,
    { timeout: 10_000 },
  );
  await page.screenshot({ path: "/tmp/hl-web-desktop.png" });

  // —— 长期记忆：从主界面入口打开，确认事实与时间线面板可用 ——
  await page.locator('button[title="长期记忆"]').click();
  await page.getByText("生效事实").first().waitFor({ timeout: 10_000 });
  const memory = {
    stats: await page.getByText("待整合").first().isVisible(),
    timeline: await page.getByText("情景时间线").first().isVisible(),
    hint: await page.getByText("还没有长期事实").first().isVisible().catch(() => false),
  };
  await page.screenshot({ path: "/tmp/hl-web-memory.png" });
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.locator("textarea").waitFor({ timeout: 10_000 });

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

  await page.locator("textarea").fill("xss");
  await page.locator("textarea").press("Enter");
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
  // 等正向委托完成（主 Bot 生成结论）后再发反向，避免 TURN_BUSY
  await page.waitForFunction(() => document.body.innerText.includes("委托结论：已完成"), undefined, {
    timeout: 15_000,
  });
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
  await page.waitForTimeout(400);
  const panelList = await page.locator('div[class*="top-[68px]"] button').allInnerTexts();
  const listJoined = panelList.join(" | ");
  await page.locator('div[class*="top-[68px]"] button').filter({ hasText: "研究助手" }).first().click();
  await page.waitForTimeout(600);
  const detailText = await page.locator("div[class*='md:right-[344px]']").innerText().catch(() => "");
  await page.screenshot({ path: "/tmp/hl-web-panel.png" });
  const panel = {
    hasTarget: listJoined.includes("研究助手"),
    excludesIdle: !listJoined.includes("闲置助手"),
    bidirectional: listJoined.includes("2 次往来"),
    detailOpened: detailText.includes("与当前 Bot 的往来记录"),
    showsSender: detailText.includes("委托给我"),
    showsReply: detailText.includes("研究结论：竞品 A 领先"),
  };

  // —— 子 Bot 团队：只读列表 + 任务详情，没有发消息入口 ——
  await page.evaluate(() => {
    document.querySelector('button[aria-label="收起 Bot 面板"]')?.click();
  });
  await page.getByRole("button", { name: /子 Bot 团队/ }).waitFor({ timeout: 5_000 });
  const teamCreated = await page.evaluate(async () => {
    const headers = { "content-type": "application/json" };
    const previewRes = await fetch("/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "法务助手",
        domain: "legal",
        purpose: "合同与合规问题",
        capabilities: ["合同审查"],
        memoryScope: { readKeys: ["user.legal"], writeKeys: ["user.legal"] },
      }),
    });
    const preview = await previewRes.json();
    const createdRes = await fetch("/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token, confirmed: true }),
    });
    const created = await createdRes.json();
    return { previewStatus: previewRes.status, createdStatus: createdRes.status, id: created.id };
  });
  const taskStore = new TaskStore(path.join(workspace, "web"));
  const task = await taskStore.create({
    assigneeId: "legal",
    domain: "legal",
    goal: "审阅劳动合同",
    acceptance: ["指出风险条款"],
    materials: [{ kind: "text", label: "合同", content: "试用期 6 个月" }],
    memoryScope: { readKeys: ["user.legal"], writeKeys: [] },
  });
  await taskStore.startAttempt(task.brief.taskId, "turn-smoke-team");
  await taskStore.finish(task.brief.taskId, {
    taskId: task.brief.taskId,
    status: "succeeded",
    summary: "发现 2 条风险条款",
    deliverables: [{ kind: "text", label: "审查意见", content: "试用期条款需修改" }],
    caveats: ["违约金比例偏高需确认"],
  });

  await page.getByRole("button", { name: /子 Bot 团队/ }).click();
  const teamView = page.getByTestId("team-view");
  await teamView.getByText("子 Bot 团队").first().waitFor({ timeout: 10_000 });
  await teamView.getByText("法务助手").first().waitFor({ timeout: 10_000 });
  const team = {
    readOnly: await teamView.getByText("只读", { exact: true }).isVisible(),
    noComposer: (await teamView.locator("textarea").count()) === 0,
    noSendButton: (await teamView.getByRole("button", { name: "发送", exact: true }).count()) === 0,
    created: teamCreated.createdStatus === 201 && teamCreated.id === "legal",
  };
  await teamView.getByText("审阅劳动合同").first().click();
  await teamView.getByText("保留意见").waitFor({ timeout: 10_000 });
  team.taskBrief = await teamView.getByText("任务简报").isVisible();
  team.caveat = await teamView.getByText("违约金比例偏高需确认").isVisible();
  team.attempt = await teamView.getByText("尝试 · 1").isVisible();
  await page.screenshot({ path: "/tmp/hl-web-team.png" });
  await teamView.getByRole("button", { name: "关闭团队" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").waitFor({ timeout: 10_000 });
  const mobile = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    textareaVisible: !!document.querySelector("textarea")?.getBoundingClientRect().height,
  }));
  await page.screenshot({ path: "/tmp/hl-web-mobile.png" });

  console.log("ui-safety", JSON.stringify({ ...safety, ...mobile }));
  console.log("ui-panel", JSON.stringify(panel));
  console.log("ui-team", JSON.stringify(team));
  console.log("ui-upload", JSON.stringify(upload));
  console.log("ui-memory", JSON.stringify(memory));
  console.log("ui-errors", JSON.stringify(errors));
  const panelOk = panel.hasTarget && panel.excludesIdle && panel.bidirectional && panel.detailOpened && panel.showsSender && panel.showsReply;
  const teamOk = team.created && team.readOnly && team.noComposer && team.noSendButton && team.taskBrief && team.caveat && team.attempt;
  const uploadOk = upload.chip && upload.preview;
  const memoryOk = memory.stats && memory.timeline;
  if (errors.length > 0 || safety.xss !== 0 || safety.imgs !== 0 || safety.badLinks !== 0 || mobile.overflowX || !panelOk || !teamOk || !uploadOk || !memoryOk) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await server.close();
  await rm(workspace, { recursive: true, force: true });
}
