import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function cookieJar(res: Response, jar = new Map<string, string>()): Map<string, string> {
  const rawList =
    typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (res.headers as { getSetCookie: () => string[] }).getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const raw of rawList) {
    if (!raw) continue;
    const [pair] = raw.split(";");
    const index = pair?.indexOf("=") ?? -1;
    if (!pair || index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (!value || /max-age=0/i.test(raw)) jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}

function jarHeader(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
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

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout" + (lastError ? ": " + String(lastError) : ""));
}

async function startHost(
  dir: string,
  gateway: { url: string; hostId: string; hostSecret: string },
): Promise<RunningWebServer> {
  return startWebServer({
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
    gatewayUrl: gateway.url,
    gateway: {
      url: gateway.url,
      hostId: gateway.hostId,
      hostSecret: gateway.hostSecret,
    },
  });
}

test("2026 用户入口：选中的非主电脑离线时不会回退到主电脑执行操作", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-remote-client-"));
  let gateway: RunningGateway | undefined;
  let hostA: RunningWebServer | undefined;
  let hostB: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      entryPort: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const entry = gateway.entryUrl?.replace(/\/$/, "") ?? "";
    assert.ok(entry, "entryUrl should exist");

    const gwLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gwLogin.status, 200);
    const adminGwCookie = cookieJar(gwLogin.res);

    const hostSecrets: Record<string, string> = {};
    for (const [id, name] of [["pc-a", "电脑A"], ["pc-b", "电脑B"]] as const) {
      const registered = await api(gwBase, "POST", "/api/hosts", {
        cookie: jarHeader(adminGwCookie),
        body: { id, name, platform: "win32" },
      });
      assert.equal(registered.status, 201);
      hostSecrets[id] = registered.body.hostSecret as string;
    }

    hostA = await startHost(path.join(dir, "host-a"), {
      url: gwBase,
      hostId: "pc-a",
      hostSecret: hostSecrets["pc-a"]!,
    });
    hostB = await startHost(path.join(dir, "host-b"), {
      url: gwBase,
      hostId: "pc-b",
      hostSecret: hostSecrets["pc-b"]!,
    });

    const jar = cookieJar(
      (await api(entry, "POST", "/portal-api/login", {
        body: { username: "admin", password: "admin-pass" },
      })).res,
    );
    assert.ok(jar.get("hl_gw_session"));

    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: jarHeader(jar) });
      const hosts = Array.isArray(state.body?.hosts) ? state.body.hosts : [];
      return state.status === 200 && hosts.length === 2 && hosts.every((item: any) => item.online);
    });

    // 显式选择非主电脑 B（第一台注册的 pc-a 是主电脑）。
    const selected = await api(entry, "POST", "/portal-api/select-host", {
      cookie: jarHeader(jar),
      body: { hostId: "pc-b" },
    });
    assert.equal(selected.status, 200);
    cookieJar(selected.res, jar);
    assert.equal(jar.get("hl_entry_host"), "pc-b");

    const created = await api(entry, "POST", "/api/bots", {
      cookie: jarHeader(jar),
      body: { name: "OnPC-B" },
    });
    assert.equal(created.status, 201);
    const createdId = created.body.id as string;

    // Bot 确实落在 B，而不是主电脑 A。
    const adminCookieHeader = jarHeader(adminGwCookie);
    const botsB = await api(hostB.url.replace(/\/$/, ""), "GET", "/api/bots", { cookie: adminCookieHeader });
    assert.equal(botsB.status, 200);
    assert.ok(botsB.body.some((bot: any) => bot.id === createdId));
    const botsA = await api(hostA.url.replace(/\/$/, ""), "GET", "/api/bots", { cookie: adminCookieHeader });
    assert.equal(botsA.status, 200);
    assert.ok(!botsA.body.some((bot: any) => bot.id === createdId));
    const aCountBefore = botsA.body.length;

    // B 离线后，选择 B 的 cookie 不能静默路由到仍在线的 A。
    await hostB.close();
    hostB = undefined;
    await waitFor(async () => {
      const state = await api(entry, "GET", "/portal-api/state", { cookie: jarHeader(jar) });
      const host = Array.isArray(state.body?.hosts)
        ? state.body.hosts.find((item: any) => item.id === "pc-b")
        : undefined;
      return state.status === 200 && host && host.online === false;
    });

    const blocked = await api(entry, "GET", "/api/bots", { cookie: jarHeader(jar) });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body?.error?.code, "NEED_HOST_SELECTION");
    assert.equal(Array.isArray(blocked.body), false);

    const blockedCreate = await api(entry, "POST", "/api/bots", {
      cookie: jarHeader(jar),
      body: { name: "WrongHostBot" },
    });
    assert.equal(blockedCreate.status, 409);

    const botsAAfter = await api(hostA.url.replace(/\/$/, ""), "GET", "/api/bots", { cookie: adminCookieHeader });
    assert.equal(botsAAfter.status, 200);
    assert.equal(botsAAfter.body.length, aCountBefore);
    assert.ok(!botsAAfter.body.some((bot: any) => bot.name === "WrongHostBot"));
  } finally {
    await hostB?.close().catch(() => undefined);
    await hostA?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
