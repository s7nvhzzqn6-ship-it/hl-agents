import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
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

test("Gateway 账号路由模块接线：JSON/SQLite 下认证、会话、隐私、推送与 CSRF 行为一致", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-accounts-wired-"));
  const previousStorage = process.env.HL_GATEWAY_STORAGE;
  let gateway: RunningGateway | undefined;
  try {
    for (const mode of ["json", "sqlite"] as const) {
      if (mode === "sqlite") process.env.HL_GATEWAY_STORAGE = "sqlite";
      else delete process.env.HL_GATEWAY_STORAGE;
      gateway = await startGateway({
        dataDir: path.join(dir, `gateway-${mode}`),
        port: 0,
        entryPort: 0,
        admin: { username: "admin", password: "admin-pass" },
      });
      const gw = gateway;
      assert.equal(gw.storageMode, mode);
      const base = gw.url.replace(/\/$/, "");
      const entry = gw.entryUrl?.replace(/\/$/, "") ?? "";
      assert.ok(entry, "entryUrl should exist");

      // CSRF: 跨源变更请求被拒绝，且不会触碰后续账号逻辑
      const csrf = await api(base, "POST", "/api/auth/login", {
        headers: { origin: "https://evil.example" },
        body: { username: "admin", password: "admin-pass" },
      });
      assert.equal(csrf.status, 403);
      assert.equal(csrf.body.error.code, "CSRF_REJECTED");

      // 后台登录：仅 admin 管理员可进
      const nonAdminLogin = await api(base, "POST", "/api/admin/login", {
        body: { username: "member", password: "whatever" },
      });
      assert.equal(nonAdminLogin.status, 403);
      assert.equal(nonAdminLogin.body.error.code, "ADMIN_ONLY");
      const adminLogin = await api(base, "POST", "/api/admin/login", {
        body: { username: "admin", password: "admin-pass" },
      });
      assert.equal(adminLogin.status, 200);
      assert.match(cookieOf(adminLogin.res), /^hl_gw_session=/);
      const admin = cookieOf(adminLogin.res);

      // /api/auth/me + 隐私读写
      const me = await api(base, "GET", "/api/auth/me", { cookie: admin });
      assert.equal(me.status, 200);
      assert.equal(me.body.user.name, "admin");
      assert.equal(me.body.privacy.showOnline, true);
      const privacyGet = await api(base, "GET", "/api/me/privacy", { cookie: admin });
      assert.equal(privacyGet.status, 200);
      const privacyPatch = await api(base, "PATCH", "/api/me/privacy", {
        cookie: admin,
        body: { searchableByHandle: false, requestPolicy: "link-only", showOnline: false },
      });
      assert.equal(privacyPatch.status, 200);
      assert.equal(privacyPatch.body.privacy.searchableByHandle, false);
      assert.equal(privacyPatch.body.privacy.requestPolicy, "link-only");
      assert.equal(privacyPatch.body.privacy.showOnline, false);

      // 主服务推送状态
      const pushStatus = await api(base, "GET", "/api/push/status", { cookie: admin });
      assert.equal(pushStatus.status, 200);
      assert.equal(pushStatus.body.ok, true);
      assert.equal(typeof pushStatus.body.subscriptionCount, "number");

      // 管理端用户创建 + 普通用户登录获取 Cookie
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: "alice", password: "alice-pass", role: "member" },
      });
      assert.equal(created.status, 201);
      const aliceId = created.body.user.id as string;
      const aliceLogin = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      });
      assert.equal(aliceLogin.status, 200);
      const alice = cookieOf(aliceLogin.res);

      // 会话列表/撤销（第二次登录创建可撤销会话）
      const aliceLogin2 = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      });
      assert.equal(aliceLogin2.status, 200);
      const sessions = await api(base, "GET", "/api/me/sessions", { cookie: alice });
      assert.equal(sessions.status, 200);
      const current = sessions.body.sessions.find((s: any) => s.current);
      assert.ok(current, "should expose current session");
      const other = sessions.body.sessions.find((s: any) => !s.current);
      assert.ok(other, "should expose another session");
      const revokeCurrent = await api(base, "DELETE", `/api/me/sessions/${current.id}`, { cookie: alice });
      assert.equal(revokeCurrent.status, 409);
      assert.equal(revokeCurrent.body.error.code, "CURRENT_SESSION");
      const revoked = await api(base, "DELETE", `/api/me/sessions/${other.id}`, { cookie: alice });
      assert.equal(revoked.status, 200);
      const missingSession = await api(base, "DELETE", `/api/me/sessions/${other.id}`, { cookie: alice });
      assert.equal(missingSession.status, 404);
      assert.equal(missingSession.body.error.code, "SESSION_NOT_FOUND");

      // 修改密码：清空会话，旧密码失效，新密码可登录
      const changed = await api(base, "POST", "/api/auth/change-password", {
        cookie: alice,
        body: { oldPassword: "alice-pass", newPassword: "alice-new-pass" },
      });
      assert.equal(changed.status, 200);
      assert.match(changed.res.headers.get("set-cookie") ?? "", /Max-Age=0/);
      const staleMe = await api(base, "GET", "/api/auth/me", { cookie: alice });
      assert.equal(staleMe.status, 401);
      const oldLogin = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      });
      assert.equal(oldLogin.status, 401);
      const newLogin = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-new-pass" },
      });
      assert.equal(newLogin.status, 200);
      const aliceNew = cookieOf(newLogin.res);

      // 退出登录
      const logout = await api(base, "POST", "/api/auth/logout", { cookie: aliceNew });
      assert.equal(logout.status, 200);
      assert.equal((await api(base, "GET", "/api/auth/me", { cookie: aliceNew })).status, 401);

      // 管理端重置密码：旧会话立即失效
      const aliceLogin3 = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-new-pass" },
      });
      assert.equal(aliceLogin3.status, 200);
      const aliceBeforeReset = cookieOf(aliceLogin3.res);
      const reset = await api(base, "POST", `/api/auth/users/${encodeURIComponent(aliceId)}/reset-password`, {
        cookie: admin,
        body: { password: "alice-reset-pass" },
      });
      assert.equal(reset.status, 200);
      assert.equal((await api(base, "GET", "/api/auth/me", { cookie: aliceBeforeReset })).status, 401);
      const relogin = await api(base, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-reset-pass" },
      });
      assert.equal(relogin.status, 200);

      // 用户删除级联（基础）：账号消失、会话失效、自有 Host 被清理
      const aliceForDelete = cookieOf(relogin.res);
      const host = await api(base, "POST", "/api/hosts", {
        cookie: aliceForDelete,
        body: { id: "alice-pc", name: "Alice 电脑", platform: "win32" },
      });
      assert.equal(host.status, 201);
      const ownerDelete = await api(base, "DELETE", `/api/auth/users/${encodeURIComponent(me.body.user.id)}`, {
        cookie: admin,
      });
      assert.equal(ownerDelete.status, 409);
      assert.equal(ownerDelete.body.error.code, "CANNOT_DELETE");
      const deleted = await api(base, "DELETE", `/api/auth/users/${encodeURIComponent(aliceId)}`, {
        cookie: admin,
      });
      assert.equal(deleted.status, 204);
      assert.equal((await api(base, "GET", "/api/auth/me", { cookie: aliceForDelete })).status, 401);
      const adminHosts = await api(base, "GET", "/api/admin/hosts", { cookie: admin });
      assert.ok(!adminHosts.body.hosts.some((h: any) => h.id === "alice-pc"));

      // 入口服务 2026 的推送路由（鉴权、会话续期与未知路径 404）
      const entryLogin = await api(entry, "POST", "/portal-api/login", {
        body: { username: "admin", password: "admin-pass" },
      });
      assert.equal(entryLogin.status, 200);
      const entryCookie = cookieOf(entryLogin.res);
      assert.equal((await api(entry, "GET", "/api/push/status")).status, 401);
      const entryPush = await api(entry, "GET", "/api/push/status", { cookie: entryCookie });
      assert.equal(entryPush.status, 200);
      assert.equal(entryPush.body.ok, true);
      const entryPushUnknown = await api(entry, "GET", "/api/push/unknown", { cookie: entryCookie });
      assert.equal(entryPushUnknown.status, 404);
      assert.equal(entryPushUnknown.body.error.code, "NOT_FOUND");
      const entryBadSubscribe = await api(entry, "POST", "/api/push/subscribe", {
        cookie: entryCookie,
        body: {},
      });
      assert.equal(entryBadSubscribe.status, 422);
      assert.equal(entryBadSubscribe.body.error.code, "INVALID_PUSH_SUBSCRIPTION");
      const entryCsrf = await api(entry, "POST", "/api/push/test", {
        cookie: entryCookie,
        headers: { origin: "https://evil.example" },
      });
      assert.equal(entryCsrf.status, 403);
      assert.equal(entryCsrf.body.error.code, "CSRF_REJECTED");

      // 404/405 行为保持不变
      const unknown = await api(base, "GET", "/api/definitely-not-a-route");
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.error.code, "NOT_FOUND");
      const wrongMethod = await api(base, "PUT", "/api/auth/me", { cookie: admin });
      assert.equal(wrongMethod.status, 404);
      const assetMethod = await api(base, "POST", "/gateway-assets/missing.css");
      assert.equal(assetMethod.status, 405);
      const entryPortalUnknown = await api(entry, "GET", "/portal-api/unknown", { cookie: entryCookie });
      assert.equal(entryPortalUnknown.status, 404);

      await gateway.close();
      gateway = undefined;
    }
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway 账号路由模块接线：/api/bootstrap 仍由模块处理", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-accounts-bootstrap-"));
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
    const base = gateway.url.replace(/\/$/, "");
    assert.ok(gateway.bootstrapToken, "bootstrapToken should exist");
    const health = await api(base, "GET", "/api/health");
    assert.equal(health.body.needsBootstrap, true);
    const boot = await api(base, "POST", "/api/bootstrap", {
      body: { token: gateway.bootstrapToken, username: "owner", password: "owner-pass" },
    });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.user.role, "owner");
    const cookie = cookieOf(boot.res);
    assert.match(cookie, /^hl_gw_session=/);
    const me = await api(base, "GET", "/api/auth/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.name, "owner");
    const healthAfter = await api(base, "GET", "/api/health");
    assert.equal(healthAfter.body.needsBootstrap, false);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
