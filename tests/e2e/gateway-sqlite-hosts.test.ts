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

async function login(base: string, name: string) {
  const res = await api(base, "POST", "/api/auth/login", {
    body: { username: name, password: `${name}-pass` },
  });
  assert.equal(res.status, 200, `login failed for ${name}: ${res.text}`);
  return cookieOf(res.res);
}

test("Gateway SQLite hosts：旧 JSON 导入、注册/邀请/心跳/存在态跨重启持久化", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-hosts-e2e-"));
  const dataDir = path.join(dir, "gateway");
  const logs: Array<Record<string, unknown>> = [];
  let gateway: RunningGateway | undefined;
  try {
    // 阶段一：JSON 模式生成旧版 users.json / gateway-hosts.json
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "owner", password: "owner-pass" },
      logger: (event) => logs.push(event),
    });
    assert.equal(gateway.storageMode, "json");
    const jsonBase = gateway.url.replace(/\/$/, "");
    const jsonReady = await api(jsonBase, "GET", "/api/ready");
    assert.equal(jsonReady.status, 200);
    assert.equal(jsonReady.body.checks.storage, "ok");

    const ownerLogin = await api(jsonBase, "POST", "/api/auth/login", {
      body: { username: "owner", password: "owner-pass" },
    });
    assert.equal(ownerLogin.status, 200);
    const owner = cookieOf(ownerLogin.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(jsonBase, "POST", "/api/auth/users", {
        cookie: owner,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const jsonAlice = await login(jsonBase, "alice");
    const jsonBob = await login(jsonBase, "bob");
    const aliceId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: jsonAlice })).body.user.id;
    const bobId = (await api(jsonBase, "GET", "/api/auth/me", { cookie: jsonBob })).body.user.id;

    const reg = await api(jsonBase, "POST", "/api/hosts", {
      cookie: jsonAlice,
      body: { id: "legacy-pc", name: "Legacy PC", platform: "win32", version: "1.0" },
    });
    assert.equal(reg.status, 201);
    const legacySecret = reg.body.hostSecret as string;
    const invite = await api(jsonBase, "POST", "/api/hosts/legacy-pc/invites", {
      cookie: jsonAlice,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const joined = await api(
      jsonBase,
      "POST",
      `/api/host-invites/${invite.body.invite.token}/accept`,
      { cookie: jsonBob },
    );
    assert.equal(joined.status, 200);
    assert.equal(joined.body.host.role, "member");
    assert.equal(joined.body.host.isHome, true);

    const hb = await api(jsonBase, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "legacy-pc", "x-host-secret": legacySecret },
      body: {
        bots: [{ id: "main", name: "Legacy Bot", primary: true }],
        endpoint: "https://legacy.example",
      },
    });
    assert.equal(hb.status, 200);
    assert.equal(hb.body.host.endpoint, "https://legacy.example");
    const jsonHosts = await api(jsonBase, "GET", "/api/hosts", { cookie: jsonAlice });
    assert.equal(jsonHosts.body.homeHostId, "legacy-pc");
    assert.deepEqual(jsonHosts.body.hosts[0].bots, [
      { id: "main", name: "Legacy Bot", primary: true },
    ]);

    await gateway.close();
    gateway = undefined;

    // 阶段二：SQLite 模式启动，自动导入旧 JSON 账号与主机，并继续运行时操作
    gateway = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
      logger: (event) => logs.push(event),
    });
    assert.equal(gateway.storageMode, "sqlite");
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), true);
    const sqliteBase = gateway.url.replace(/\/$/, "");
    const sqliteReady = await api(sqliteBase, "GET", "/api/ready");
    assert.equal(sqliteReady.status, 200);
    assert.equal(sqliteReady.body.checks.storage, "ok");
    assert.ok(
      logs.some((event) => event.event === "gateway.storage.legacy_hosts_imported"),
      "expected legacy hosts import log",
    );

    const sqliteAlice = await login(sqliteBase, "alice");
    const sqliteBob = await login(sqliteBase, "bob");
    assert.equal(
      (await api(sqliteBase, "GET", "/api/auth/me", { cookie: sqliteAlice })).body.user.id,
      aliceId,
    );
    assert.equal(
      (await api(sqliteBase, "GET", "/api/auth/me", { cookie: sqliteBob })).body.user.id,
      bobId,
    );

    const aliceHosts = await api(sqliteBase, "GET", "/api/hosts", { cookie: sqliteAlice });
    assert.equal(aliceHosts.status, 200);
    assert.equal(aliceHosts.body.homeHostId, "legacy-pc");
    const legacyView = aliceHosts.body.hosts.find((host: any) => host.id === "legacy-pc");
    assert.ok(legacyView, "legacy host should be imported");
    assert.equal(legacyView.name, "Legacy PC");
    assert.equal(legacyView.platform, "win32");
    assert.equal(legacyView.version, "1.0");
    assert.equal(legacyView.endpoint, "https://legacy.example");
    assert.equal(legacyView.isHome, true);
    assert.deepEqual(legacyView.bots, [{ id: "main", name: "Legacy Bot", primary: true }]);

    const bobHosts = await api(sqliteBase, "GET", "/api/hosts", { cookie: sqliteBob });
    const bobLegacy = bobHosts.body.hosts.find((host: any) => host.id === "legacy-pc");
    assert.equal(bobLegacy.role, "member");
    assert.equal(bobHosts.body.homeHostId, "legacy-pc");

    // 旧凭证继续可用，旧邀请状态保留
    const hbAgain = await api(sqliteBase, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "legacy-pc", "x-host-secret": legacySecret },
      body: {
        bots: [{ id: "main", name: "Updated Bot" }],
        endpoint: "https://updated.example",
      },
    });
    assert.equal(hbAgain.status, 200);
    const invites = await api(sqliteBase, "GET", "/api/hosts/legacy-pc/invites", {
      cookie: sqliteAlice,
    });
    assert.equal(invites.status, 200);
    assert.equal(invites.body.invites.length, 1);
    assert.equal(invites.body.invites[0].status, "used");

    // SQLite 运行时下的 owner/member 流程
    const reg2 = await api(sqliteBase, "POST", "/api/hosts", {
      cookie: sqliteAlice,
      body: { id: "sqlite-pc", name: "SQLite PC", platform: "linux", version: "2.0" },
    });
    assert.equal(reg2.status, 201);
    const sqliteSecret2 = reg2.body.hostSecret as string;
    const setHome = await api(sqliteBase, "POST", "/api/hosts/sqlite-pc/home", {
      cookie: sqliteAlice,
    });
    assert.equal(setHome.status, 200);
    assert.equal(setHome.body.homeHostId, "sqlite-pc");
    assert.equal(setHome.body.host.isHome, true);

    const forbidden = await api(sqliteBase, "GET", "/api/hosts/sqlite-pc", { cookie: sqliteBob });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "FORBIDDEN");

    const invite2 = await api(sqliteBase, "POST", "/api/hosts/sqlite-pc/invites", {
      cookie: sqliteAlice,
      body: { role: "viewer" },
    });
    assert.equal(invite2.status, 201);
    const joined2 = await api(
      sqliteBase,
      "POST",
      `/api/host-invites/${invite2.body.invite.token}/accept`,
      { cookie: sqliteBob },
    );
    assert.equal(joined2.status, 200);
    assert.equal(joined2.body.host.role, "viewer");
    assert.equal(joined2.body.host.isHome, false);
    const bobView = await api(sqliteBase, "GET", "/api/hosts/sqlite-pc", { cookie: sqliteBob });
    assert.equal(bobView.status, 200);
    assert.equal(bobView.body.host.role, "viewer");
    const bobInviteDenied = await api(sqliteBase, "POST", "/api/hosts/sqlite-pc/invites", {
      cookie: sqliteBob,
      body: { role: "viewer" },
    });
    assert.equal(bobInviteDenied.status, 403);

    // 心跳/在线状态写入 SQLite 运行时
    await gateway.hosts.setPresence("legacy-pc", false);
    assert.equal(
      gateway.hosts.adminList().find((host) => host.id === "legacy-pc")?.status,
      "offline",
    );
    await gateway.hosts.heartbeat(
      "sqlite-pc",
      sqliteSecret2,
      [{ id: "bot2", name: "SQLite Bot" }],
      "https://sqlite.example",
    );
    await gateway.hosts.setPresence("sqlite-pc", true);
    assert.equal(
      gateway.hosts.adminList().find((host) => host.id === "sqlite-pc")?.status,
      "online",
    );

    await gateway.close();
    gateway = undefined;

    // 阶段三：SQLite 重启后主机、成员、主电脑、Bot 摘要、凭证与在线态持久化
    gateway = await startGateway({ dataDir, port: 0, storageMode: "sqlite" });
    assert.equal(gateway.storageMode, "sqlite");
    const restartBase = gateway.url.replace(/\/$/, "");
    const restartReady = await api(restartBase, "GET", "/api/ready");
    assert.equal(restartReady.status, 200);
    assert.equal(restartReady.body.checks.storage, "ok");

    const aliceRestart = await login(restartBase, "alice");
    const bobRestart = await login(restartBase, "bob");
    const hostsRestart = await api(restartBase, "GET", "/api/hosts", { cookie: aliceRestart });
    assert.equal(hostsRestart.status, 200);
    assert.equal(hostsRestart.body.homeHostId, "sqlite-pc");
    const legacyRestart = hostsRestart.body.hosts.find((host: any) => host.id === "legacy-pc");
    assert.equal(legacyRestart.endpoint, "https://updated.example");
    assert.deepEqual(legacyRestart.bots, [{ id: "main", name: "Updated Bot" }]);
    const sqlitePcRestart = hostsRestart.body.hosts.find((host: any) => host.id === "sqlite-pc");
    assert.equal(sqlitePcRestart.isHome, true);
    assert.deepEqual(sqlitePcRestart.bots, [{ id: "bot2", name: "SQLite Bot" }]);

    const bobHostsRestart = await api(restartBase, "GET", "/api/hosts", { cookie: bobRestart });
    assert.ok(
      bobHostsRestart.body.hosts.some(
        (host: any) => host.id === "legacy-pc" && host.role === "member",
      ),
    );
    assert.ok(
      bobHostsRestart.body.hosts.some(
        (host: any) => host.id === "sqlite-pc" && host.role === "viewer",
      ),
    );
    assert.equal(bobHostsRestart.body.homeHostId, "legacy-pc");

    const secretStillValid = await api(restartBase, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "sqlite-pc", "x-host-secret": sqliteSecret2 },
      body: {},
    });
    assert.equal(secretStillValid.status, 200);
    assert.equal(
      gateway.hosts.adminList().find((host) => host.id === "sqlite-pc")?.status,
      "online",
    );
    assert.equal(
      gateway.hosts.adminList().find((host) => host.id === "legacy-pc")?.status,
      "offline",
    );
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway JSON 默认模式主机行为保持正常（不创建 SQLite）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-json-hosts-e2e-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "owner", password: "owner-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    const base = gateway.url.replace(/\/$/, "");
    const ready = await api(base, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");

    const owner = await login(base, "owner");
    const reg = await api(base, "POST", "/api/hosts", {
      cookie: owner,
      body: { id: "json-pc", name: "JSON PC", platform: "darwin" },
    });
    assert.equal(reg.status, 201);
    const secret = reg.body.hostSecret as string;
    const hb = await api(base, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "json-pc", "x-host-secret": secret },
      body: { bots: [{ id: "main", name: "JSON Bot" }] },
    });
    assert.equal(hb.status, 200);
    const hosts = await api(base, "GET", "/api/hosts", { cookie: owner });
    assert.equal(hosts.body.homeHostId, "json-pc");
    assert.deepEqual(hosts.body.hosts[0].bots, [{ id: "main", name: "JSON Bot" }]);
    assert.equal(existsSync(path.join(dataDir, "gateway-hosts.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    await gateway.close();
    gateway = undefined;
    gateway = await startGateway({ dataDir, port: 0 });
    const restartBase = gateway.url.replace(/\/$/, "");
    const ownerAgain = await login(restartBase, "owner");
    const restartHosts = await api(restartBase, "GET", "/api/hosts", { cookie: ownerAgain });
    assert.equal(restartHosts.body.homeHostId, "json-pc");
    assert.equal(restartHosts.body.hosts[0].name, "JSON PC");
    assert.deepEqual(restartHosts.body.hosts[0].bots, [{ id: "main", name: "JSON Bot" }]);
    const hbAgain = await api(restartBase, "POST", "/api/host/heartbeat", {
      headers: { "x-host-id": "json-pc", "x-host-secret": secret },
      body: {},
    });
    assert.equal(hbAgain.status, 200);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
