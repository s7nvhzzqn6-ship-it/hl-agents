import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

test("旧本地认证已移除：本地设备模式 loopback 自动为 owner，账号/密码/bootstrap/配对路由不存在", async () => {
  const host = await createTestHost({ provider: new FakeProvider([]) });
  const base = host.baseUrl;

  // loopback 自动作为本机 owner；本地匿名模式在 meta 中明确标记无 Gateway
  const me = await fetch(base + "/api/auth/me");
  assert.equal(me.status, 200);
  const meBody = await me.json() as { principal: { userId: string; role: string } };
  assert.equal(meBody.principal.userId, "local-owner");
  assert.equal(meBody.principal.role, "owner");
  const meta = await (await fetch(base + "/api/meta")).json() as { gatewayMode?: boolean };
  assert.equal(meta.gatewayMode, false);

  // 旧本地登录 / 改密 / 用户管理 / bootstrap 全部 404
  for (const [method, pathname] of [
    ["POST", "/api/auth/login"],
    ["POST", "/api/auth/change-password"],
    ["GET", "/api/auth/users"],
    ["POST", "/api/auth/users"],
    ["GET", "/auth?token=legacy"],
  ] as const) {
    const res = await fetch(base + pathname, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "x" }) } : {}),
    });
    assert.equal(res.status, 404, method + " " + pathname);
  }

  // 远程连接（frp）/ 局域网 / 个人微信旧接口一并移除
  for (const pathname of ["/api/remote", "/api/lan", "/api/wechat/status"]) {
    const removed = await fetch(base + pathname);
    assert.equal(removed.status, 404, pathname);
  }
});

test("Gateway 同源代理：归一本机/Vite Origin，仍拦截跨站 Origin", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-proxy-"));
  let gateway: RunningGateway | undefined;
  let host: TestHost | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "root", password: "rootpass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    host = await createTestHost({
      provider: new FakeProvider([]),
      extraServerOptions: { gatewayUrl: gwBase },
    });
    const base = host.baseUrl;
    const viteOrigin = "http://127.0.0.1:5173";

    // 登录经同源代理，Vite 开发态 Origin 归一后应通过 Gateway CSRF 校验
    const login = await fetch(base + "/gateway-api/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: viteOrigin },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.match(cookie, /^hl_gw_session=/);

    // 好友请求等非 GET 接口同样不应出现 CSRF_REJECTED
    const friendReq = await fetch(base + "/gateway-api/api/friends/requests", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: viteOrigin },
      body: JSON.stringify({ handle: "@nobody" }),
    });
    assert.notEqual(friendReq.status, 403);
    const friendBody = await friendReq.json() as { error?: { code?: string } };
    assert.notEqual(friendBody.error?.code, "CSRF_REJECTED");

    // GET 同源查询正常
    const me = await fetch(base + "/gateway-api/api/auth/me", { headers: { cookie } });
    assert.equal(me.status, 200);

    // 跨站 Origin 仍由 Host 代理层拒绝
    const cross = await fetch(base + "/gateway-api/api/friends/requests", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://evil.example" },
      body: JSON.stringify({ handle: "@nobody" }),
    });
    assert.equal(cross.status, 403);
    const crossBody = await cross.json() as { error?: { code?: string } };
    assert.equal(crossBody.error?.code, "FORBIDDEN");
  } finally {
    await host?.dispose();
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
