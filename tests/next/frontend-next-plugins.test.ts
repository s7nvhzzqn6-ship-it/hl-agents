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

test("智能家居编辑模式：添加房间、表单添加设备、改名、删除、撤销/重做与快捷键", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "编辑测试" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const headers = { "Content-Type": "application/json" };
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(host.baseUrl + "/plugins/smart-home", { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="smart-home-device-list"]').waitFor({ timeout: 15_000 });
    const toolbar = page.locator('[data-testid="smart-home-toolbar"]');
    await toolbar.getByRole("button", { name: "编辑", exact: true }).click();

    // 添加房间（12m×9m 已被占满 → 推荐位置在右侧并自动扩展画布）
    await toolbar.getByRole("button", { name: "添加房间" }).click();
    const roomDialog = page.getByRole("dialog");
    await roomDialog.locator('[data-testid="smart-home-add-room-modal"]').waitFor();
    await roomDialog.locator("#add-room-name").fill("儿童房");
    await roomDialog.locator("#add-room-width").fill("3");
    await roomDialog.locator("#add-room-depth").fill("3");
    await roomDialog.locator("#add-room-x").fill("12");
    await roomDialog.locator("#add-room-z").fill("0");
    await roomDialog.getByRole("button", { name: "添加房间" }).click();
    await page.getByText("儿童房").first().waitFor({ timeout: 10_000 });

    const stateAfterRoom = await json<{ result: { layout: { width: number; rooms: Array<{ id: string; name: string; x: number }> } } }>(
      await fetch(host.baseUrl + "/api/plugins/smart-home/rpc", {
        method: "POST",
        headers,
        body: JSON.stringify({ method: "getState", params: {} }),
      }),
    );
    const childRoom = stateAfterRoom.result.layout.rooms.find((room) => room.name === "儿童房");
    assert.ok(childRoom, "new room not persisted");
    assert.equal(childRoom.x, 12);
    assert.equal(stateAfterRoom.result.layout.width, 15);

    // 表单添加设备到新房间
    await toolbar.getByRole("button", { name: "添加设备" }).click();
    await page.getByRole("menuitem", { name: "表单添加…" }).click();
    const deviceDialog = page.getByRole("dialog");
    await deviceDialog.locator('[data-testid="smart-home-add-device-modal"]').waitFor();
    await deviceDialog.locator("#add-device-room").selectOption(childRoom.id);
    await deviceDialog.locator("#add-device-type").selectOption("light");
    await deviceDialog.locator("#add-device-name").fill("儿童房吸顶灯");
    await deviceDialog.getByRole("button", { name: "添加设备" }).click();
    const createdRow = page.locator('[data-testid="smart-home-device-room-1.light-1"]');
    await createdRow.waitFor({ timeout: 10_000 });
    const newDeviceRow = createdRow;

    // 撤销 / 重做按钮
    const undoButton = toolbar.getByRole("button", { name: /^撤销/ });
    const redoButton = toolbar.getByRole("button", { name: /^重做/ });
    await undoButton.click();
    await newDeviceRow.waitFor({ state: "detached", timeout: 10_000 });
    await redoButton.click();
    await newDeviceRow.waitFor({ timeout: 10_000 });

    // 快捷键 Ctrl+Z / Ctrl+Shift+Z（焦点不在输入框）
    await page.getByText("智能家居 · 3D 户型").click();
    await page.keyboard.press("Control+z");
    await newDeviceRow.waitFor({ state: "detached", timeout: 10_000 });
    await page.keyboard.press("Control+Shift+z");
    await newDeviceRow.waitFor({ timeout: 10_000 });

    // 选中设备 → 改名
    await newDeviceRow.click();
    const editPanel = page.locator('[data-testid="smart-home-device-edit-panel"]');
    await editPanel.waitFor({ timeout: 5_000 });
    await editPanel.locator("#device-edit-name").fill("宝宝房主灯");
    await editPanel.getByRole("button", { name: "保存" }).click();
    await createdRow.getByText("宝宝房主灯").waitFor({ timeout: 10_000 });

    // 删除设备（确认）→ 撤销恢复
    await editPanel.getByRole("button", { name: "删除设备" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "删除设备" }).click();
    await createdRow.waitFor({ state: "detached", timeout: 10_000 });
    await toolbar.getByRole("button", { name: /^撤销/ }).click();
    await createdRow.getByText("宝宝房主灯").waitFor({ timeout: 10_000 });

    const history = await json<{
      result: { canUndo: boolean; canRedo: boolean; undoLabel?: string; redoLabel?: string };
    }>(
      await fetch(host.baseUrl + "/api/plugins/smart-home/rpc", {
        method: "POST",
        headers,
        body: JSON.stringify({ method: "getHistory", params: {} }),
      }),
    );
    assert.equal(history.result.canUndo, true);
    assert.equal(history.result.canRedo, true);
    assert.match(history.result.redoLabel ?? "", /删除设备/);
    assert.ok(history.result.undoLabel, "undoLabel should name the previous edit");

    // 版本冲突错误码透传（409）
    const conflict = await fetch(host.baseUrl + "/api/plugins/smart-home/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({
        method: "addRoom",
        params: { name: "冲突房间", x: 0, z: 0, width: 1, depth: 1, expectedRevision: 0 },
      }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = JSON.parse(await conflict.text()) as { error: { code: string } };
    assert.equal(conflictBody.error.code, "SMART_HOME_VERSION_CONFLICT");

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});

