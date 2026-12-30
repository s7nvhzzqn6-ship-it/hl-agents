import { test } from "vitest";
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
    tools: Array<{
      name: string;
      state: string;
      preview?: string;
      steps?: Array<{
        name: string;
        state: string;
        summary?: string;
        preview?: string;
        errorCode?: string;
      }>;
    }>;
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
  // 隔离测试的急停/提示条状态目录，避免复用系统临时目录里残留的 stop.flag
  process.env.HL_COMPUTER_STATE_DIR = path.join(dir, "computer-state");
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

async function authCookie(_server: RunningWebServer): Promise<string> {
  return "";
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

test("computer runtime: 禁用时不注入工具，启用后只暴露 computer_task，子代理步骤只回传最终结果", async () => {
  const provider = new RecordingProvider([
    // turn 1（disabled）：直接回答
    [
      { type: "text", delta: "未启用电脑操作" },
      { type: "done", stopReason: "end" },
    ],
    // turn 2（auto）：主模型委派 computer_task 给子代理
    [
      {
        type: "tool_call",
        call: {
          id: "call_task",
          name: "computer_task",
          arguments: JSON.stringify({ goal: "查看屏幕上的按钮" }),
        },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    // 子代理第 1 步（frames 行命令）：只读截图
    [
      { type: "text", delta: "screenshot\n" },
      { type: "done", stopReason: "end" },
    ],
    // 子代理第 2 步：给出最终总结
    [
      { type: "text", delta: "屏幕上能看到目标按钮" },
      { type: "done", stopReason: "end" },
    ],
    // 主模型收到 computer_task 的最终结果后回答
    [
      { type: "text", delta: "已完成查看" },
      { type: "done", stopReason: "end" },
    ],
    // turn 3（旧 manual 配置折叠为 auto）：直接回答
    [
      { type: "text", delta: "旧模式已折叠为自动" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const prevComputerStateDir = process.env.HL_COMPUTER_STATE_DIR;
  const { server, dir } = await setup(provider);
  try {
    const cookie = await authCookie(server);
    const created = await api<{ id: string }>(server, cookie, "/api/bots", "POST", {
      id: "computer-e2e",
      name: "电脑操作 E2E",
    });
    assert.equal(created.status, 201);
    const botPath = `/api/bots/${created.data.id}`;

    // 1) 默认 disabled：请求里没有 computer_* / computer_task 工具，提示词没有电脑操作段落
    const first = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "你好",
      clientTurnId: "ct-computer-1",
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, cookie, botPath, 1);
    const disabledRequest = provider.requests[0];
    assert.ok(disabledRequest);
    const disabledToolNames = disabledRequest.tools.map((tool) => tool.name);
    assert.equal(disabledToolNames.includes("computer_task"), false, "禁用时不应注册 computer_task");
    for (const name of COMPUTER_TOOLS) {
      assert.equal(disabledToolNames.includes(name), false, `禁用时不应注册 ${name}`);
    }
    const disabledSystem = disabledRequest.messages[0]?.content ?? "";
    assert.doesNotMatch(disabledSystem, /电脑操作（computer_/);

    // 2) 启用（auto）：主模型只拿到 computer_task，提示词说明自动模式与子代理委派
    const enabled = await api(server, cookie, "/api/settings", "PATCH", {
      computer: { mode: "auto" },
    });
    assert.equal(enabled.status, 200);
    const second = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "点一下屏幕",
      clientTurnId: "ct-computer-2",
    });
    assert.equal(second.status, 202);
    const snapshot = await waitForTurns(server, cookie, botPath, 2);
    const autoRequest = provider.requests[1];
    assert.ok(autoRequest);
    const autoToolNames = autoRequest.tools.map((tool) => tool.name);
    assert.ok(autoToolNames.includes("computer_task"), "主模型应看到 computer_task");
    assert.equal(
      autoToolNames.filter((name) => name.startsWith("computer_")).length,
      1,
      "主模型不应直接看到 computer_* 内部工具",
    );
    for (const name of COMPUTER_TOOLS) {
      assert.equal(autoToolNames.includes(name), false, `主模型不应注册 ${name}`);
    }
    const autoSystem = autoRequest.messages[0]?.content ?? "";
    assert.match(autoSystem, /电脑操作（computer_task/);
    assert.match(autoSystem, /Ctrl\+Alt\+Esc|ctrl\+alt\+esc/);

    // 子代理请求：独立系统提示词，frames 模式只暴露 computer_batch 作桌面动作，
    // 另带只读检索工具供它自己查用法；上下文里只有委派的 goal
    const subAgentFirst = provider.requests[2];
    assert.ok(subAgentFirst);
    const subAgentTools = subAgentFirst.tools.map((tool) => tool.name);
    assert.deepEqual(subAgentTools, [
      "computer_batch",
      "knowledge_list",
      "knowledge_read",
      "knowledge_search",
      "web_search",
    ]);
    const subAgentSystem = subAgentFirst.messages[0]?.content ?? "";
    assert.match(subAgentSystem, /主助手委派的电脑操作执行子代理/);
    // 动态上下文以“系统注入”消息追加在末尾；委派目标仍在子代理请求上下文里
    const subAgentGoal = [...subAgentFirst.messages]
      .reverse()
      .find((message) => message.role === "user" && message.content === "查看屏幕上的按钮");
    assert.ok(subAgentGoal, "子代理上下文应包含委派目标");
    // 子代理第二次请求：截图步骤结果留在子代理上下文里
    const subAgentFollowUp = provider.requests[3];
    assert.ok(subAgentFollowUp);
    assert.ok(
      subAgentFollowUp.messages.some((message) => String(message.content).includes("截图")),
      "子代理内部应看到截图步骤的结果",
    );
    // 主模型下一次请求：只收到 computer_task 的最终文本结果，不包含子代理中间消息
    const followUp = provider.requests[4];
    assert.ok(followUp);
    const toolMessages = followUp.messages.filter((message) => message.role === "tool");
    assert.ok(
      toolMessages.some((message) => String(message.content).includes("目标按钮")),
      "子代理总结应由 computer_task 回传给主模型",
    );
    const turn = snapshot.turns[1];
    assert.equal(turn?.tools[0]?.name, "computer_task");
    assert.equal(turn?.tools[0]?.state, "done");
    const steps = turn?.tools[0]?.steps;
    assert.ok(steps && steps.length === 1, "执行详情应带上子代理步骤");
    assert.equal(steps[0]?.name, "computer_screenshot");
    // Ubuntu 无桌面：截图步骤必然失败（state='error'）；Windows 本地桌面可截图，仍要求 'done'。
    assert.ok(
      steps[0]?.state === "done" ||
        (process.platform !== "win32" && steps[0]?.state === "error"),
      `截图步骤状态异常，实际 ${steps[0]?.state}`,
    );
    assert.equal(
      turn?.tools.some((tool) => tool.name !== "computer_task" && tool.name.startsWith("computer_")),
      false,
      "主对话工具记录里不应出现子代理内部 computer_* 调用",
    );

    // 3) 旧 manual + lite 配置被归一化折叠：模式变 auto、toolMode 钉死 all，
    //    主模型仍只看到 computer_task，提示词为自动模式
    const legacy = await api(server, cookie, "/api/settings", "PATCH", {
      computer: { mode: "manual", toolMode: "lite" },
    });
    assert.equal(legacy.status, 200);
    const statusAfter = await api<{ computer: { mode: string; toolMode: string } }>(
      server,
      cookie,
      "/api/settings",
      "GET",
    );
    assert.equal(statusAfter.data.computer.mode, "auto");
    assert.equal(statusAfter.data.computer.toolMode, "all");
    const third = await api(server, cookie, `${botPath}/turns`, "POST", {
      input: "电脑操作随便做点",
      clientTurnId: "ct-computer-3",
    });
    assert.equal(third.status, 202);
    await waitForTurns(server, cookie, botPath, 3);
    const thirdRequest = provider.requests[5];
    assert.ok(thirdRequest);
    const thirdToolNames = thirdRequest.tools.map((tool) => tool.name);
    assert.ok(thirdToolNames.includes("computer_task"));
    assert.equal(thirdToolNames.includes("computer_screenshot"), false);
    const thirdSystem = thirdRequest.messages[0]?.content ?? "";
    assert.match(thirdSystem, /自动模式/);
    assert.match(thirdSystem, /电脑操作（computer_task/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (prevComputerStateDir === undefined) delete process.env.HL_COMPUTER_STATE_DIR;
    else process.env.HL_COMPUTER_STATE_DIR = prevComputerStateDir;
  }
});

// 防御性检查：FakeProvider 仍可用于没有 turn 脚本的启动路径
test("computer runtime: FakeProvider 无脚本时不影响宿主启动", () => {
  assert.ok(new FakeProvider([]));
});
