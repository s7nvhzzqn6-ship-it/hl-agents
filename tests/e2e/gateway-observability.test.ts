import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(base: string, method: string, pathname: string, options: { cookie?: string; body?: unknown } = {}) {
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

test("Gateway 审计日志、运行指标、结构化访问日志与备份校验信息", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-observability-"));
  const logs: Array<Record<string, unknown>> = [];
  const gw = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    admin: { username: "admin", password: "admin-pass" },
    logger: (event) => logs.push(event),
  });
  try {
    const base = gw.url.replace(/\/$/, "");
    const login = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const adminCookie = cookieOf(login.res);
    assert.ok(login.res.headers.get("x-request-id"));
    const requestId = login.res.headers.get("x-request-id")!;
    assert.ok(logs.some((event) => event.event === "gateway.access" && event.requestId === requestId && event.scope === "main"));

    const created = await api(base, "POST", "/api/auth/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);

    // 邀请接受接口的路径段是 token，访问日志必须脱敏
    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    const aliceCookie = cookieOf(aliceLogin.res);
    const invite = await api(base, "POST", "/api/friend-invites", { cookie: aliceCookie, body: {} });
    assert.equal(invite.status, 201);
    const inviteToken = invite.body.invite.token as string;
    const accepted = await api(base, "POST", `/api/friend-invites/${inviteToken}/accept`, { cookie: adminCookie });
    assert.equal(accepted.status, 200);
    assert.ok(
      logs.every((event) => !JSON.stringify(event).includes(inviteToken)),
      "访问日志不应包含邀请 token",
    );
    assert.ok(
      logs.some(
        (event) =>
          event.event === "gateway.access" &&
          event.path === "/api/friend-invites/:token/accept",
      ),
    );

    const host = await api(base, "POST", "/api/hosts", {
      cookie: adminCookie,
      body: { id: "admin-pc", name: "管理员电脑", platform: "win32" },
    });
    assert.equal(host.status, 201);

    const audit = await api(base, "GET", "/api/admin/audit?limit=50", { cookie: adminCookie });
    assert.equal(audit.status, 200);
    const actions = audit.body.entries.map((entry: any) => entry.action);
    assert.ok(actions.includes("auth.login"));
    assert.ok(actions.includes("user.create"));
    assert.ok(actions.includes("host.register"));
    const createEntry = audit.body.entries.find((entry: any) => entry.action === "user.create");
    assert.equal(createEntry.targetId, created.body.user.id);
    assert.ok(audit.body.entries.every((entry: any) => !("password" in (entry.detail ?? {}))));

    const metrics = await api(base, "GET", "/api/admin/metrics", { cookie: adminCookie });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.body.hosts.total, 1);
    assert.equal(metrics.body.tunnel.connectedHosts, 0);
    assert.equal(metrics.body.connections.userSse, 0);
    assert.deepEqual(metrics.body.connections.userSseByUser, {});
    assert.ok(metrics.body.memory.rssBytes > 0);
    assert.ok(metrics.body.auditEntries >= 3);

    // 打开 alice 的用户事件流：指标按用户统计订阅数，关闭后清理
    const sseController = new AbortController();
    const sseRes = await fetch(base + "/api/events", {
      headers: { cookie: aliceCookie },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    await sseReader.read(); // 读取 ": connected" 首包，确保订阅已建立
    const withSse = await api(base, "GET", "/api/admin/metrics", { cookie: adminCookie });
    assert.equal(withSse.body.connections.userSse, 1);
    assert.equal(withSse.body.connections.userSseByUser[created.body.user.id], 1);
    sseController.abort();
    await sseReader.cancel().catch(() => undefined);
    let cleared = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const after = await api(base, "GET", "/api/admin/metrics", { cookie: adminCookie });
      if (
        after.body.connections.userSse === 0 &&
        Object.keys(after.body.connections.userSseByUser).length === 0
      ) {
        cleared = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(cleared, true, "关闭 SSE 后 userSseByUser 应清空");

    const backup = await api(base, "POST", "/api/admin/backup", { cookie: adminCookie });
    assert.equal(backup.status, 201);
    assert.ok(Array.isArray(backup.body.backup.entries));
    assert.ok(backup.body.backup.entries.length > 0);
    assert.match(backup.body.backup.entries[0].sha256, /^[0-9a-f]{64}$/);
    assert.ok(backup.body.backup.entries[0].size > 0);
  } finally {
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});
