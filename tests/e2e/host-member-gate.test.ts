import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createGatewayUser } from "../fixtures/gateway-auth.ts";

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
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

test("账号模式：本机 Host 登录只允许这台电脑的成员（owner + 受邀成员）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-host-member-gate-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const gwAdminCookie = cookieOf(
      (await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "admin", password: "admin-pass" },
      })).res,
    );
    await createGatewayUser(gwBase, gwAdminCookie, "alice", "alice-pass", "member");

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
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      gatewayUrl: gwBase,
    });
    const base = host.url.replace(/\/$/, "");

    // owner 登录本机 Host：成功并自动绑定 Host
    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieOf(adminLogin.res);
    assert.equal((await api(base, "GET", "/api/bots", { cookie: adminCookie })).status, 200);

    // 非成员 alice 在本机 Host 登录：403 NOT_HOST_MEMBER
    const aliceHostLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceHostLogin.status, 403);
    assert.equal(aliceHostLogin.body.error.code, "NOT_HOST_MEMBER");

    // 非成员即使拿着 Gateway 会话 cookie 直接访问 Host 也被拒绝
    const aliceGwCookie = cookieOf(
      (await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      })).res,
    );
    const denied = await api(base, "GET", "/api/bots", { cookie: aliceGwCookie });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, "NOT_HOST_MEMBER");

    // admin 邀请 alice 成为这台 Host 的成员后，alice 可以登录本机 Host
    const hosts = await api(gwBase, "GET", "/api/hosts", { cookie: gwAdminCookie });
    assert.equal(hosts.status, 200);
    const hostId = hosts.body.hosts[0].id as string;
    const invite = await api(gwBase, "POST", `/api/hosts/${hostId}/invites`, {
      cookie: gwAdminCookie,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const accepted = await api(gwBase, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
      cookie: aliceGwCookie,
    });
    assert.equal(accepted.status, 200);

    const aliceLoginAfterInvite = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLoginAfterInvite.status, 200);
    const aliceCookie = cookieOf(aliceLoginAfterInvite.res);
    const aliceBots = await api(base, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(aliceBots.status, 200);
  } finally {
    await host?.close();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
