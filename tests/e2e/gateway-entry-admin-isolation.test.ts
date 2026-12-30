import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; res: Response }> {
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

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 10000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout");
}

test("全局 admin 在 2026 入口不会自动进入其他用户的唯一在线电脑", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-admin-entry-isolation-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl!.replace(/\/$/, "");

    const adminGw = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminGw.status, 200);
    const adminGwCookie = cookieOf(adminGw.res);
    const alice = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminGwCookie,
      body: { username: "haoqihan", password: "alice-pass", role: "member" },
    });
    assert.equal(alice.status, 201);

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
      dataDir: path.join(dir, "alice-host-data"),
      botsDir: path.join(dir, "alice-host-bots"),
      skillsDir: path.join(dir, "alice-host-skills"),
      port: 0,
      gatewayUrl: gwBase,
    });
    const hostLogin = await api(host.url.replace(/\/$/, ""), "POST", "/api/auth/login", {
      body: { username: "haoqihan", password: "alice-pass" },
    });
    assert.equal(hostLogin.status, 200);
    const aliceHost = await waitFor(async () => {
      const list = await api(gwBase, "GET", "/api/admin/hosts", { cookie: adminGwCookie });
      return (list.body?.hosts ?? []).find(
        (item: any) => item.ownerUserId === alice.body.user.id && item.status === "online",
      );
    });
    assert.ok(aliceHost?.id);

    // 全局 admin 登录 2026：不应因为“唯一在线主机”是别人的就自动进入。
    const adminEntry = await api(entry, "POST", "/portal-api/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminEntry.status, 200);
    const adminEntryCookie = cookieOf(adminEntry.res);
    assert.equal(adminEntry.body.selectedHostId, null);
    assert.equal(adminEntry.body.online, false);
    const onlineAliceHost = adminEntry.body.hosts.find(
      (item: any) => item.id === aliceHost.id,
    );
    assert.equal(onlineAliceHost?.online, true);
    assert.equal(onlineAliceHost?.isHome, false);

    const state = await api(entry, "GET", "/portal-api/state", { cookie: adminEntryCookie });
    assert.equal(state.status, 200);
    assert.equal(state.body.selectedHostId, null);
    assert.equal(state.body.online, false);

    const blocked = await api(entry, "GET", "/api/bots", { cookie: adminEntryCookie });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "NEED_HOST_SELECTION");

    // 显式选择该电脑后才允许进入，并记录审计。
    const selected = await api(entry, "POST", "/portal-api/select-host", {
      cookie: adminEntryCookie,
      body: { hostId: aliceHost.id },
    });
    assert.equal(selected.status, 200);
    assert.equal(selected.body.selectedHostId, aliceHost.id);
    const selectedEntryCookie = cookieOf(selected.res);
    const bots = await api(entry, "GET", "/api/bots", {
      cookie: `${adminEntryCookie}; ${selectedEntryCookie}`,
    });
    assert.equal(bots.status, 200);
    const audit = await api(gwBase, "GET", "/api/admin/audit?action=host.admin_enter", {
      cookie: adminGwCookie,
    });
    assert.ok(
      (audit.body.entries ?? []).some(
        (item: any) => item.targetId === aliceHost.id && item.detail?.via === "portal",
      ),
    );
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
