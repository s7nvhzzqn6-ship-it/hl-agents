import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function start(dir: string) {
  const workspace = path.join(dir, "workspace");
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace, maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
}

test("登录闭环：环境变量 owner → login → me → change-password → 旧 cookie 失效", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-login-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "admin";
  process.env.HL_ADMIN_PASSWORD = "s3cret-pass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");

    // 1) 错误密码 → 401
    let res = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    });
    assert.equal(res.status, 401);

    // 2) 正确密码 → 200 + set-cookie
    res = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "s3cret-pass" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { user: { name: string; role: string }; expiresAt: number };
    assert.equal(body.user.name, "admin");
    assert.equal(body.user.role, "owner");
    const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("hl_session="));

    // 3) me → 当前用户
    res = await fetch(base + "/api/auth/me", { headers: { cookie } });
    assert.equal(res.status, 200);
    const me = await res.json() as { principal: { kind: string; role: string } };
    assert.equal(me.principal.kind, "user");
    assert.equal(me.principal.role, "owner");

    // 4) 无 cookie 访问 me → 401
    res = await fetch(base + "/api/auth/me");
    assert.equal(res.status, 401);

    // 5) 改密码 → 旧 cookie 失效（Session 被轮换）
    res = await fetch(base + "/api/auth/change-password", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ oldPassword: "s3cret-pass", newPassword: "new-pass" }),
    });
    assert.equal(res.status, 200);
    res = await fetch(base + "/api/auth/me", { headers: { cookie } });
    assert.equal(res.status, 401);

    // 6) 新密码可登录
    res = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "new-pass" }),
    });
    assert.equal(res.status, 200);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("角色权限：owner 可创建用户，viewer 管理端点被拒", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-login-role-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const login = async (u: string, p: string) => {
      const r = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: u, password: p }),
      });
      return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
    };
    const owner = await login("root", "rootpass");
    assert.equal(owner.status, 200);
    // owner 创建 viewer
    let res = await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie: owner.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "viewer1", password: "vp", role: "viewer" }),
    });
    assert.equal(res.status, 201);
    // viewer 登录
    const viewer = await login("viewer1", "vp");
    assert.equal(viewer.status, 200);
    // viewer 访问用户管理 → 403
    res = await fetch(base + "/api/auth/users", { headers: { cookie: viewer.cookie } });
    assert.equal(res.status, 403);
    // 无 cookie → 401
    res = await fetch(base + "/api/auth/users");
    assert.equal(res.status, 401);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTPS 云端地址：Session cookie 带 Secure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-login-secure-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "admin";
  process.env.HL_ADMIN_PASSWORD = "s3cret-pass";
  let server: RunningWebServer | undefined;
  try {
    server = await startWebServer({
      config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "workspace"), maxSteps: 4, maxToolCalls: 4, configPath: null },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      remoteBaseUrl: "https://203.0.113.10:2026",
    });
    const base = server.url.replace(/\/$/, "");
    const res = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "s3cret-pass" }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /hl_session=/);
    assert.match(setCookie, /; Secure/);
    // 清理 cookie 也带 Secure，避免 HTTPS 浏览器残留旧会话
    const logout = await fetch(base + "/api/auth/logout", {
      method: "POST",
      headers: { cookie: setCookie.split(";")[0] ?? "" },
    });
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0; Secure/);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("bootstrap 兼容：无环境变量时原 bootstrap URL 仍能设置 cookie", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-login-boot-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  delete process.env.HL_ADMIN_USER;
  delete process.env.HL_ADMIN_PASSWORD;
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const res = await fetch(server.bootstrapUrl, { redirect: "manual" });
    assert.equal(res.status, 302);
    const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("hl_web="));
    // 该 cookie 仍能访问原有 API
    const health = await fetch(server.url.replace(/\/$/, "") + "/api/bots", { headers: { cookie } });
    assert.equal(health.status, 200);
  } finally {
    if (prevUser !== undefined) process.env.HL_ADMIN_USER = prevUser;
    if (prevPass !== undefined) process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
