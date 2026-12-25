import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

test("Gateway 控制台好友二维码：生成、刷新、扫码图片上传与口令添加", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-friend-qr-"));
  let gateway: RunningGateway | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    async function api(method: string, pathname: string, cookie?: string, body?: unknown) {
      const res = await fetch(base + pathname, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, data, res };
    }
    const adminCookie = cookieOf((await api("POST", "/api/auth/login", undefined, { username: "admin", password: "admin-pass" })).res);
    for (const name of ["bob", "carol"]) {
      assert.equal(
        (await api("POST", "/api/auth/users", adminCookie, { username: name, password: `${name}-pass`, role: "member" })).status,
        201,
      );
    }
    const bobCookie = cookieOf((await api("POST", "/api/auth/login", undefined, { username: "bob", password: "bob-pass" })).res);
    const bobInvite = (await api("POST", "/api/friend-invites", bobCookie, {})).data.invite;
    const carolCookie = cookieOf((await api("POST", "/api/auth/login", undefined, { username: "carol", password: "carol-pass" })).res);
    const carolInvite = (await api("POST", "/api/friend-invites", carolCookie, {})).data.invite;
    assert.ok(bobInvite?.token && carolInvite?.token);

    try {
      browser = await chromium.launch({
        headless: true,
        args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
      });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, permissions: ["camera"] });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(base + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#login-form");
    await page.fill('#login-form input[name="password"]', "admin-pass");
    await page.click("#login-submit");
    await page.waitForSelector(".console-shell");
    await page.evaluate(() => { (globalThis as any).location.hash = "#/friends"; });
    await page.waitForSelector(".friends-tabs");
    await page.click('.friends-tabs [data-tab="qr"]');
    await page.waitForSelector(".qr-image-wrap svg", { timeout: 10000 });
    assert.match(await page.locator(".qr-meta").innerText(), /最多 20 人扫码/);

    // 刷新二维码会撤销旧邀请并生成新的二维码
    const before = await page.locator(".qr-image-wrap").innerHTML();
    await page.click('[data-action="qr-refresh"]');
    await page.waitForFunction(
      (previous) => {
        const el = (globalThis as any).document.querySelector(".qr-image-wrap");
        return Boolean(el && el.innerHTML !== previous);
      },
      before,
      { timeout: 10000 },
    );
    const pending = (await api("GET", "/api/friend-invites", adminCookie)).data.invites.filter(
      (invite: any) => invite.status === "pending",
    );
    assert.equal(pending.length, 1, "只保留一张有效二维码邀请");

    // 摄像头扫码：在测试用虚拟摄像头上验证开启 / 停止不会报错
    await page.click('[data-action="qr-scan-start"]');
    await page.waitForFunction(
      () => (globalThis as any).document.querySelector(".qr-video-wrap")?.classList.contains("is-scanning"),
      null,
      { timeout: 10000 },
    );
    assert.equal(await page.locator('[data-action="qr-scan-stop"]').isVisible(), true);
    await page.click('[data-action="qr-scan-stop"]');
    await page.waitForFunction(
      () => !(globalThis as any).document.querySelector(".qr-video-wrap")?.classList.contains("is-scanning"),
      null,
      { timeout: 5000 },
    );
    assert.equal(await page.locator('[data-action="qr-scan-start"]').isVisible(), true);

    // 用 QR 渲染器生成 bob 邀请二维码 PNG，再上传到「扫一扫」
    const b64 = await page.evaluate(async (payload) => {
      const g = globalThis as any;
      const qrModulePath: string = "/gateway-assets/qr.js";
      const mod = (await import(qrModulePath)) as { renderQrSvg: (text: string, label: string) => string };
      const svg = mod.renderQrSvg(payload, "bob").replace('width="100%" height="100%"', 'width="320" height="320"');
      const img = new g.Image();
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
      });
      const canvas = g.document.createElement("canvas");
      canvas.width = 360;
      canvas.height = 360;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 360, 360);
      ctx.drawImage(img, 20, 20, 320, 320);
      return canvas.toDataURL("image/png").split(",")[1]!;
    }, `hl-agents://friend-invite/${bobInvite.token}`);
    const pngPath = path.join(dir, "bob-invite.png");
    await writeFile(pngPath, Buffer.from(b64, "base64"));
    await page.setInputFiles("#qr-upload-input", pngPath);
    await page.waitForFunction(
      () => (globalThis as any).document.querySelector("#toast-root")?.textContent?.includes("已通过二维码添加 bob 为好友"),
      null,
      { timeout: 15000 },
    );
    await page.waitForFunction(() => (globalThis as any).document.querySelector(".friends-tabs .is-active")?.textContent?.includes("好友"));
    assert.match(await page.locator(".friend-row").innerText(), /bob/);

    // 手动粘贴邀请口令添加 carol
    await page.click('.friends-tabs [data-tab="qr"]');
    await page.waitForSelector(".qr-image-wrap svg");
    await page.fill('#qr-manual-form input[name="code"]', `hl-agents://friend-invite/${carolInvite.token}`);
    await page.click('#qr-manual-form button[type="submit"]');
    await page.waitForFunction(
      () => (globalThis as any).document.querySelector("#toast-root")?.textContent?.includes("已通过二维码添加 carol 为好友"),
      null,
      { timeout: 15000 },
    );
    assert.equal(await page.locator(".friend-row").count(), 2);

    // 无效口令给出明确错误，不新增好友
    await page.click('.friends-tabs [data-tab="qr"]');
    await page.waitForSelector(".qr-image-wrap svg");
    await page.fill('#qr-manual-form input[name="code"]', "not a valid invite code");
    await page.click('#qr-manual-form button[type="submit"]');
    await page.waitForFunction(() => (globalThis as any).document.body.innerText.includes("这不是有效的好友邀请二维码或口令"));
    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
