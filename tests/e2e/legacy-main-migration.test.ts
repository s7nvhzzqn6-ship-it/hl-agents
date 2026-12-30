import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";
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

test("账号模式：旧无主 main 自动归属 Gateway owner，只保留一个主 Bot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-legacy-main-"));
  let localHost: TestHost | undefined;
  let gateway: RunningGateway | undefined;
  let host: TestHost | undefined;
  try {
    // 1) 单用户本地模式先产生不带 owner 的旧 main
    localHost = await createTestHost({
      workspace: path.join(dir, "workspace"),
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
    });
    await localHost.close();
    localHost = undefined;

    // 2) 同一数据目录切到 Gateway 统一账号
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    host = await createTestHost({
      workspace: path.join(dir, "workspace"),
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      extraServerOptions: { gatewayUrl: gwBase },
    });
    const base = host.baseUrl;

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminId = adminLogin.body.user.id as string;
    const adminCookie = cookieOf(adminLogin.res);

    const ownerBots = await api(base, "GET", "/api/bots", { cookie: adminCookie });
    assert.equal(ownerBots.status, 200);
    assert.equal(ownerBots.body.length, 1, "owner 只应看到一个主 Bot");
    assert.equal(ownerBots.body[0].id, "main");
    assert.equal(ownerBots.body[0].primary, true);
    // 旧 main 已补上 ownerUserId
    const legacyDef = JSON.parse(
      await readFile(path.join(dir, "bots", "main", "bot.json"), "utf8"),
    ) as { ownerUserId?: string };
    assert.equal(legacyDef.ownerUserId, adminId);

    // 普通成员仍只看到自己的 per-user 主 Bot，看不到旧 main
    const gwAdminCookie = cookieOf(
      (await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "admin", password: "admin-pass" },
      })).res,
    );
    await createGatewayUser(gwBase, gwAdminCookie, "alice", "alice-pass", "member");
    const aliceGatewayCookie = cookieOf(
      (await api(gwBase, "POST", "/api/auth/login", {
        body: { username: "alice", password: "alice-pass" },
      })).res,
    );
    const gwHosts = await api(gwBase, "GET", "/api/hosts", { cookie: gwAdminCookie });
    const gwHostId = gwHosts.body.hosts[0].id as string;
    const invite = await api(gwBase, "POST", `/api/hosts/${gwHostId}/invites`, {
      cookie: gwAdminCookie,
      body: { role: "member" },
    });
    await api(gwBase, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
      cookie: aliceGatewayCookie,
    });
    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceBots = await api(base, "GET", "/api/bots", { cookie: cookieOf(aliceLogin.res) });
    assert.equal(aliceBots.status, 200);
    assert.equal(aliceBots.body.length, 1);
    assert.ok(String(aliceBots.body[0].id).startsWith("main-"));
    assert.equal(aliceBots.body[0].primary, true);
    assert.ok(!aliceBots.body.some((bot: { id: string }) => bot.id === "main"));
  } finally {
    await host?.dispose();
    await localHost?.dispose();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("账号模式：owner 已有 main-<hash> 时不再把旧无主 main 当作独立 Bot 列出", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-legacy-main-owned-"));
  let localHost: TestHost | undefined;
  let gateway: RunningGateway | undefined;
  let host: TestHost | undefined;
  try {
    localHost = await createTestHost({
      workspace: path.join(dir, "workspace"),
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
    });
    await localHost.close();
    localHost = undefined;

    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    host = await createTestHost({
      workspace: path.join(dir, "workspace"),
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      extraServerOptions: { gatewayUrl: gwBase },
    });
    const base = host.baseUrl;

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const adminId = adminLogin.body.user.id as string;
    const adminCookie = cookieOf(adminLogin.res);
    const expectedMain = "main-" + adminId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();

    // 先给 owner 建好 per-user 主 Bot（模拟之前已自动创建过）
    const created = await api(base, "POST", "/api/bots", {
      cookie: adminCookie,
      body: { id: expectedMain, name: "hl", alias: "main" },
    });
    assert.equal(created.status, 201);

    const ownerBots = await api(base, "GET", "/api/bots", { cookie: adminCookie });
    assert.equal(ownerBots.status, 200);
    assert.equal(ownerBots.body.length, 1, "旧无主 main 不应再作为独立 Bot 列出");
    assert.equal(ownerBots.body[0].id, expectedMain);
    assert.equal(ownerBots.body[0].primary, true);
    assert.ok(!ownerBots.body.some((bot: { id: string }) => bot.id === "main"));
  } finally {
    await host?.dispose();
    await localHost?.dispose();
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
