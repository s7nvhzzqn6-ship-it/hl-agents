import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { INJECTED_CONTEXT_PREFIX, type Tool, type ToolContext } from "@hl/agent-core";
import {
  buildComputerSubAgentPrompt,
  createComputerTaskTool,
  type ComputerBackend,
  type ComputerTaskStep,
} from "@hl/harness";
import {
  COMPUTER_TASK_TOOL_NAME,
  DEFAULT_COMPUTER_SETTINGS,
  normalizeToolSteps,
  summarizeToolArgs,
  type ComputerUseSettingsView,
} from "@hl/contracts";

/** 运行时会追加一条“系统注入上下文”user 消息；真实任务仍是最后一条非注入的 user 消息 */
function lastRealUserMessage(messages: ReadonlyArray<{ role: string; content: unknown }> | undefined) {
  return [...(messages ?? [])]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        !(typeof message.content === "string" && message.content.startsWith(INJECTED_CONTEXT_PREFIX)),
    );
}

function context(workspace: string, signal = new AbortController().signal): ToolContext {
  return {
    turnId: "turn-subagent",
    runId: "run-subagent",
    workspace,
    signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-subagent",
  };
}

function fakeBackend() {
  const stateDir = path.join(os.tmpdir(), `hl-subagent-${Math.random().toString(36).slice(2)}`);
  const calls: Array<{ script: string; payload: Record<string, unknown> }> = [];
  let stopped = false;
  const backend: ComputerBackend = {
    platform: "win32",
    supported: true,
    stateDir,
    async runPs(script, payload) {
      calls.push({ script, payload });
      if (script === "observe.ps1" && payload.action === "foreground") {
        return { ok: true, foreground: { handle: 100, title: "Demo", pid: 42 } };
      }
      if (script === "observe.ps1" && payload.action === "act") {
        return { ok: true, action: payload.kind, window: { handle: 100, title: "Demo" } };
      }
      if (script === "input.ps1") {
        return {
          ok: true,
          state: {
            before: { window: { handle: 100, title: "Demo" } },
            after: { window: { handle: 100, title: "Demo" } },
          },
        };
      }
      return { ok: true };
    },
    ensureGuard: async () => true,
    stopGuard: async () => ({ killed: true, hard: false }),
    guardState: async () => ({ running: false, stopped, stateDir }),
    isStopped: async () => stopped,
    stopReason: async () => null,
    requestStop: async () => {
      stopped = true;
    },
    clearStop: async () => {
      stopped = false;
    },
  };
  return { backend, calls };
}

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  private readonly steps: ProviderEvent[][];

  constructor(steps: ProviderEvent[][]) {
    this.steps = steps.map((step) => [...step]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(
      JSON.parse(
        JSON.stringify({
          model: request.model,
          tools: request.tools,
          messages: request.messages,
          reasoningEffort: request.reasoningEffort,
        }),
      ) as CompletionRequest & { reasoningEffort?: string },
    );
    const step = this.steps.shift();
    if (!step) throw new Error("ScriptedProvider: no scripted step left");
    for (const event of step) yield event;
  }
}

