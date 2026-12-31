import assert from "node:assert/strict";
import { cp, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

async function json<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.ok(response.ok, "unexpected status " + response.status + ": " + text);
  return JSON.parse(text) as T;
}

test("插件应用中心与智能家居 3D 主界面：打开、设备列表、RPC 状态实时联动、返回", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "插件测试" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const headers = { "Content-Type": "application/json" };
    const list = await json<{
      plugins: Array<{
        id: string;
        kind: string;
        trusted: boolean;
        hasUi: boolean;
        status: string;
        tools: string[];
        ui?: { mode: string };
        error?: string;
      }>;
    }>(await fetch(host.baseUrl + "/api/plugins"));
    const smartHome = list.plugins.find((plugin) => plugin.id === "smart-home");
    assert.ok(smartHome, "smart-home builtin plugin missing");
    assert.equal(smartHome.kind, "builtin");
    assert.equal(smartHome.trusted, true);
    assert.equal(smartHome.hasUi, true);
    assert.equal(smartHome.ui?.mode, "component");
    assert.deepEqual([...smartHome.tools].sort(), [
      "smart_home_control",
      "smart_home_get_state",
      "smart_home_list_devices",
    ]);

    // 首次打开 UI 前插件进程保持懒启动
    assert.equal(smartHome.status, "stopped");

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(host.baseUrl + "/plugins", { waitUntil: "domcontentloaded" });
    const card = page.locator('[data-testid="plugin-card-smart-home"]');
    await card.waitFor({ timeout: 15_000 });
    await card.getByText("内置").first().waitFor();
    await card.getByRole("button", { name: "打开" }).click();
    await page.waitForURL(/\/plugins\/smart-home$/, { timeout: 10_000 });
    await page.locator('[data-testid="plugin-host-page"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-testid="plugin-ui-component"]').waitFor({ timeout: 10_000 });

    const deviceRow = page.locator('[data-testid="smart-home-device-living.ceiling"]');
    await deviceRow.waitFor({ timeout: 15_000 });
    assert.match(await deviceRow.innerText(), /开 · 60%/);

    // 点击设备行打开控制面板
    await deviceRow.click();
    const panel = page.locator('[data-testid="smart-home-control-panel"]');
    await panel.waitFor({ timeout: 5_000 });
    assert.match(await panel.innerText(), /客厅主灯/);

    // 通过 uiApi 修改设备状态 → 插件进程发 device.changed → 宿主 SSE → 界面实时更新
    const rpc = await json<{ ok: boolean; result: { device: { brightness: number } } }>(
      await fetch(host.baseUrl + "/api/plugins/smart-home/rpc", {
        method: "POST",
        headers,
        body: JSON.stringify({
          method: "setDevice",
          params: { deviceId: "living.ceiling", patch: { brightness: 80 } },
        }),
      }),
    );
    assert.equal(rpc.ok, true);
    assert.equal(rpc.result.device.brightness, 80);
    await page.waitForFunction(
      () => {
        const doc = (
          globalThis as unknown as {
            document: {
              querySelector: (selector: string) => { textContent?: string | null } | null;
            };
          }
        ).document;
        return (
          doc
            .querySelector('[data-testid="smart-home-device-living.ceiling"]')
            ?.textContent?.includes("开 · 80%") ?? false
        );
      },
      undefined,
      { timeout: 10_000 },
    );

    // 白名单外的 uiApi 被拒绝
    const denied = await fetch(host.baseUrl + "/api/plugins/smart-home/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "notDeclared", params: {} }),
    });
    assert.equal(denied.status, 403);

    // 返回插件应用中心
    await page.getByRole("button", { name: "返回插件列表" }).click();
    await page.waitForURL(/\/plugins$/, { timeout: 10_000 });
    await card.waitFor({ timeout: 10_000 });

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});