test("插件按需启停：手动停止/启动、宿主页停止提示、全局停用/启用", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([[{ type: "text", delta: "启停测试", stopReason: "end" }]]),
    allowBash: false,
    overrides: { maxSteps: 3, maxToolCalls: 3 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const readSmartHome = async () => {
      const body = await json<{
        plugins: Array<{
          id: string;
          disabled: boolean;
          status: string;
          stoppedReason?: string;
          pid?: number;
          rssMb?: number;
          idleTimeoutMs?: number;
        }>;
      }>(await fetch(host.baseUrl + "/api/plugins"));
      const plugin = body.plugins.find((item) => item.id === "smart-home");
      assert.ok(plugin, "smart-home missing");
      return plugin;
    };

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(host.baseUrl + "/plugins/smart-home", { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="smart-home-device-list"]').waitFor({ timeout: 15_000 });

    const running = await readSmartHome();
    assert.equal(running.status, "ready");
    assert.equal(typeof running.idleTimeoutMs, "number");
    assert.ok(running.pid, "running plugin should expose pid");

    // 手动停止 → 宿主页显示已停止卡片，不自动重启
    await page.getByRole("button", { name: "停止", exact: true }).click();
    await page.locator('[data-testid="plugin-stopped-card"]').waitFor({ timeout: 10_000 });
    const stopped = await readSmartHome();
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.stoppedReason, "manual");
    assert.equal(stopped.pid, undefined);

    // 点击启动 → 恢复界面
    await page.locator('[data-testid="plugin-stopped-card"]').getByRole("button", { name: "启动" }).click();
    await page.locator('[data-testid="smart-home-device-list"]').waitFor({ timeout: 15_000 });
    assert.equal((await readSmartHome()).status, "ready");

    // 返回插件中心 → 全局停用 → 打开按钮禁用、卡片显示已停用、进程停止
    await page.getByRole("button", { name: "返回插件列表" }).click();
    await page.waitForURL(/\/plugins$/, { timeout: 10_000 });
    const card = page.locator('[data-testid="plugin-card-smart-home"]');
    await card.waitFor({ timeout: 10_000 });
    await card.getByRole("switch", { name: "停用插件 智能家居" }).click();
    await card.getByText("已停用").first().waitFor({ timeout: 10_000 });
    const disabled = await readSmartHome();
    assert.equal(disabled.disabled, true);
    assert.equal(disabled.status, "stopped");
    assert.equal(await card.getByRole("button", { name: "打开" }).isDisabled(), true);

    // 重新启用 → 打开恢复可用
    await card.getByRole("switch", { name: "启用插件 智能家居" }).click();
    await card.getByRole("button", { name: "打开" }).waitFor({ state: "visible", timeout: 10_000 });
    const enabled = await readSmartHome();
    assert.equal(enabled.disabled, false);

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