function makeTool(
  provider: Provider,
  overrides: {
    config?: Partial<ComputerUseSettingsView>;
    visualMode?: "video-stream" | "frames" | "text-only";
    userInterrupt?: () => boolean | Promise<boolean>;
    reasoningEffort?: "off" | "low" | "medium" | "high";
    maxSteps?: number;
    maxToolCalls?: number;
    researchTools?: Tool[];
  } = {},
) {
  const fake = fakeBackend();
  const config: ComputerUseSettingsView = { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto", ...overrides.config };
  const tool = createComputerTaskTool({
    computer: {
      botId: "bot-subagent",
      getConfig: () => config,
      isApproved: () => true,
      backend: fake.backend,
      localOcr: false,
    },
    provider,
    model: "test-model",
    workspace: os.tmpdir(),
    visualMode: overrides.visualMode ?? "text-only",
    maxSteps: overrides.maxSteps ?? 6,
    maxToolCalls: overrides.maxToolCalls ?? 8,
    ...(overrides.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
    ...(overrides.userInterrupt ? { userInterrupt: overrides.userInterrupt } : {}),
    ...(overrides.researchTools ? { researchTools: overrides.researchTools } : {}),
  });
  return { tool, fake, config };
}

test("computer_task: 独立子代理执行 computer_* 并只返回最终结果与精简步骤", async () => {
  const provider = new ScriptedProvider([
    [
      {
        type: "tool_call",
        call: { id: "sub_click", name: "computer_click", arguments: JSON.stringify({ coordinate: [10, 20] }) },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [
      { type: "text", delta: "已点击测试按钮" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const { tool, fake } = makeTool(provider);
  assert.equal(tool.name, COMPUTER_TASK_TOOL_NAME);
  assert.equal(tool.risk, "write");
  assert.equal(tool.hidden, undefined);

  const result = await tool.run(
    { goal: "点击屏幕上的测试按钮" },
    context(os.tmpdir()),
  );
  assert.equal(result.ok, true);
  assert.equal(result.content, "已点击测试按钮");
  assert.equal(result.images, undefined, "子代理截图不应进入主 Bot 结果");
  const steps = result.meta?.computerSteps as ComputerTaskStep[];
  assert.equal(steps.length, 1);
  assert.equal(steps[0]?.name, "computer_click");
  assert.equal(steps[0]?.state, "done");
  assert.match(steps[0]?.summary ?? "", /10, 20/);
  assert.equal(
    fake.calls.some(
      (call) =>
        call.script === "input.ps1" &&
        call.payload.action === "click" &&
        JSON.stringify(call.payload.coordinate) === "[10,20]",
    ),
    true,
  );
  // 子代理使用独立上下文与独立工具集：只有 computer_* 工具，没有主 Bot 的 read/bash 等
  const first = provider.requests[0];
  assert.ok(first);
  const toolNames = first.tools.map((item) => item.name);
  assert.ok(toolNames.includes("computer_click"));
  assert.ok(toolNames.includes("computer_screenshot"));
  assert.equal(toolNames.includes(COMPUTER_TASK_TOOL_NAME), false);
  assert.equal(toolNames.includes("read"), false);
  assert.match(first.messages[0]?.content ?? "", /主助手委派的电脑操作执行子代理/);
  assert.equal(lastRealUserMessage(first.messages)?.role, "user");
  assert.equal(lastRealUserMessage(first.messages)?.content, "点击屏幕上的测试按钮");
  // 第二次请求携带子代理内部工具结果，但只停留在子代理自己的 runtime 里
  const second = provider.requests[1];
  assert.ok(second);
  assert.ok(second.messages.some((message) => message.role === "tool" && String(message.content).includes("Demo")));
  assert.equal(normalizeToolSteps(result.meta?.computerSteps)?.length, 1);
});

test("computer_task: frames 模式走流式行命令并只暴露 computer_batch schema", async () => {
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "click 10 20\nclick 30 40\n" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "已连续点击两次\ndone" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { visualMode: "frames" });
  const result = await tool.run({ goal: "点击两次" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  assert.equal(result.content, "已连续点击两次");
  assert.doesNotMatch(result.content, /click 10 20/);
  const steps = result.meta?.computerSteps as ComputerTaskStep[];
  assert.equal(steps.length, 2);
  assert.deepEqual(
    steps.map((step) => step.name),
    ["computer_click", "computer_click"],
  );
  const first = provider.requests[0];
  assert.ok(first);
  const toolNames = first.tools.map((item) => item.name);
  assert.deepEqual(toolNames, ["computer_batch"]);
  assert.match(first.messages[0]?.content ?? "", /流式电脑操作/);
});

test("computer_task: 子代理工具集遵循 toolMode=lite", async () => {
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { config: { toolMode: "lite" } });
  const result = await tool.run({ goal: "查看桌面" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  const names = provider.requests[0].tools.map((item) => item.name);
  assert.ok(names.includes("computer_screenshot"));
  assert.ok(names.includes("computer_click"));
  assert.ok(names.includes("computer_batch"));
  assert.equal(names.includes("computer_invoke"), false);
  assert.equal(names.includes("computer_drag"), false);
  assert.match(provider.requests[0]?.messages[0]?.content ?? "", /精简工具档/);
});

test("computer_task: manual 未批准时动作失败记录到步骤，子代理仍返回总结", async () => {
  const scripted = new ScriptedProvider([
    [
      {
        type: "tool_call",
        call: { id: "sub_click", name: "computer_click", arguments: JSON.stringify({ coordinate: [10, 20] }) },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [{ type: "text", delta: "需要先在对话框输入 /computer 批准" }, { type: "done", stopReason: "end" }],
  ]);
  const fake = fakeBackend();
  const unapprovedTool = createComputerTaskTool({
    computer: {
      botId: "bot-subagent",
      getConfig: () => ({ ...DEFAULT_COMPUTER_SETTINGS, mode: "manual" }),
      isApproved: () => false,
      backend: fake.backend,
      localOcr: false,
    },
    provider: scripted,
    model: "test-model",
    workspace: os.tmpdir(),
    visualMode: "text-only",
  });
  const result = await unapprovedTool.run({ goal: "点击测试按钮" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  assert.match(result.content, /\/computer/);
  const steps = result.meta?.computerSteps as ComputerTaskStep[];
  assert.equal(steps.length, 1);
  assert.equal(steps[0]?.state, "error");
  assert.equal(steps[0]?.errorCode, "COMPUTER_APPROVAL_REQUIRED");
  assert.equal(scripted.requests.length, 2);
});

test("computer_task: context 把主 Bot 的经验要点带进子代理上下文", async () => {
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider);
  const result = await tool.run(
    {
      goal: "在画图里画一个粉色椭圆",
      context: "画图里无填充+无边框形状不可见；拖前先 Escape 关下拉菜单。",
    },
    context(os.tmpdir()),
  );
  assert.equal(result.ok, true);
  const userMessage = String(lastRealUserMessage(provider.requests[0]?.messages)?.content ?? "");
  assert.match(userMessage, /在画图里画一个粉色椭圆/);
  assert.match(userMessage, /主助手提供的背景经验/);
  assert.match(userMessage, /无填充\+无边框形状不可见/);
});

test("computer_task: 检索工具注入子代理，frames 模式下也可见", async () => {
  const researchTool: Tool = {
    name: "knowledge_search",
    description: "查知识库",
    risk: "read",
    idempotent: true,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    async run() {
      return { ok: true, content: "画图：先选纯色填充再拖" };
    },
  };
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { visualMode: "frames", researchTools: [researchTool] });
  assert.equal((await tool.run({ goal: "查一下再画" }, context(os.tmpdir()))).ok, true);
  const names = provider.requests[0].tools.map((item) => item.name);
  assert.ok(names.includes("knowledge_search"));
  assert.ok(names.includes("computer_batch"));
  assert.match(
    String(provider.requests[0].messages[0]?.content ?? ""),
    /knowledge_search.*web_search/,
  );
});

test("computer_task: 子代理提示词内置 mspaint 速查手册", () => {
  const prompt = buildComputerSubAgentPrompt({ mode: "auto", stopHotkey: "ctrl+alt+esc", target: "local" });
  assert.match(prompt, /画图软件（mspaint）速查手册/);
  assert.match(prompt, /snapshot --brief --only buttons --grep/);
  assert.match(prompt, /右键色块设颜色 2/);
  assert.match(prompt, /Ctrl\+S 打开另存为/);
});

test("computer_task: 禁用模式直接失败且不请求模型", async () => {
  const provider = new ScriptedProvider([]);
  const fake = fakeBackend();
  const tool = createComputerTaskTool({
    computer: {
      botId: "bot-subagent",
      getConfig: () => ({ ...DEFAULT_COMPUTER_SETTINGS, mode: "disabled" }),
      isApproved: () => false,
      backend: fake.backend,
      localOcr: false,
    },
    provider,
    model: "test-model",
    workspace: os.tmpdir(),
    visualMode: "text-only",
  });
  const result = await tool.run({ goal: "点一下" }, context(os.tmpdir()));
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "COMPUTER_DISABLED");
  assert.equal(provider.requests.length, 0);
});

test("computer_task: 用户接管时中止并返回明确错误", async () => {
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "click 10 20\n" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, {
    visualMode: "frames",
    userInterrupt: () => true,
  });
  const result = await tool.run({ goal: "点击测试按钮" }, context(os.tmpdir()));
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "COMPUTER_INTERRUPTED");
});

test("computer_task: 查资料不算无进展，不会误触发熔断", async () => {
  const researchTool: Tool = {
    name: "knowledge_search",
    description: "查知识库",
    risk: "read",
    idempotent: true,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    async run() {
      return { ok: true, content: "画图：先选中椭圆再拖" };
    },
  };
  const toolCall = (id: string, name: string, args: Record<string, unknown>) => [
    { type: "tool_call" as const, call: { id, name, arguments: JSON.stringify(args) } },
    { type: "done" as const, stopReason: "tool_use" as const },
  ];
  const observe = (id: string) => toolCall(id, "computer_batch", { commands: ["screenshot"] });
  const provider = new ScriptedProvider([
    toolCall("k1", "knowledge_search", { query: "画图" }),
    toolCall("k2", "knowledge_search", { query: "椭圆" }),
    observe("s1"), observe("s2"), observe("s3"), observe("s4"),
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { researchTools: [researchTool], maxSteps: 20, maxToolCalls: 20 });
  const result = await tool.run({ goal: "画个椭圆" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  assert.equal(result.content, "完成");
});

test("computer_task: 连续只截图不动作时提前熔断，不耗满主 Bot 的步数", async () => {
  const observeStep = (id: string) => [
    {
      type: "tool_call" as const,
      call: {
        id,
        name: "computer_batch",
        arguments: JSON.stringify({ commands: ["screenshot"] }),
      },
    },
    { type: "done" as const, stopReason: "tool_use" as const },
  ];
  const provider = new ScriptedProvider([
    observeStep("s1"), observeStep("s2"), observeStep("s3"),
    observeStep("s4"), observeStep("s5"), observeStep("s6"), observeStep("s7"),
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { maxSteps: 20, maxToolCalls: 20 });
  const result = await tool.run({ goal: "画一只小猪佩奇" }, context(os.tmpdir()));
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "COMPUTER_NO_PROGRESS");
  assert.match(String(result.content), /连续 6 批只截图 \/ 快照/);
  assert.equal((result.meta?.computerSteps as ComputerTaskStep[]).length, 6);
  assert.ok(provider.requests.length <= 6, "熔断后不应继续请求模型");
});

test("computer_task: 中途有真实动作时重置观察计数，不误熔断", async () => {
  const observeStep = (id: string) => [
    {
      type: "tool_call" as const,
      call: {
        id,
        name: "computer_batch",
        arguments: JSON.stringify({ commands: ["screenshot"] }),
      },
    },
    { type: "done" as const, stopReason: "tool_use" as const },
  ];
  const actionStep = [
    {
      type: "tool_call" as const,
      call: {
        id: "a1",
        name: "computer_batch",
        arguments: JSON.stringify({ commands: ["click 10 20", "screenshot"] }),
      },
    },
    { type: "done" as const, stopReason: "tool_use" as const },
  ];
  const provider = new ScriptedProvider([
    observeStep("s1"), observeStep("s2"), observeStep("s3"),
    observeStep("s4"), observeStep("s5"), actionStep,
    observeStep("s6"), observeStep("s7"), observeStep("s8"),
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { maxSteps: 20, maxToolCalls: 20 });
  const result = await tool.run({ goal: "点击后再观察" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  assert.equal(result.content, "完成");
  assert.equal((result.meta?.computerSteps as ComputerTaskStep[]).length, 9);
});

test("summarizeToolArgs: computer_task 与 computer_* 生成可读摘要", () => {
  assert.equal(
    summarizeToolArgs("computer_task", JSON.stringify({ goal: "打开计算器" })),
    "打开计算器",
  );
  assert.equal(
    summarizeToolArgs("computer_click", JSON.stringify({ coordinate: [10, 20] })),
    "[10, 20]",
  );
  assert.equal(
    summarizeToolArgs(
      "computer_batch",
      JSON.stringify({ commands: ["click 10 20", "screenshot"] }),
    ),
    "click 10 20 ; screenshot",
  );
  assert.equal(
    normalizeToolSteps([{ name: "computer_click", state: "done", summary: "[1, 2]" }])?.length,
    1,
  );
  assert.equal(normalizeToolSteps("bad"), undefined);
});

test("computer_task: 子代理每次模型调用通过 onUsage 上报实际模型名与缓存用量", async () => {
  const provider = new ScriptedProvider([
    [
      { type: "text", delta: "完成" },
      {
        type: "usage",
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 },
      },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const calls: Array<{ model: string; at: number; usage: unknown }> = [];
  const fake = fakeBackend();
  const config: ComputerUseSettingsView = { ...DEFAULT_COMPUTER_SETTINGS, mode: "auto" };
  const tool = createComputerTaskTool({
    computer: {
      botId: "bot-subagent",
      getConfig: () => config,
      isApproved: () => true,
      backend: fake.backend,
      localOcr: false,
    },
    provider,
    model: "test-model-id",
    modelName: "test-model",
    onUsage: (call) => calls.push(call),
    workspace: os.tmpdir(),
    visualMode: "text-only",
    maxSteps: 2,
    maxToolCalls: 4,
  });
  const result = await tool.run({ goal: "查看桌面" }, context(os.tmpdir()));
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, "test-model");
  assert.ok((calls[0]?.at ?? 0) > 0);
  assert.deepEqual(calls[0]?.usage, {
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 80,
    promptCacheMissTokens: 20,
  });
});

test("computer_task: 传入的 reasoningEffort 转发给子代理模型请求", async () => {
  const provider = new ScriptedProvider([
    [{ type: "text", delta: "完成" }, { type: "done", stopReason: "end" }],
  ]);
  const { tool } = makeTool(provider, { reasoningEffort: "off" });
  await tool.run({ goal: "点一下" }, context(os.tmpdir()));
  assert.equal(provider.requests.length >= 1, true);
  assert.equal(
    (provider.requests[0] as { reasoningEffort?: string })?.reasoningEffort,
    "off",
    "子代理请求应带 reasoningEffort=off，网关据此关闭思考",
  );
});