test("外置目录插件：hello-iframe 扫描、信任、iframe Bridge 握手与 uiApi 调用", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "外置插件测试" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
    async prepareWorkspace(workspace) {
      const target = path.join(workspace, "plugins", "hello-iframe");
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.resolve("examples/plugins/hello-iframe"), target, { recursive: true });
    },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const headers = { "Content-Type": "application/json" };
    const list = await json<{
      plugins: Array<{ id: string; kind: string; trusted: boolean; hasUi: boolean; ui?: { mode: string }; error?: string }>;
    }>(await fetch(host.baseUrl + "/api/plugins"));
    const hello = list.plugins.find((plugin) => plugin.id === "hello-iframe");
    assert.ok(hello, "external hello-iframe plugin not scanned");
    assert.equal(hello.kind, "external");
    assert.equal(hello.trusted, false);
    assert.equal(hello.hasUi, true);
    assert.equal(hello.ui?.mode, "iframe");
    assert.match(hello.error ?? "", /not trusted/);

    // 未信任时 UI 静态资源不可访问
    const deniedUi = await fetch(host.baseUrl + "/api/plugins/hello-iframe/ui/");
    assert.ok(deniedUi.status === 403 || deniedUi.status === 404, "unexpected status " + deniedUi.status);

    await json(await fetch(host.baseUrl + "/api/plugins/hello-iframe/trust", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ trusted: true }),
    }));
    const trustedList = await json<{ plugins: Array<{ id: string; trusted: boolean; error?: string }> }>(
      await fetch(host.baseUrl + "/api/plugins"),
    );
    const trustedHello = trustedList.plugins.find((plugin) => plugin.id === "hello-iframe");
    assert.equal(trustedHello?.trusted, true);
    assert.equal(trustedHello?.error, undefined);

    const uiResponse = await fetch(host.baseUrl + "/api/plugins/hello-iframe/ui/");
    assert.equal(uiResponse.status, 200);
    assert.match(uiResponse.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await uiResponse.text(), /Hello 外置插件/);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(host.baseUrl + "/plugins/hello-iframe", { waitUntil: "domcontentloaded" });
    const iframe = page.locator("iframe");
    await iframe.waitFor({ timeout: 15_000 });
    assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
    assert.match((await iframe.getAttribute("src")) ?? "", /\/api\/plugins\/hello-iframe\/ui\//);

    const frame = page.frameLocator("iframe");
    try {
      await frame.getByText("你好，来自外置插件！已点击 0 次").waitFor({ timeout: 15_000 });
    } catch (error) {
      const bodyText = await frame.locator("body").innerText().catch(() => "<no body>");
      const logs = await fetch(host.baseUrl + "/api/plugins/hello-iframe/logs").then((r) => r.text()).catch(() => "<no logs>");
      const plugins = await fetch(host.baseUrl + "/api/plugins").then((r) => r.text()).catch(() => "<no plugins>");
      console.error("iframe debug body=" + bodyText + "\nlogs=" + logs + "\nplugins=" + plugins);
      throw error;
    }
    const bumpButton = frame.getByRole("button", { name: /点我 \+1/ });
    // 宿主页面根级 CSS zoom 会缩放 iframe 内部视口（frame innerWidth 小于 iframe 像素宽度），
    // 这里按实际缩放比例把 frame 内坐标换算成宿主页面坐标，模拟真实鼠标点击。
    const center = await bumpButton.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    const iframeBox = await iframe.boundingBox();
    assert.ok(iframeBox);
    const frameViewport = await frame.locator("body").evaluate(() => {
      const win = (
        globalThis as unknown as { window: { innerWidth: number; innerHeight: number } }
      ).window;
      return { width: win.innerWidth, height: win.innerHeight };
    });
    const scaleX = iframeBox.width / frameViewport.width;
    const scaleY = iframeBox.height / frameViewport.height;
    await page.mouse.click(iframeBox.x + center.x * scaleX, iframeBox.y + center.y * scaleY);
    await frame.getByText("你好，来自外置插件！已点击 1 次").waitFor({ timeout: 10_000 });

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
