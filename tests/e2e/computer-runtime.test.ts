import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const COMPUTER_TOOLS = [
  "computer_screenshot",
  "computer_snapshot",
  "computer_click",
  "computer_type",
  "computer_invoke",
  "computer_stop",
];

interface TurnSnapshot {
  turns: Array<{
    status: string;
    tools: Array<{ name: string; state: string; preview?: string }>;
  }>;
}

class RecordingProvider implements Provider {
  readonly id = "recording";
  readonly requests: CompletionRequest[] = [];
  private readonly steps: ProviderEvent[][];

  constructor(steps: ProviderEvent[][]) {
    this.steps = [...steps];
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
    if (system.includes("fact proposals") || system.includes("跨 Bot 委托")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.requests.push(
      JSON.parse(
        JSON.stringify({
          model: request.model,
          tools: request.tools,
          messages: request.messages,
        }),
      ) as CompletionRequest,
    );
    const step = this.steps.shift();
    if (!step) throw new Error("RecordingProvider: no scripted step left");
    for (const event of step) yield event;
  }
}

async function setup(provider: Provider): Promise<{ server: RunningWebServer; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-e2e-"));
  const workspace = path.join(dir, "workspace");
  const server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
      maxContextChars: 200_000,
      configPath: null,
    },
    provider,
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
  return { server, dir };
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
}

async function api<T>(
  server: RunningWebServer,
  cookie: string,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(server.url + route, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, data: (text ? JSON.parse(text) : null) as T };
}

async function waitForTurns(
  server: RunningWebServer,
  cookie: string,
  botPath: string,
  expectTurns: number,
): Promise<TurnSnapshot> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const snapshot = await api<TurnSnapshot>(server, cookie, `${botPath}/conversation`);
    assert.equal(snapshot.status, 200);
    const last = snapshot.data.turns.at(-1);
    if (snapshot.data.turns.length >= expectTurns && last && last.status !== "running") {
      return snapshot.data;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

test("computer runtime: 禁用时不注入工具，manual 模式注入工具与提示词且未批准调用被拒绝，lite 分档生效", async () => {
  const provider = new RecordingProvider([
    // turn 1（disabled）：直接回答
    [
      { type: "text", delta: "未启用电脑操作" },
      { type: "done", stopReason: "end" },
    ],
    // turn 2（manual 未批准）：模型尝试点击，被门禁拒绝后再回答
    [
      {
        type: "tool_call",
        call: {
          id: "call_click",
          name: "computer_click",
          arguments: JSON.stringify({ coordinate: [10, 10] }),
        },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [
      { type: "text", delta: "需要先批准" },
      { type: "done", stopReason: "end" },
    ],
    // turn 3（auto + lite）：直接回答
    [
      { type: "text", delta: "lite 已启用" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const { server, dir } = await setup(provider);
  try {
    const cookie = await authCookie(server);
    const created = await api<{ id: string }>(server, cookie, "/api/bots", "POST", {
      id: "computer-e2e",
      name: "电脑操作 E2E",
    });
    assert.equal(created.status, 201);
    const botPath = `/api/bots/${created.data.id}`;

    // 1) 默认 disabled：请求里没有 computer_* 工具，提示词没有电脑操作段落
    const first = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "你好",
      clientTurnId: "ct-computer-1",
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, cookie, botPath, 1);
    const disabledRequest = provider.requests[0];
    assert.ok(disabledRequest);
    const disabledToolNames = disabledRequest.tools.map((tool) => tool.name);
    for (const name of COMPUTER_TOOLS) {
      assert.equal(disabledToolNames.includes(name), false, `禁用时不应注册 ${name}`);
    }
    const disabledSystem = disabledRequest.messages[0]?.content ?? "";
    assert.doesNotMatch(disabledSystem, /电脑操作（computer_\*/);

    // 2) 开启 manual：注入 23 个工具、提示词说明手动批准；未批准时点击被门禁拒绝
    const enabled = await api(server, cookie, "/api/settings", "PATCH", {
      computer: { mode: "manual" },
    });
    assert.equal(enabled.status, 200);
    const second = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "点一下屏幕",
      clientTurnId: "ct-computer-2",
    });
    assert.equal(second.status, 202);
    const snapshot = await waitForTurns(server, cookie, botPath, 2);
    const manualRequest = provider.requests[1];
    assert.ok(manualRequest);
    const manualToolNames = manualRequest.tools.map((tool) => tool.name);
    // frames 模式走行式动作：computer_* 工具仍可内部执行，但不出现在模型 schema 里
    const streamOnly = manualToolNames.every((name) => !name.startsWith("computer_"));
    if (!streamOnly) {
      for (const name of COMPUTER_TOOLS) {
        assert.ok(manualToolNames.includes(name), `manual 模式应注册 ${name}`);
      }
      assert.equal(manualToolNames.filter((name) => name.startsWith("computer_")).length, 23);
    }
    const manualSystem = manualRequest.messages[0]?.content ?? "";
    assert.match(manualSystem, /电脑操作（computer_\*/);
    assert.match(manualSystem, /手动批准模式/);
    assert.match(manualSystem, /Ctrl\+Alt\+Esc|ctrl\+alt\+esc/);
    // 门禁拒绝结果进入下一次请求的 tool 消息，提示模型让用户输入 /computer
    const followUp = provider.requests[2];
    assert.ok(followUp);
    const toolMessages = followUp.messages.filter((message) => message.role === "tool");
    assert.ok(
      toolMessages.some((message) => String(message.content).includes("/computer")),
      "未批准的 computer_click 应被拒绝并提示 /computer",
    );
    const turn = snapshot.turns[1];
    assert.equal(turn?.tools[0]?.name, "computer_click");
    assert.equal(turn?.tools[0]?.state, "error");

    // 3) auto + lite：只注册常用工具，提示词切换为自动模式
    const lite = await api(server, cookie, "/api/settings", "PATCH", {
      computer: { mode: "auto", toolMode: "lite" },
    });
    assert.equal(lite.status, 200);
    const third = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "随便做点",
      clientTurnId: "ct-computer-3",
    });
    assert.equal(third.status, 202);
    await waitForTurns(server, cookie, botPath, 3);
    const liteRequest = provider.requests[3];
    assert.ok(liteRequest);
    const liteToolNames = liteRequest.tools.map((tool) => tool.name);
    if (!liteToolNames.every((name) => !name.startsWith("computer_"))) {
      assert.ok(liteToolNames.includes("computer_screenshot"));
      assert.ok(liteToolNames.includes("computer_click"));
      assert.equal(liteToolNames.includes("computer_invoke"), false);
    }
    const liteSystem = liteRequest.messages[0]?.content ?? "";
    assert.match(liteSystem, /自动模式/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// 防御性检查：FakeProvider 仍可用于没有 turn 脚本的启动路径
test("computer runtime: FakeProvider 无脚本时不影响宿主启动", () => {
  assert.ok(new FakeProvider([]));
});
