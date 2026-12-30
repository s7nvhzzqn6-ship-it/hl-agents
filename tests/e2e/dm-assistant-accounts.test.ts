import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { Provider, ProviderEvent } from "@hl/ai";

function dmAssistantProvider(script: ProviderEvent[][]): Provider {
  const fallback = new FakeProvider([]);
  return {
    id: "fake",
    async *complete(request) {
      const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
      if (system.startsWith("你是主人的私聊助手")) {
        const turn = script.shift();
        if (!turn) throw new Error("DmAssistantProvider: no scripted turn left");
        for (const event of turn) yield event;
        return;
      }
      yield* fallback.complete(request);
    },
  };
}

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

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout");
}

test("主 Bot 私聊助手：非 admin 用户按 ownerUserId 使用自己的 main-<id> 主 Bot 回复", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-dm-assistant-"));
  let gateway: RunningGateway | undefined;
  let host: RunningWebServer | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const gwBase = gateway.url.replace(/\/$/, "");
    const adminLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    const adminCookie = cookieOf(adminLogin.res);
    const created = await api(gwBase, "POST", "/api/auth/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    const aliceId = created.body.user.id as string;
    const expectedMainBot = "main-" + aliceId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
    const aliceGatewayLogin = await api(gwBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    const aliceGatewayCookie = cookieOf(aliceGatewayLogin.res);
    const registered = await api(gwBase, "POST", "/api/hosts", {
      cookie: adminCookie,
      body: { id: "admin-pc", name: "管理电脑", platform: "win32" },
    });
    assert.equal(registered.status, 201);
    const invite = await api(gwBase, "POST", "/api/hosts/admin-pc/invites", {
      cookie: adminCookie,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const accepted = await api(gwBase, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, {
      cookie: aliceGatewayCookie,
    });
    assert.equal(accepted.status, 200);

    host = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "ws"),
        maxSteps: 4,
        maxToolCalls: 4,
        configPath: null,
      },
      provider: dmAssistantProvider([[{ type: "text", delta: "收到，我会尽快处理。" }, { type: "done", stopReason: "end" }]]),
      allowBash: false,
      dataDir: path.join(dir, "data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      port: 0,
      gatewayUrl: gwBase,
      gateway: { url: gwBase, hostId: "admin-pc", hostSecret: registered.body.hostSecret },
    });
    const hostBase = host.url.replace(/\/$/, "");
    const aliceHostLogin = await api(hostBase, "POST", "/api/auth/login", {
      body: { username: "alice", password: "alice-pass" },
    });
    assert.equal(aliceHostLogin.status, 200);
    const aliceCookie = cookieOf(aliceHostLogin.res);
    await waitFor(async () => gateway!.hostEvents.hostOnline("admin-pc"));

    // 加好友、开会话并授予 reply
    const req = await api(gwBase, "POST", "/api/friends/requests", {
      cookie: aliceCookie,
      body: { handle: "admin" },
    });
    assert.equal(req.status, 201);
    await api(gwBase, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: adminCookie });
    const conv = await api(gwBase, "POST", "/api/dm/conversations", {
      cookie: aliceCookie,
      body: { userId: adminLogin.body.user.id },
    });
    assert.equal(conv.status, 200);
    const conversationId = conv.body.conversation.id as string;
    const policy = await api(gwBase, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
      cookie: aliceCookie,
      body: { mode: "reply" },
    });
    assert.equal(policy.status, 200);

    const sent = await api(gwBase, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: adminCookie,
      body: { content: "你好，帮我处理下吗？" },
    });
    assert.equal(sent.status, 201);

    const botMessage = await waitFor(async () => {
      const listed = await api(gwBase, "GET", `/api/dm/conversations/${conversationId}/messages?limit=20`, {
        cookie: adminCookie,
      });
      const message = (listed.body.messages as Array<{ senderType: string; senderBotId?: string; content: string }>)
        .find((entry) => entry.senderType === "bot");
      return message ? message : undefined;
    });
    assert.equal(botMessage.senderBotId, expectedMainBot);
    assert.equal(botMessage.content, "收到，我会尽快处理。");

    // 同时确认该用户的主 Bot 已真实创建且归属正确（没有错误落到 legacy main）
    const bots = await api(hostBase, "GET", "/api/bots", { cookie: aliceCookie });
    assert.equal(bots.status, 200);
    assert.ok(bots.body.some((bot: { id: string }) => bot.id === expectedMainBot));
  } finally {
    await host?.close().catch(() => undefined);
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
