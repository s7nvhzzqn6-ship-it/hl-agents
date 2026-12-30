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

test("Gateway admin routes wired: metrics/traffic/backups/backup/audit, CSRF and admin RBAC", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-admin-wired-"));
  const dataDir = path.join(dir, "gateway");
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200, adminLogin.text);
    const admin = cookieOf(adminLogin.res);
    const adminId = adminLogin.body.user.id as string;

    // 普通成员（403）与未登录（401）行为
    const created = await api(base, "POST", "/api/auth/users", {
      cookie: admin,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    const aliceLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceLogin.status, 200);
    const alice = cookieOf(aliceLogin.res);

    const host = await api(base, "POST", "/api/hosts", {
      cookie: admin,
      body: { id: "admin-pc", name: "Admin PC", platform: "win32" },
    });
    assert.equal(host.status, 201);

    for (const pathname of [
      "/api/admin/metrics",
      "/api/admin/traffic",
      "/api/admin/backups",
      "/api/admin/audit",
    ]) {
      const anonymous = await api(base, "GET", pathname);
      assert.equal(anonymous.status, 401, `${pathname} should require login`);
      const member = await api(base, "GET", pathname, { cookie: alice });
      assert.equal(member.status, 403, `${pathname} should require admin`);
    }

    // metrics：完整保留原运行指标形状（含 transport 嵌套 P2P/relay）
    const metrics = await api(base, "GET", "/api/admin/metrics", { cookie: admin });
    assert.equal(metrics.status, 200, metrics.text);
    assert.equal(metrics.body.ok, true);
    assert.equal(metrics.body.service, "hl-gateway");
    assert.equal(metrics.body.version, gateway.version);
    assert.equal(typeof metrics.body.uptimeSeconds, "number");
    assert.equal(metrics.body.node, process.version);
    assert.ok(metrics.body.memory.rssBytes > 0);
    assert.equal(typeof metrics.body.memory.heapUsedBytes, "number");
    assert.equal(typeof metrics.body.memory.heapTotalBytes, "number");
    assert.equal(typeof metrics.body.memory.externalBytes, "number");
    assert.deepEqual(metrics.body.hosts, { total: 1, online: 0 });
    assert.equal(typeof metrics.body.connections.userSse, "number");
    assert.equal(metrics.body.connections.userSse, 0);
    assert.deepEqual(metrics.body.connections.userSseByUser, {});
    assert.equal(metrics.body.connections.hostSse, 0);
    assert.equal(typeof metrics.body.tunnel.connectedHosts, "number");
    assert.equal(typeof metrics.body.tunnel.pendingRequests, "number");
    assert.equal(typeof metrics.body.tunnel.pendingWebSockets, "number");
    assert.equal(typeof metrics.body.tunnel.traffic.totalBytes, "number");
    assert.equal(metrics.body.transport.v2, false);
    assert.equal(metrics.body.transport.p2p.enabled, false);
    assert.equal(metrics.body.transport.p2p.signaling, null);
    assert.ok(metrics.body.transport.p2p.config.stunServerCount >= 1);
    assert.equal(metrics.body.transport.p2p.config.turnServerCount, 0);
    assert.equal(metrics.body.transport.p2p.config.turnConfigured, false);
    assert.equal(metrics.body.transport.p2p.config.turnOnly, false);
    assert.equal(typeof metrics.body.transport.p2p.config.connectTimeoutMs, "number");
    assert.equal(typeof metrics.body.transport.relay, "object");
    assert.equal(typeof metrics.body.auditEntries, "number");
    assert.ok(metrics.body.auditEntries >= 2);
    assert.equal(typeof metrics.body.backups, "number");
    assert.ok(metrics.body.backups >= 1);
    assert.equal(typeof metrics.body.timestamp, "number");
    assert.equal(metrics.body.traffic, undefined);

    // traffic 独立端点
    const traffic = await api(base, "GET", "/api/admin/traffic", { cookie: admin });
    assert.equal(traffic.status, 200, traffic.text);
    assert.equal(typeof traffic.body.traffic.day, "string");
    assert.equal(typeof traffic.body.traffic.totalBytes, "number");
    assert.equal(typeof traffic.body.traffic.exceeded, "boolean");

    // backups 列表
    const backupsBefore = await api(base, "GET", "/api/admin/backups", { cookie: admin });
    assert.equal(backupsBefore.status, 200, backupsBefore.text);
    assert.ok(Array.isArray(backupsBefore.body.backups));
    assert.ok(backupsBefore.body.backups.length >= 1);
    assert.ok(backupsBefore.body.backups.some((entry: any) => entry.reason === "startup"));

    // 手动备份：CSRF 先于鉴权/备份动作
    const csrf = await api(base, "POST", "/api/admin/backup", {
      cookie: admin,
      headers: { origin: "https://evil.example" },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error.code, "CSRF_REJECTED");
    const csrfAnonymous = await api(base, "POST", "/api/admin/backup", {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(csrfAnonymous.status, 403);
    assert.equal(csrfAnonymous.body.error.code, "CSRF_REJECTED");

    const backup = await api(base, "POST", "/api/admin/backup", {
      cookie: admin,
      headers: { origin: base },
    });
    assert.equal(backup.status, 201, backup.text);
    assert.equal(backup.body.backup.reason, "manual");
    assert.ok(typeof backup.body.backup.id === "string" && backup.body.backup.id.length > 0);
    assert.ok(Array.isArray(backup.body.backup.entries));

    const backupId = backup.body.backup.id as string;
    const backupsAfter = await api(base, "GET", "/api/admin/backups", { cookie: admin });
    assert.equal(backupsAfter.status, 200);
    assert.ok(backupsAfter.body.backups.some((entry: any) => entry.id === backupId));

    // 审计记录：手动备份写入 admin.backup_create，并支持 action/actorUserId/targetId/limit 过滤
    const auditAll = await api(base, "GET", "/api/admin/audit?limit=50", { cookie: admin });
    assert.equal(auditAll.status, 200, auditAll.text);
    assert.ok(Array.isArray(auditAll.body.entries));
    const backupAudit = auditAll.body.entries.find(
      (entry: any) => entry.action === "admin.backup_create" && entry.targetId === backupId,
    );
    assert.ok(backupAudit, "expected admin.backup_create audit entry");
    assert.equal(backupAudit.actorUserId, adminId);
    assert.equal(backupAudit.actorName, "admin");
    assert.equal(backupAudit.targetType, "backup");
    assert.deepEqual(backupAudit.detail, { reason: "manual" });

    const filtered = await api(
      base,
      "GET",
      `/api/admin/audit?action=admin.backup_create&actorUserId=${encodeURIComponent(adminId)}&targetId=${encodeURIComponent(backupId)}&limit=1`,
      { cookie: admin },
    );
    assert.equal(filtered.status, 200, filtered.text);
    assert.equal(filtered.body.entries.length, 1);
    assert.equal(filtered.body.entries[0].id, backupAudit.id);

    const limited = await api(base, "GET", "/api/admin/audit?limit=1", { cookie: admin });
    assert.equal(limited.status, 200);
    assert.equal(limited.body.entries.length, 1);
    assert.equal(limited.body.entries[0].id, backupAudit.id);

    const fallbackLimit = await api(base, "GET", "/api/admin/audit?limit=not-a-number", {
      cookie: admin,
    });
    assert.equal(fallbackLimit.status, 200);
    assert.ok(fallbackLimit.body.entries.length >= 1);
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
