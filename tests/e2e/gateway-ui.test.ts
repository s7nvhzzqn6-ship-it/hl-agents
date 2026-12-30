import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res, text };
}

test("Gateway 控制台：独立静态资源命名空间、CSP 与主机邀请列表/撤销接口", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-ui-assets-"));
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");

    const consoleHtml = await fetch(base + "/");
    assert.equal(consoleHtml.status, 200);
    const csp = consoleHtml.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
    const consoleText = await consoleHtml.text();
    assert.ok(consoleText.includes("/gateway-assets/console.js"));
    assert.ok(!consoleText.includes("/assets/console"));
    assert.ok(consoleText.includes("/gateway-assets/console.css"));

    for (const [pathname, type] of [
      ["/gateway-assets/tokens.css", /text\/css/],
      ["/gateway-assets/gateway.css", /text\/css/],
      ["/gateway-assets/console.css", /text\/css/],
      ["/gateway-assets/console.js", /javascript/],
      ["/gateway-assets/icons.js", /javascript/],
    ] as const) {
      const res = await fetch(base + pathname);
      assert.equal(res.status, 200, pathname);
      assert.match(res.headers.get("content-type") ?? "", type, pathname);
      assert.ok((await res.text()).length > 100, pathname);
    }
    // 2026 入口的静态资源同样在鉴权与隧道转发前提供
    for (const pathname of ["/gateway-assets/tokens.css", "/gateway-assets/entry.js", "/gateway-assets/entry.css"]) {
      const res = await fetch(entry + pathname);
      assert.equal(res.status, 200, "entry " + pathname);
    }
    assert.equal((await fetch(base + "/gateway-assets/not-exists.js")).status, 404);
    assert.equal((await fetch(base + "/gateway-assets/%2e%2e%2findex.html")).status, 404);
    assert.equal((await fetch(base + "/gateway-assets/index.html")).status, 404);
    assert.equal((await fetch(entry + "/gateway-assets/%2e%2e%2fpackage.json")).status, 404);

    const entryHtml = await fetch(entry + "/");
    assert.equal(entryHtml.status, 200);
    const entryText = await entryHtml.text();
    assert.ok(entryText.includes("portal-api/login"));
    assert.ok(entryText.includes("需要电脑登录才能连接"));
    assert.ok(entryText.includes("/gateway-assets/entry.js"));
    assert.match(entryHtml.headers.get("content-security-policy") ?? "", /script-src 'self'/);

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: adminCookie,
        body: { username: name, password: name + "-pass", role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const bobLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "bob", password: "bob-pass" },
    });
    const bobCookie = cookieOf(bobLogin.res);

    const registered = await api(base, "POST", "/api/hosts", {
      cookie: adminCookie,
      body: { id: "invite-pc", name: "邀请测试电脑", platform: "win32" },
    });
    assert.equal(registered.status, 201);
    const ownHosts = await api(base, "GET", "/api/hosts", { cookie: adminCookie });
    const visibleHost = ownHosts.body.hosts.find((host: { id: string }) => host.id === "invite-pc");
    assert.equal(visibleHost.role, "owner");
    assert.equal(visibleHost.members[0].role, "owner");
    assert.ok(Array.isArray(visibleHost.bots));
    assert.equal((await api(base, "GET", "/api/hosts/invite-pc/invites", { cookie: adminCookie })).body.invites.length, 0);

    const createdInvite = await api(base, "POST", "/api/hosts/invite-pc/invites", {
      cookie: adminCookie,
      body: { role: "member" },
    });
    assert.equal(createdInvite.status, 201);
    assert.ok(createdInvite.body.invite.id);
    assert.ok(createdInvite.body.invite.token);

    const listed = await api(base, "GET", "/api/hosts/invite-pc/invites", { cookie: adminCookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.invites.length, 1);
    assert.equal(listed.body.invites[0].id, createdInvite.body.invite.id);
    assert.equal(listed.body.invites[0].status, "pending");
    assert.equal("token" in listed.body.invites[0], false);
    assert.equal("tokenHash" in listed.body.invites[0], false);

    const bobList = await api(base, "GET", "/api/hosts/invite-pc/invites", { cookie: bobCookie });
    assert.equal(bobList.status, 403);
    const bobRevoke = await api(base, "DELETE", `/api/host-invites/${createdInvite.body.invite.id}`, {
      cookie: bobCookie,
    });
    assert.equal(bobRevoke.status, 403);

    const revoked = await api(base, "DELETE", `/api/host-invites/${createdInvite.body.invite.id}`, {
      cookie: adminCookie,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.invite.status, "revoked");
    const acceptRevoked = await api(
      base,
      "POST",
      `/api/host-invites/${encodeURIComponent(createdInvite.body.invite.token)}/accept`,
      { cookie: bobCookie },
    );
    assert.equal(acceptRevoked.status, 409);

    const secondInvite = await api(base, "POST", "/api/hosts/invite-pc/invites", {
      cookie: adminCookie,
      body: { role: "viewer" },
    });
    const accepted = await api(
      base,
      "POST",
      `/api/host-invites/${encodeURIComponent(secondInvite.body.invite.token)}/accept`,
      { cookie: bobCookie },
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.host.role, "viewer");
    const afterAccept = await api(base, "GET", "/api/hosts/invite-pc/invites", { cookie: adminCookie });
    const used = afterAccept.body.invites.find((invite: { id: string }) => invite.id === secondInvite.body.invite.id);
    assert.equal(used.status, "used");
    assert.equal((await api(base, "DELETE", `/api/host-invites/${secondInvite.body.invite.id}`, { cookie: adminCookie })).status, 409);
    assert.equal((await api(base, "DELETE", "/api/host-invites/non-existent", { cookie: adminCookie })).status, 404);

    const pushStatus = await api(base, "GET", "/api/push/status", { cookie: adminCookie });
    assert.equal(pushStatus.status, 200);
    assert.ok(pushStatus.body.publicKey);
    assert.equal(pushStatus.body.subscriptionCount, 0);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Gateway 控制台 UI：主题化工作台、用户/主机/运维/隐私/好友私聊与 2026 入口", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-ui-e2e-"));
  let gateway: RunningGateway | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let entryContext: BrowserContext | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");
    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminCookie = cookieOf(adminLogin.res);
    for (const name of ["alice", "bob"]) {
      await api(base, "POST", "/api/auth/users", {
        cookie: adminCookie,
        body: { username: name, password: name + "-pass", role: "member" },
      });
    }
    const bobLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "bob", password: "bob-pass" },
    });
    const bobCookie = cookieOf(bobLogin.res);

    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(base + "/", { waitUntil: "networkidle" });
    await page.waitForSelector("#login-form");
    assert.match(await page.locator(".auth-card h2").innerText(), /登录管理后台/);
    await page.fill('#login-form input[name="password"]', "admin-pass");
    await page.click("#login-submit");
    await page.waitForSelector(".console-shell");
    assert.equal(await page.locator(".nav-item").count(), 7);
    assert.equal((await page.locator(".page h1").innerText()).trim(), "概览");
    // 概览页传输面板：读取 /api/admin/metrics 并展示 v2/P2P/Relay 状态
    const overviewTransport = await page.locator('[data-transport-card="overview"]').innerText();
    assert.match(overviewTransport, /传输与连接/);
    assert.match(overviewTransport, /Transport v2/);
    assert.match(overviewTransport, /P2P 直连/);
    assert.match(overviewTransport, /未启用/);
    assert.match(overviewTransport, /Relay v2 中继/);
    // 页面总开关：打开/关闭 Transport v2 + P2P（一个开关，无需环境变量）
    await page.waitForSelector('[data-action="toggle-transport"]:not([disabled])');
    assert.equal(await page.locator('[data-action="toggle-transport"]').first().getAttribute("aria-checked"), "false");
    await page.locator('[data-action="toggle-transport"]').first().click();
    await page.waitForFunction(() => {
      const el = (globalThis as any).document.querySelector('[data-action="toggle-transport"]') as any;
      return el && el.getAttribute("aria-checked") === "true" && !el.disabled;
    });
    assert.match(await page.locator('[data-transport-card="overview"]').innerText(), /v2 \+ P2P/);
    await page.locator('[data-action="toggle-transport"]').first().click();
    await page.waitForFunction(() => {
      const el = (globalThis as any).document.querySelector('[data-action="toggle-transport"]') as any;
      return el && el.getAttribute("aria-checked") === "false" && !el.disabled;
    });

    // 外观切换
    const beforeTheme = await page.evaluate(() => (globalThis as any).document.documentElement.dataset.themeMode);
    await page.click('[data-action="theme"]');
    const afterTheme = await page.evaluate(() => (globalThis as any).document.documentElement.dataset.themeMode);
    assert.notEqual(beforeTheme, afterTheme);

    // 用户管理：通过弹窗创建用户
    await page.click('[data-action="navigate"][data-page="users"]');
    await page.waitForSelector('[data-action="create-user"]');
    await page.click('.page-actions [data-action="create-user"]');
    await page.waitForSelector("#create-user-form");
    await page.fill('#create-user-form input[name="username"]', "carol");
    await page.fill('#create-user-form input[name="password"]', "carol-pass");
    await page.fill('#create-user-form input[name="confirm"]', "carol-pass");
    await page.click('button[form="create-user-form"]');
    await page.waitForFunction(() =>
      Array.from((globalThis as any).document.querySelectorAll(".list-row-title")).some((el: any) => el.textContent?.includes("carol")),
    );

    // 电脑与 Bot：注册主机 + 管理主机 + 邀请生成/撤销
    await page.click('[data-action="navigate"][data-page="hosts"]');
    await page.waitForSelector('[data-action="register-host"]');
    await page.click('.page-actions [data-action="register-host"]');
    await page.waitForSelector("#register-host-form");
    await page.fill('#register-host-form input[name="name"]', "UI 测试电脑");
    await page.fill('#register-host-form input[name="id"]', "ui-pc");
    await page.click('button[form="register-host-form"]');
    await page.waitForFunction(() => (globalThis as any).document.querySelector("#modal-title")?.textContent?.includes("主机已注册"));
    assert.match(await page.locator("#modal-root").innerText(), /hostSecret/);
    await page.click('[data-action="result-done"]');
    await page.waitForSelector(".host-card");
    await page.click('[data-action="manage-host"]');
    await page.waitForSelector("#host-edit-form");
    assert.equal(await page.locator(".modal-section").count(), 6);
    await page.click('#invite-create-form button[type="submit"]');
    await page.waitForFunction(() => (globalThis as any).document.querySelector("#modal-title")?.textContent?.includes("主机邀请已生成"));
    assert.match(await page.locator("#modal-root").innerText(), /一次性邀请 token/);
    await page.click('[data-action="reopen-host"]');
    await page.waitForSelector(".invite-row");
    await page.click('.invite-row [data-action="revoke-invite"]');
    await page.waitForSelector("[data-confirm-ok]");
    await page.click("[data-confirm-ok]");
    await page.waitForFunction(() => (globalThis as any).document.querySelector(".invite-row")?.textContent?.includes("已撤销"));
    await page.locator(".modal-footer [data-modal-close]").click();

    // 运维：流量面板、P2P/Relay 传输面板与手动备份
    await page.click('[data-action="navigate"][data-page="ops"]');
    await page.waitForSelector(".traffic-big");
    const p2pCard = await page.locator('[data-transport-card="p2p"]').innerText();
    assert.match(p2pCard, /传输与 P2P/);
    assert.match(p2pCard, /P2P 未启用/);
    assert.match(p2pCard, /活跃会话/);
    assert.match(p2pCard, /STUN/);
    const relayCard = await page.locator('[data-transport-card="relay"]').innerText();
    assert.match(relayCard, /Relay v2 中继/);
    assert.match(relayCard, /连接 Host/);
    assert.match(relayCard, /活跃通道/);
    const backupsBefore = await page.locator(".backup-row").count();
    await page.click('.page-actions [data-action="create-backup"]');
    await page.waitForFunction(
      (before) => (globalThis as any).document.querySelectorAll(".backup-row").length > before,
      backupsBefore,
    );
    assert.match(await page.locator(".backup-row").first().innerText(), /手动/);

    // 隐私与账号
    await page.click('[data-action="navigate"][data-page="privacy"]');
    await page.waitForSelector("#privacy-form");
    await page.click('[data-privacy-toggle="searchableByHandle"]');
    await page.click('#privacy-form button[type="submit"]');
    await page.waitForFunction(() => (globalThis as any).document.querySelector("#toast-root")?.textContent?.includes("隐私设置已保存"));
    await page.click('[data-action="change-password"]');
    await page.waitForSelector("#change-password-form");
    await page.click(".modal-close");

    // 好友：搜索 -> 发送请求 -> 对方接受 -> 私聊
    await page.click('[data-action="navigate"][data-page="friends"]');
    await page.waitForSelector(".friends-tabs");
    await page.click('.page-actions [data-action="friends-tab"][data-tab="add"]');
    await page.waitForSelector("#friend-search-form");
    await page.fill('#friend-search-form input[name="handle"]', "bob");
    await page.click('#friend-search-form button[type="submit"]');
    await page.waitForSelector(".user-search-card");
    await page.fill('#friend-add-form input[name="message"]', "来自控制台测试");
    await page.click('#friend-add-form button[type="submit"]');
    await page.waitForFunction(() => (globalThis as any).document.querySelector(".friends-tabs .is-active")?.textContent?.includes("请求"));
    const bobRequests = await api(base, "GET", "/api/friends/requests", { cookie: bobCookie });
    assert.equal(bobRequests.body.incoming.length, 1);
    await api(base, "POST", `/api/friends/requests/${bobRequests.body.incoming[0].id}/accept`, { cookie: bobCookie });
    await page.click('[data-action="refresh"]');
    await page.waitForFunction(() => (globalThis as any).document.querySelector("#toast-root")?.textContent?.includes("已刷新当前页面"));
    await page.click('.friends-tabs [data-action="friends-tab"][data-tab="list"]');
    await page.waitForSelector(".friend-row");
    assert.match(await page.locator(".friend-row").first().innerText(), /bob/);
    await page.click('.friend-row [data-action="friend-dm"]');
    await page.waitForSelector(".dm-shell.has-active");
    assert.match(await page.locator(".chat-peer-name").innerText(), /bob/);
    await page.fill("#dm-input", "你好 bob");
    await page.press("#dm-input", "Enter");
    await page.waitForFunction(() => (globalThis as any).document.querySelector(".msg-bubble")?.textContent?.includes("你好 bob"));
    assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
    await context.close();
    context = undefined;

    // 2026 入口：未绑定电脑的账号登录后显示等待提示
    entryContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const entryPage = await entryContext.newPage();
    const entryErrors: string[] = [];
    entryPage.on("pageerror", (error) => entryErrors.push(error.message));
    await entryPage.goto(entry + "/", { waitUntil: "networkidle" });
    await entryPage.waitForSelector("#entry-login-form");
    await entryPage.fill("#username", "alice");
    await entryPage.fill("#password", "alice-pass");
    await entryPage.click("#login-submit");
    await entryPage.waitForFunction(() =>
      (globalThis as any).document.querySelector("#entry-root h2")?.textContent?.includes("需要电脑登录才能连接"),
    );
    assert.equal(entryErrors.length, 0, entryErrors.join("\n"));
    await entryContext.close();
    entryContext = undefined;
  } finally {
    if (entryContext) await entryContext.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
