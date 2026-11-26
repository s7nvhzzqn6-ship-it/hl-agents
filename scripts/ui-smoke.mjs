import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer } from "@hl/web";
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
  await anon.getByText("需要先打开 bootstrap URL").waitFor({ timeout: 10_000 });
  await anon.close();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("textarea").waitFor({ timeout: 10_000 });
  const mobile = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    textareaVisible: !!document.querySelector("textarea")?.getBoundingClientRect().height,
  }));
  await page.screenshot({ path: "/tmp/hl-web-mobile.png" });

  console.log("ui-safety", JSON.stringify({ ...safety, ...mobile }));
  console.log("ui-errors", JSON.stringify(errors));
  if (errors.length > 0 || safety.xss !== 0 || safety.imgs !== 0 || safety.badLinks !== 0 || mobile.overflowX) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await server.close();
  await rm(workspace, { recursive: true, force: true });
}
