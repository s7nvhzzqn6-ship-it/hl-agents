/** 新前端 UI 冒烟：验证统一壳层、对话回复、关键页面与移动端侧栏。 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-ui-next-"));
const server = await startWebServer({
  config: {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 3,
    maxToolCalls: 3,
    configPath: null,
  },
  provider: new FakeProvider([
    [{ type: "text", delta: "hello from new UI smoke" }, { type: "done", stopReason: "end" }],
  ]),
  allowBash: false,
  dataDir: path.join(workspace, "web"),
  botsDir: path.join(workspace, "bots-registry"),
  skillsDir: path.join(workspace, "skills"),
  port: 0,
  staticDir: path.resolve("apps/web/dist"),
});
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.HL_CHROME_PATH ?? undefined,
});
const errors = [];
try {
  const headers = { "Content-Type": "application/json" };
  const created = await fetch(server.url + "/api/bots", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "冒烟助手", purpose: "UI smoke" }),
  }).then((response) => response.json());
  const botId = created.id;

  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("favicon")) errors.push("console: " + message.text());
  });

  await page.goto(`${server.url}/chats?bot=${encodeURIComponent(botId)}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^(关闭页面|关闭窗口)$/ }).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: /侧栏/ }).waitFor();
  const input = page.getByLabel("输入消息");
  await input.waitFor({ timeout: 15_000 });
  await input.fill("hi");
  await input.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("hello from new UI smoke"), undefined, { timeout: 15_000 });

  await page.goto(`${server.url}/ui-kit`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "UI Kit" }).waitFor({ timeout: 15_000 });
  await page.goto(`${server.url}/settings`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "设置" }).waitFor({ timeout: 15_000 });
  await page.goto(`${server.url}/#?p=knowledge`, { waitUntil: "domcontentloaded" });
  await page.waitForURL(/\/knowledge/, { timeout: 10_000 });
  await page.getByRole("button", { name: /^(关闭页面|关闭窗口)$/ }).waitFor({ timeout: 15_000 });
  await context.close();

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mobilePage = await mobile.newPage();
  await mobilePage.goto(`${server.url}/chats?bot=${encodeURIComponent(botId)}`, { waitUntil: "domcontentloaded" });
  await mobilePage.getByRole("button", { name: /^(关闭页面|关闭窗口)$/ }).waitFor({ timeout: 15_000 });
  await mobilePage.getByRole("button", { name: /侧栏/ }).click();
  await mobilePage.locator("aside").nth(1).waitFor({ timeout: 10_000 });
  await mobile.close();

  if (errors.length > 0) {
    console.error("UI smoke failed:\n" + errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("new frontend UI smoke passed");
  }
} finally {
  await browser.close().catch(() => undefined);
  await server.close().catch(() => undefined);
  await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

