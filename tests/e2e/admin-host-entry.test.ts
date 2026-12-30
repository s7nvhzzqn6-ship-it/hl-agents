import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; redirect?: "follow" | "manual" } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    redirect: options.redirect ?? "follow",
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

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout" + (lastError ? ": " + String(lastError) : ""));
}

test("admin 从 Gateway 控制台直接进入任意在线电脑的 Bot 界面（无需再次登录）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-admin-host-entry-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");

    const adminLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);

    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const aliceId = created.body.user.id as string;

    // Alice 在自己电脑启动 Host 并通过 Gateway 账号登录，自动绑定 Host 与出站隧道
    host = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "workspace"),
        maxSteps: 4,
        maxToolCalls: 4,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "alice-host-data"),
      botsDir: path.join(dir, "alice-host-bots"),
      skillsDir: path.join(dir, "alice-host-skills"),
      port: 0,
      gatewayUrl: gwBase,
    });
    const hostBase = host.url.replace(/\/$/, "");
    const aliceHostLogin = await api(hostBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceHostLogin.status, 200);
    const aliceCookie = cookieOf(aliceHostLogin.res);
    const aliceBot = await api(hostBase, "POST", "/api/bots", {
      cookie: aliceCookie,
      body: { name: "Alice PC Bot" },
    });
    assert.equal(aliceBot.status, 201);

    const onlineHost = await waitFor(async () => {
      const list = await api(gwBase, "GET", "/api/admin/hosts", { cookie: adminCookie });
      const hosts = list.body?.hosts ?? [];
      return hosts.find((item: any) => item.ownerUserId === aliceId && item.status === "online");
    });
    const hostId = onlineHost.id as string;
    assert.ok(Boolean(hostId));
    assert.equal(
      onlineHost.members.some((member: any) => member.name === "admin"),
      false,
      "admin 不是这台 Host 的成员，仍应可以进入",
    );

    // 离线主机：不可进入
    const offlineRegister = await api(gwBase, "POST", "/api/hosts", {
      cookie: aliceCookie,
      body: { id: "alice-offline", name: "离线电脑", platform: "win32" },
    });
    assert.equal(offlineRegister.status, 201);
    const offlineEnter = await api(gwBase, "GET", "/api/admin/hosts/alice-offline/enter", {
      cookie: adminCookie,
      redirect: "manual",
    });
    assert.equal(offlineEnter.status, 409);
    assert.equal(offlineEnter.body.error.code, "HOST_OFFLINE");

    // 普通用户不能调用管理端进入接口
    const aliceGwCookie = cookieOf(
      (await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      })).res,
    );
    const forbiddenEnter = await api(gwBase, "GET", `/api/admin/hosts/${hostId}/enter`, {
      cookie: aliceGwCookie,
      redirect: "manual",
    });
    assert.equal(forbiddenEnter.status, 403);

    // admin 点击进入：302 跳到 2026 入口并写入入口选电脑 cookie
    const enter = await api(gwBase, "GET", `/api/admin/hosts/${hostId}/enter`, {
      cookie: adminCookie,
      redirect: "manual",
    });
    assert.equal(enter.status, 302);
    assert.equal(enter.res.headers.get("location"), entry + "/");
    const setCookie = enter.res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`hl_entry_host=${hostId}`));
    const entryHostCookie = setCookie.split(";")[0]!;
    const sessionCookie = `${adminCookie}; ${entryHostCookie}`;

    // 共享 Gateway 登录态 + 入口选电脑 cookie：直接进入 Alice 的 Host Bot 界面
    const page = await api(entry, "GET", "/", { cookie: sessionCookie });
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('<div id="root">'), "应直接代理到目标 Host 的 Bot 界面");
    const bots = await api(entry, "GET", "/api/bots", { cookie: sessionCookie });
    assert.equal(bots.status, 200);
    const names = (Array.isArray(bots.body) ? bots.body : []).map((bot: any) => bot.name);
    assert.ok(names.includes("Alice PC Bot"), `admin 应看到目标电脑上的 Bot，实际：${names.join(", ")}`);
    const me = await api(entry, "GET", "/api/auth/me", { cookie: sessionCookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.principal.userId, aliceId);
    assert.equal(me.body.principal.role, "owner");
    // Host 级敏感资源（仅主机所有者可用）对进入的 admin 同样放行
    const vault = await api(entry, "GET", "/api/vault", { cookie: sessionCookie });
    assert.equal(vault.status, 200);
    // 审计记录
    const audit = await api(gwBase, "GET", "/api/admin/audit?action=host.admin_enter", { cookie: adminCookie });
    assert.equal(audit.status, 200);
    assert.ok((audit.body.entries ?? []).some((entry: any) => entry.targetId === hostId));
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
