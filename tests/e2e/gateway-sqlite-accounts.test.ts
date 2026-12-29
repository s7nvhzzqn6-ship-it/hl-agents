import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
  return { status: res.status, body, res };
}

test("Gateway SQLite 存储（选项）：启动/ready/登录与新建用户/重开持久化", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-e2e-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  let restarted: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    assert.equal(gateway.storageMode, "sqlite");
    assert.equal(gateway.database?.healthCheck().ok, true);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), true);

    const ready = await api(base, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.ok, true);
    assert.equal(ready.body.checks.storage, "ok");

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);
    assert.match(adminCookie, /^hl_gw_session=/);

    const created = await api(base, "POST", "/api/auth/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const aliceId = created.body.user.id as string;

    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = cookieOf(aliceLogin.res);
    const me = await api(base, "GET", "/api/auth/me", { cookie: aliceCookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.id, aliceId);
    assert.equal(me.body.user.name, "alice");

    // 关闭并重开：用户与会话均来自 SQLite
    await gateway.close();
    gateway = undefined;
    restarted = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
      admin: { username: "admin", password: "admin-pass" },
    });
    const restartedBase = restarted.url.replace(/\/$/, "");
    const stillMe = await api(restartedBase, "GET", "/api/auth/me", { cookie: aliceCookie });
    assert.equal(stillMe.status, 200);
    assert.equal(stillMe.body.user.id, aliceId);
    const relogin = await api(restartedBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(relogin.status, 200);
    const readyAgain = await api(restartedBase, "GET", "/api/ready");
    assert.equal(readyAgain.status, 200);
    assert.equal(readyAgain.body.checks.storage, "ok");
  } finally {
    await gateway?.close().catch(() => undefined);
    await restarted?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway SQLite 存储（HL_GATEWAY_STORAGE=sqlite 环境变量）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-env-"));
  const previous = process.env.HL_GATEWAY_STORAGE;
  let gateway: RunningGateway | undefined;
  process.env.HL_GATEWAY_STORAGE = "sqlite";
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");
    assert.equal(gateway.storageMode, "sqlite");
    const ready = await api(base, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");
    const login = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(login.status, 200);
    const created = await api(base, "POST", "/api/auth/users", {
      cookie: cookieOf(login.res),
      body: { username: "bob", password: "bob-pass", role: "member" },
    });
    assert.equal(created.status, 201);
  } finally {
    if (previous === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previous;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
