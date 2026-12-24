import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function start(dir: string): Promise<RunningWebServer> {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "workspace"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    remoteBaseUrl: "https://203.0.113.10:2026",
  });
}

test("旧本地认证已移除：本地设备模式 loopback 自动为 owner，账号/密码/bootstrap/配对路由不存在", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-local-auth-"));
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");

    // loopback 自动作为本机 owner
    const me = await fetch(base + "/api/auth/me");
    assert.equal(me.status, 200);
    const meBody = await me.json() as { principal: { userId: string; role: string } };
    assert.equal(meBody.principal.userId, "local-owner");
    assert.equal(meBody.principal.role, "owner");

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

    // 不再生成旧配对链接字段
    const remote = await fetch(base + "/api/remote");
    assert.equal(remote.status, 200);
    const remoteBody = await remote.json() as Record<string, unknown>;
    assert.equal("pairingUrls" in remoteBody, false);
    assert.equal("expiresAt" in remoteBody, false);
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
