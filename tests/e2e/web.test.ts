import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/web";
import type { RunningWebServer, ServerEvent } from "@hl/web";
import { FakeProvider } from "../fixtures/fake-provider.ts";

class SlowProvider implements Provider {
  readonly id = "slow";
  private readonly delayMs: number;

  constructor(delayMs = 300) {
    this.delayMs = delayMs;
  }

  async *complete(request: { signal?: AbortSignal }): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "partial answer" };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      request.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
    yield { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } };
    yield { type: "done", stopReason: "end" };
  }
}

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider,
    allowBash: false,
    dataDir,
    port: 0,
  });
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
}

async function collectUntilTurnEnd(
  url: string,
  cookie: string,
): Promise<ServerEvent[]> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Cookie: cookie, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          const event = JSON.parse(data) as ServerEvent;
          events.push(event);
          if (event.type === "turn.end") return events;
        }
        index = buffer.indexOf("\n\n");
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  return events;
}

test("web: auth, streaming turn, idempotency and persistence", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        { type: "text", delta: "hello from fake" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    server = await start(workspace, dataDir, provider);
    assert.equal((await fetch(server.url + "/api/health")).status, 200);
    assert.equal((await fetch(server.url + "/api/bots")).status, 401);

    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Smoke" }),
    });
    assert.equal(created.status, 201);
    const session = (await created.json()) as { id: string };
    assert.ok(session.id);

    const turn = await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-1" }),
    });
    assert.equal(turn.status, 202);
    const turnResult = (await turn.json()) as { turnId: string };
    assert.ok(turnResult.turnId);

    const events = await collectUntilTurnEnd(
      server.url + "/api/sessions/" + session.id + "/events?after=0",
      cookie,
    );
    assert.ok(events.some((event) => event.type === "run" && event.event.type === "text"));
    const end = events.find((event) => event.type === "turn.end");
    assert.ok(end && end.type === "turn.end" && end.status === "done");
    assert.deepEqual(end.usage, { inputTokens: 10, outputTokens: 5 });

    const snapshotResponse = await fetch(server.url + "/api/sessions/" + session.id, { headers });
    const snapshot = (await snapshotResponse.json()) as {
      turns: Array<{
        status: string;
        assistant?: { content: string; deliveryStatus: string };
        usage?: { inputTokens: number };
      }>;
      activeTurn: unknown;
    };
    assert.equal(snapshot.turns[0]?.status, "done");
    assert.equal(snapshot.turns[0]?.assistant?.content, "hello from fake");
    assert.equal(snapshot.turns[0]?.assistant?.deliveryStatus, "provisional");
    assert.equal(snapshot.turns[0]?.usage?.inputTokens, 10);
    assert.equal(snapshot.activeTurn, null);

    const again = await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-1" }),
    });
    assert.equal(again.status, 202);
    const againBody = (await again.json()) as { turnId: string; reused?: boolean };
    assert.equal(againBody.turnId, turnResult.turnId);
    assert.equal(againBody.reused, true);

    await server.close();
    server = null;

    server = await start(workspace, dataDir, new FakeProvider([]));
    const restored = await fetch(server.url + "/api/sessions/" + session.id, { headers });
    assert.equal(restored.status, 200);
    const restoredBody = (await restored.json()) as { turns: Array<{ status: string }> };
    assert.equal(restoredBody.turns[0]?.status, "done");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: tool call result is stored and exposed", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tool-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "note.txt"), "hello tool\n");
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_read",
            name: "read",
            arguments: JSON.stringify({ path: "note.txt" }),
          },
        },
        { type: "usage", usage: { inputTokens: 4, outputTokens: 1 } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "read it" },
        { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Tool" }),
    });
    const session = (await created.json()) as { id: string };
    await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "read note", clientTurnId: "ct-tool" }),
    });
    await collectUntilTurnEnd(
      server.url + "/api/sessions/" + session.id + "/events?after=0",
      cookie,
    );
    const snapshot = (await (
      await fetch(server.url + "/api/sessions/" + session.id, { headers })
    ).json()) as {
      turns: Array<{ tools: Array<{ state: string; preview?: string }> }>;
    };
    assert.equal(snapshot.turns[0]?.tools[0]?.state, "done");
    assert.match(snapshot.turns[0]?.tools[0]?.preview ?? "", /hello tool/);

    const output = await fetch(
      server.url + "/api/sessions/" + session.id + "/tools/call_read",
      { headers },
    );
    assert.equal(output.status, 200);
    assert.match(await output.text(), /hello tool/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: bootstrap code is one-time and cookie is HttpOnly", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-auth-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const first = await fetch(server.bootstrapUrl, { redirect: "manual" });
    assert.equal(first.status, 302);
    const cookie = first.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=/);
    const second = await fetch(server.bootstrapUrl, { redirect: "manual" });
    assert.equal(second.status, 401);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: active turn is visible while streaming", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-active-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new SlowProvider(400));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Active" }),
    });
    const session = (await created.json()) as { id: string };
    await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "long task", clientTurnId: "ct-active" }),
    });

    let activeContent = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const snap = (await (
        await fetch(server.url + "/api/sessions/" + session.id, { headers })
      ).json()) as {
        activeTurn: { assistant?: { content: string } } | null;
      };
      activeContent = snap.activeTurn?.assistant?.content ?? "";
      if (activeContent.includes("partial")) break;
    }
    assert.match(activeContent, /partial answer/);

    const final = await collectUntilTurnEnd(
      server.url + "/api/sessions/" + session.id + "/events?after=0",
      cookie,
    );
    assert.ok(final.some((event) => event.type === "turn.end"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: interrupted turn is recovered and requires a new clientTurnId", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-resume-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Interrupted" }),
    });
    const session = (await created.json()) as { id: string };
    await server.close();
    server = null;

    const file = path.join(dataDir, "sessions", "main", session.id + ".json");
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
    const now = Date.now();
    record.meta.status = "running";
    record.meta.updatedAt = new Date(now).toISOString();
    record.turns = [
      {
        id: "turn-dead",
        botId: "main",
        clientTurnId: "ct-dead",
        status: "running",
        startedAt: now,
        user: { id: "u1", role: "user", content: "was running", createdAt: now },
        assistant: {
          id: "a1",
          role: "assistant",
          content: "partial text",
          thinking: "",
          deliveryStatus: "streaming",
          createdAt: now,
        },
        tools: [],
      },
    ];
    record.clientTurns = { "ct-dead": { turnId: "turn-dead", status: "running" } };
    await writeFile(file, JSON.stringify(record, null, 2));

    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [{ type: "text", delta: "fresh run" }, { type: "done", stopReason: "end" }],
      ]),
    );
    const recovered = (await (
      await fetch(server.url + "/api/sessions/" + session.id, { headers })
    ).json()) as {
      turns: Array<{ status: string; retryable?: boolean; assistant?: { content: string } }>;
      activeTurn: unknown;
    };
    assert.equal(recovered.turns[0]?.status, "interrupted");
    assert.equal(recovered.turns[0]?.retryable, true);
    assert.equal(recovered.turns[0]?.assistant?.content, "partial text");
    assert.equal(recovered.activeTurn, null);

    const stale = await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "retry", clientTurnId: "ct-dead" }),
    });
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { error: { code: string; retryable?: boolean } };
    assert.equal(staleBody.error.code, "TURN_INTERRUPTED");
    assert.equal(staleBody.error.retryable, true);

    const fresh = await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "retry", clientTurnId: "ct-fresh" }),
    });
    assert.equal(fresh.status, 202);
    const events = await collectUntilTurnEnd(
      server.url + "/api/sessions/" + session.id + "/events?after=0",
      cookie,
    );
    assert.ok(events.some((event) => event.type === "turn.end" && event.status === "done"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: unknown session SSE returns JSON 404 before headers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-sse404-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const cookie = await authCookie(server);
    const response = await fetch(server.url + "/api/sessions/sess-missing/events", {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
    });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "SESSION_NOT_FOUND");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: close aborts the running turn and persists it", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-close-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new SlowProvider(5000));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Close" }),
    });
    const session = (await created.json()) as { id: string };
    await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "slow", clientTurnId: "ct-close" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await server.close();
    server = null;

    const record = JSON.parse(
      await readFile(path.join(dataDir, "sessions", "main", session.id + ".json"), "utf8"),
    ) as { meta: { status: string }; turns: Array<{ status: string }> };
    assert.equal(record.turns[0]?.status, "aborted");
    assert.equal(record.meta.status, "interrupted");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web: deleting a running session does not resurrect it", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-del-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new SlowProvider(5000));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const created = await fetch(server.url + "/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Delete" }),
    });
    const session = (await created.json()) as { id: string };
    await fetch(server.url + "/api/sessions/" + session.id + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "slow", clientTurnId: "ct-del" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const deleted = await fetch(server.url + "/api/sessions/" + session.id, {
      method: "DELETE",
      headers,
    });
    assert.equal(deleted.status, 204);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await assert.rejects(
      readFile(path.join(dataDir, "sessions", "main", session.id + ".json")),
      /ENOENT/,
    );
    const list = (await (
      await fetch(server.url + "/api/sessions", { headers })
    ).json()) as Array<{ id: string }>;
    assert.equal(list.some((item) => item.id === session.id), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});
