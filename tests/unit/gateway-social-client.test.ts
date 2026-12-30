import { test } from "vitest";
import assert from "node:assert/strict";
import {
  createGatewaySocialClient,
  GatewaySocialError,
} from "../../packages/host/src/gateway-social.ts";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("GatewaySocialClient 用 Host 凭证调用社交接口，并在无 owner 时回退查询 /api/host/self", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.endsWith("/api/host/self")) {
      return jsonResponse(200, { host: { ownerUserId: "owner-1" } });
    }
    if (url.includes("/api/host/social/overview")) {
      return jsonResponse(200, {
        self: { id: "owner-1", name: "alice", role: "member" },
        friends: [],
        groups: [],
      });
    }
    if (url.endsWith("/api/host/social/dm")) {
      return jsonResponse(201, { message: { id: "m1" }, conversation: { id: "dm-1" }, friend: {} });
    }
    if (url.endsWith("/api/host/social/forbidden")) {
      return jsonResponse(403, { error: { code: "NOT_HOME_HOST", message: "只有主电脑可以操作" } });
    }
    return jsonResponse(404, {});
  }) as typeof fetch;

  const client = createGatewaySocialClient({
    url: () => "https://gw.example/",
    credentials: () => ({ hostId: "host-1", hostSecret: "secret-1" }),
    fetchImpl,
  });
  assert.equal(client.configured(), true);

  const overview = await client.overview();
  assert.equal(overview.self.id, "owner-1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, "https://gw.example/api/host/self");
  assert.equal(calls[1]!.url, "https://gw.example/api/host/social/overview?ownerUserId=owner-1");
  const headers = calls[1]!.init.headers as Record<string, string>;
  assert.equal(headers["x-host-id"], "host-1");
  assert.equal(headers["x-host-secret"], "secret-1");

  const sent = await client.sendDm({
    ownerUserId: "owner-1",
    botId: "main-alice",
    friendUserId: "bob-1",
    content: "你好",
    clientMessageId: "c1",
  });
  assert.equal(sent.message.id, "m1");
  assert.equal(calls[2]!.url, "https://gw.example/api/host/social/dm");
  const body = JSON.parse(String(calls[2]!.init.body));
  assert.equal(body.ownerUserId, "owner-1");
  assert.equal(body.friendUserId, "bob-1");
  assert.equal(body.clientMessageId, "c1");

  // 显式 owner 优先，不再触发 /api/host/self
  await client.overview("owner-2");
  assert.ok(calls[3]!.url.includes("ownerUserId=owner-2"));
});

test("GatewaySocialClient 未连接时给出 GATEWAY_NOT_CONNECTED，Gateway 错误透传 code/message", async () => {
  const unconfigured = createGatewaySocialClient({
    url: () => undefined,
    credentials: () => null,
  });
  assert.equal(unconfigured.configured(), false);
  await assert.rejects(
    () => unconfigured.overview("owner-1"),
    (error: unknown) => error instanceof GatewaySocialError && error.code === "GATEWAY_NOT_CONNECTED",
  );

  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (url.includes("/overview")) {
      return jsonResponse(403, { error: { code: "NOT_HOME_HOST", message: "只有主电脑可以操作" } });
    }
    return jsonResponse(200, {});
  }) as typeof fetch;
  const client = createGatewaySocialClient({
    url: () => "https://gw.example",
    credentials: () => ({ hostId: "host-1", hostSecret: "secret-1" }),
    ownerUserId: () => "owner-1",
    fetchImpl,
  });
  await assert.rejects(
    () => client.overview(),
    (error: unknown) =>
      error instanceof GatewaySocialError &&
      error.status === 403 &&
      error.code === "NOT_HOME_HOST" &&
      error.message === "只有主电脑可以操作",
  );
});
