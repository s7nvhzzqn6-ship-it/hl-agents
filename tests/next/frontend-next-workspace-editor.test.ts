import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { chromium, type BrowserContext, type Page } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await exec("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd });
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as {
      document: { documentElement: { scrollWidth: number; clientWidth: number } };
    }).document;
    return doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
  });
}

test("新前端工作区编辑器：直接编辑、补全、Ctrl+S 保存、未保存保护、大文件只读与 Git diff MergeView", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-next-workspace-editor-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(
    path.join(workspace, "hello.ts"),
    'const message = "hello";\nconsole.log(message);\n',
    "utf8",
  );
  await writeFile(path.join(workspace, "notes.md"), "# Notes\n\nHello **world**\n", "utf8");
  await writeFile(path.join(workspace, "large.txt"), "x".repeat(1024 * 1024 + 128), "utf8");
  await git(workspace, ["init", "-q"]);
  await git(workspace, ["add", "-A"]);
  await git(workspace, ["commit", "-qm", "initial"]);
  // Leave a tracked change so the Git changes panel has a real diff to render.
  await writeFile(
    path.join(workspace, "hello.ts"),
    'const message = "hello";\nconst changed = true;\nconsole.log(message);\n',
    "utf8",
  );

  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let context: BrowserContext | undefined;
  try {
    server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 3,
        maxToolCalls: 3,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots-registry"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      staticDir: path.resolve("apps/web/dist"),
    });

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }

    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.routeWebSocket("**/api/shell/ws*", (ws) => ws.close());
    await page.routeWebSocket("**/api/computer/live/ws*", (ws) => ws.close());
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
    await page.getByLabel("输入消息").waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "侧边面板" }).click();
    await page.getByTestId("side-panel-workspace").waitFor({ state: "visible", timeout: 10_000 });

    // Open a text file: it must be directly editable with CodeMirror (no Edit button needed).
    await page.getByTitle("hello.ts").click();
    const editor = page.getByLabel("编辑 hello.ts");
    await editor.waitFor({ state: "visible", timeout: 15_000 });
    await editor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\nconst answer = 42;");
    await page.getByText("● 未保存").waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Control+s");
    await page.getByText("已保存", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await readFile(path.join(workspace, "hello.ts"), "utf8"), /const answer = 42;/);

    // Code completion: typing a prefix and pressing Ctrl+Space opens CodeMirror suggestions.
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\ncon");
    await page.keyboard.press("Control+Space");
    const completion = page.locator(".cm-tooltip-autocomplete");
    await completion.waitFor({ state: "visible", timeout: 5_000 });
    assert.match(await completion.innerText(), /console|const/);
    await page.keyboard.press("Escape");

    // Unsaved guard on file switch: stay on hello.ts after cancel, switch after discard.
    await page.getByTitle("notes.md").click();
    const confirm = page.getByRole("alertdialog");
    await confirm.waitFor({ state: "visible", timeout: 5_000 });
    assert.match(await confirm.innerText(), /放弃未保存的修改/);
    await confirm.getByRole("button", { name: "取消" }).click();
    await confirm.waitFor({ state: "hidden" });
    assert.equal(await page.getByLabel("编辑 hello.ts").isVisible(), true);
    await page.getByTitle("notes.md").click();
    await confirm.waitFor({ state: "visible", timeout: 5_000 });
    await confirm.getByRole("button", { name: "放弃修改" }).click();
    const markdownEditor = page.getByLabel("编辑 notes.md");
    await markdownEditor.waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await markdownEditor.innerText(), /# Notes/);

    // Markdown source/preview toggle keeps content.
    await page.getByRole("button", { name: "预览", exact: true }).click();
    await page.getByRole("heading", { name: "Notes" }).waitFor({ state: "visible", timeout: 5_000 });
    await page.getByRole("button", { name: "源码", exact: true }).click();
    await markdownEditor.waitFor({ state: "visible", timeout: 5_000 });

    // > 1 MB text files remain read-only with a clear notice.
    await page.getByTitle("large.txt").click();
    await page.getByText("文件超过 1 MB，仅支持预览和下载").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.locator(".hl-code-editor").count(), 0);

    // Git changes: real MergeView side-by-side / unified modes.
    await page.getByRole("button", { name: /Git 改动/ }).click();
    await page.getByTitle("hello.ts").click();
    const diffViewer = page.locator(".hl-diff-viewer");
    await diffViewer.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await diffViewer.getAttribute("data-diff-mode"), "split");
    assert.match(await diffViewer.innerText(), /answer|changed/);
    await page.getByRole("button", { name: "统一", exact: true }).click();
    await page.waitForFunction(
      () =>
        (globalThis as unknown as {
          document: {
            querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null;
          };
        }).document
          .querySelector(".hl-diff-viewer")
          ?.getAttribute("data-diff-mode") === "unified",
      undefined,
      { timeout: 5_000 },
    );
    assert.ok((await horizontalOverflow(page)) <= 1, "工作区编辑与 diff 视图不应导致页面横向溢出");
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
  } finally {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
