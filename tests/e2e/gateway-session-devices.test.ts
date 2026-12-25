import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway } from "@hl/gateway";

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

test("2025 主服务会话滑动续期与登录设备管理", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sessions-"));
  const gw = await startGateway({
    dataDir: path.join(dir, "gateway"),
    port: 0,
    admin: { username: "admin", password: "admin-pass" },
    sessionTtlMs: 60_000,
    sessionRenewMinIntervalMs: 0,
  });
  try {
    const base = gw.url.replace(/\/$/, "");
    const login1 = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const login2 = await api(base, "POST", "/api/auth/login", { body: { username: "admin", password: "admin-pass" } });
    const cookie1 = cookieOf(login1.res);
    const cookie2 = cookieOf(login2.res);

    // 2025 主服务请求也会续期并下发 Cookie
    const me = await api(base, "GET", "/api/auth/me", { cookie: cookie1 });
    assert.equal(me.status, 200);
    assert.match(me.res.headers.get("set-cookie") ?? "", /hl_gw_session=.*Max-Age=60/);

    const list = await api(base, "GET", "/api/me/sessions", { cookie: cookie1 });
    assert.equal(list.status, 200);
    assert.equal(list.body.sessions.length, 2);
    const current = list.body.sessions.find((session: any) => session.current);
    const other = list.body.sessions.find((session: any) => !session.current);
    assert.ok(current && other);

    // 不能通过该接口注销当前设备
    const rejectCurrent = await api(base, "DELETE", `/api/me/sessions/${current.id}`, { cookie: cookie1 });
    assert.equal(rejectCurrent.status, 409);

    // 注销另一台设备后，对应 Cookie 立即失效，当前设备仍可用
    const revoke = await api(base, "DELETE", `/api/me/sessions/${other.id}`, { cookie: cookie1 });
    assert.equal(revoke.status, 200);
    const secondMe = await api(base, "GET", "/api/auth/me", { cookie: cookie2 });
    assert.equal(secondMe.status, 401);
    const firstMe = await api(base, "GET", "/api/auth/me", { cookie: cookie1 });
    assert.equal(firstMe.status, 200);
  } finally {
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});
