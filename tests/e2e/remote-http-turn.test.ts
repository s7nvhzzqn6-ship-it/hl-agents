import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";
import type { ProviderEvent } from "@hl/ai";
import { createTestHost } from "../fixtures/test-host.ts";

function fakeNodeDeployer(endpoint: string): NodeDeployer {
  return {
    deploy: async (t: { botId: string; instanceId: string; port: number }) => ({
      ok: true, botId: t.botId, instanceId: t.instanceId,
      remoteHome: "/x", remoteHost: "127.0.0.1",
      endpoint, started: true,
    }),
  } as unknown as NodeDeployer;
}

function healthWorker(): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, instanceId: "node-http", protocolVersion: 2, executor: true, tools: ["bash", "read", "write", "edit", "list"] }));
      return;
    }
    res.writeHead(404); res.end();
  });
}

/** 阶段 2b：远端 Bot 的回合由控制面 AgentRuntime 执行，输出写入会话记录（不再走 worker /invoke）。 */
test("远端 Bot：本地 runtime 执行并写入会话记录", async () => {
  let worker: http.Server | undefined;
  try {
    worker = healthWorker();
    await new Promise<void>((resolve) => worker!.listen(0, "127.0.0.1", resolve));
    const addr = worker.address() as { port: number };
    const endpoint = "http://127.0.0.1:" + addr.port;
    const provider = new FakeProvider([[
      { type: "text", delta: "local runtime answer" },
      { type: "done", stopReason: "end" },
    ]]);
    const host = await createTestHost({
      provider,
      extraServerOptions: { nodeDeployer: fakeNodeDeployer(endpoint) },
    });
    const base = host.baseUrl;
    const cookie = host.cookie;
    const bot = await (await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteHttpBot" }),
    })).json() as { id: string };
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-http", port: addr.port, workspace: "/workspace" }),
    });
    assert.equal(dep.status, 200);

    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "hello", clientTurnId: "ct-http-1" }),
    });
    assert.equal(turn.status, 202);
    const turnData = await turn.json() as { turnId: string; remote?: boolean };

    // 等待回合完成（本地 runtime 异步执行）
    let saved: { status: string; user: { content: string }; assistant?: { content: string } } | undefined;
    for (let i = 0; i < 40; i += 1) {
      const conv = await (await fetch(base + "/api/bots/" + bot.id + "/conversation?limit=20", { headers: { cookie } })).json() as {
        turns: Array<{ id: string; status: string; user: { content: string }; assistant?: { content: string } }>;
      };
      saved = conv.turns.find((t) => t.id === turnData.turnId);
      if (saved && saved.status !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(saved, "远端 turn 应写入会话记录");
    assert.equal(saved!.user.content, "hello");
    assert.ok(saved!.assistant?.content.includes("local runtime answer"));
    assert.notEqual(saved!.status, "running");
  } finally {
    if (worker) await new Promise<void>((resolve) => worker!.close(() => resolve()));
  }
});

/** 阶段 2b：工具调用路由到节点执行器；worker 收到 /tools/exec，结果回填到会话。 */
test("远端 Bot：工具调用路由到节点执行器", async () => {
  let worker: http.Server | undefined;
  const toolCalls: string[] = [];
  try {
    worker = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, instanceId: "node-http", protocolVersion: 2, executor: true, tools: ["bash", "read", "write", "edit", "list"] }));
        return;
      }
      // 文件工具（read/write/edit）经 NodeExecutorWorkspaceFs 走 /fs 端点；
      // bash 经 execRemote 走 /exec；二者都证明工具被路由到节点执行器。
      if (/\/v1\/bots\/[^/]+\/(fs|exec|tools\/exec)$/.test(url.pathname) && req.method === "POST") {
        let raw = "";
        req.on("data", (c) => raw += c);
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as { op?: string; command?: string; tool?: string };
          toolCalls.push(body.op ?? body.tool ?? (body.command ? "exec" : "unknown"));
          res.writeHead(200, { "content-type": "application/json" });
          if (body.op === "readFile" || body.op === "stat" || body.op === "lstat") {
            res.end(JSON.stringify({ ok: true, data: Buffer.from("remote file content").toString("base64"), stats: { isFile: true, isDirectory: false, isSymbolicLink: false, size: 18, mode: 0, mtimeMs: 0 } }));
          } else {
            res.end(JSON.stringify({ ok: true }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => worker!.listen(0, "127.0.0.1", resolve));
    const addr = worker.address() as { port: number };
    const endpoint = "http://127.0.0.1:" + addr.port;
    const scripted: ProviderEvent[][] = [[
      { type: "tool_call", call: { id: "call_read", name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
      { type: "done", stopReason: "tool_use" },
    ], [
      { type: "text", delta: "工具已执行" },
      { type: "done", stopReason: "end" },
    ]];
    const provider = new FakeProvider(scripted);
    const host = await createTestHost({
      provider,
      allowBash: true,
      extraServerOptions: { nodeDeployer: fakeNodeDeployer(endpoint) },
    });
    const base = host.baseUrl;
    const cookie = host.cookie;
    const bot = await (await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteToolBot", id: "remote-tool-bot" }),
    })).json() as { id: string };
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-http", port: addr.port, workspace: "/workspace", templateId: "full" }),
    });
    assert.equal(dep.status, 200);

    await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "读文件", clientTurnId: "ct-tool-1" }),
    });
    for (let i = 0; i < 40 && toolCalls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      toolCalls.some((c) => c === "readFile" || c === "stat" || c === "lstat" || c === "exec"),
      "read 工具应经 /fs 路由到节点执行器: " + JSON.stringify(toolCalls),
    );
  } finally {
    if (worker) await new Promise<void>((resolve) => worker!.close(() => resolve()));
  }
});

/** 节点离线：消息落盘为失败 turn 并显示离线信息，不吞消息、不返回 502。 */
test("远端超时：节点离线时对话里保留消息并显示失败", async () => {
  const host = await createTestHost({
    provider: new FakeProvider([]),
    extraServerOptions: { nodeDeployer: fakeNodeDeployer("http://127.0.0.1:19999") },
  });
  const base = host.baseUrl;
  const cookie = host.cookie;
  const headers = { cookie, "content-type": "application/json" };
  const bot = await (await fetch(base + "/api/bots", {
    method: "POST", headers, body: JSON.stringify({ name: "TimeoutBot" }),
  })).json() as { id: string };
  const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
    method: "POST", headers,
    body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-offline", port: 19999, workspace: "/workspace" }),
  });
  assert.equal(dep.status, 200);

  const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
    method: "POST", headers,
    body: JSON.stringify({ input: "这条消息不能丢", clientTurnId: "ct-timeout-1" }),
  });
  assert.equal(turn.status, 202, "离线仍返回 202，由对话展示失败");
  const data = await turn.json() as { failed?: boolean; turnId: string };
  assert.equal(data.failed, true);

  const conv = await (await fetch(base + "/api/bots/" + bot.id + "/conversation?limit=20", { headers: { cookie } })).json() as {
    turns: Array<{ id: string; status: string; user: { content: string }; assistant?: { content: string } }>;
  };
  const saved = conv.turns.find((t) => t.id === data.turnId);
  assert.ok(saved, "失败的 turn 必须落盘");
  assert.equal(saved!.user.content, "这条消息不能丢", "用户消息不能丢");
  assert.equal(saved!.status, "failed");
});
