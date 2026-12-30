import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type Tool } from "@hl/agent-core";
import { createBashTool, createEditTool, createHarness, createReadTool, createWriteTool } from "@hl/harness";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MultiCallProvider implements Provider {
  readonly id = "multi-call";
  readonly requests: CompletionRequest[] = [];
  private readonly calls: Array<{ id: string; name: string; arguments: string; waitMs: number }>;
  constructor(
    calls: Array<{ id: string; name: string; arguments: string; waitMs: number }>,
  ) {
    this.calls = calls;
  }
  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      for (const call of this.calls) {
        await delay(call.waitMs);
        yield {
          type: "tool_call",
          call: { id: call.id, name: call.name, arguments: call.arguments },
        };
      }
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "done" };
    yield { type: "done", stopReason: "end" };
  }
}

function trackingTool(
  name: string,
  state: { active: number; maxActive: number; runs: string[] },
  options: {
    delayMs: number;
    risk?: Tool["risk"];
    idempotent?: boolean;
    parallelSafe?: boolean;
    parallelSafeForInput?: Tool["parallelSafeForInput"];
    parallelKey?: Tool["parallelKey"];
  },
): Tool {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    risk: options.risk ?? "read",
    idempotent: options.idempotent ?? true,
    ...(options.parallelSafe !== undefined ? { parallelSafe: options.parallelSafe } : {}),
    ...(options.parallelSafeForInput ? { parallelSafeForInput: options.parallelSafeForInput } : {}),
    ...(options.parallelKey ? { parallelKey: options.parallelKey } : {}),
    async run() {
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      state.runs.push(name);
      await delay(options.delayMs);
      state.active -= 1;
      return { ok: true, content: name + " result" };
    },
  };
}

test("runtime: 同一批只读/并行安全工具调用并发执行且消息保持调用顺序", async () => {
  const state = { active: 0, maxActive: 0, runs: [] as string[] };
  const tools = new ToolRegistry();
  tools.register(trackingTool("slow_first", state, { delayMs: 120 }));
  tools.register(trackingTool("fast_second", state, { delayMs: 20 }));
  tools.register(trackingTool("bash", state, { delayMs: 90, risk: "destructive", idempotent: false, parallelSafe: true }));

  const provider = new MultiCallProvider([
    { id: "c1", name: "slow_first", arguments: "{}", waitMs: 0 },
    { id: "c2", name: "fast_second", arguments: "{}", waitMs: 0 },
    { id: "c3", name: "bash", arguments: "{}", waitMs: 0 },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
  });

  const resultOrder: string[] = [];
  for await (const event of runtime.run("parallel", new AbortController().signal)) {
    if (event.type === "tool_result") resultOrder.push(event.call.id);
  }

  assert.equal(state.maxActive, 3, "三条可并行调用应同时执行");
  assert.deepEqual([...resultOrder].sort(), ["c1", "c2", "c3"]);
  const messages = provider.requests[1]?.messages ?? [];
  const assistantIndex = messages.findIndex((message) => message.toolCalls?.length === 3);
  assert.ok(assistantIndex >= 0, "assistant 消息应包含全部 tool_calls");
  assert.deepEqual(
    messages.slice(assistantIndex + 1, assistantIndex + 4).map((message) => message.toolCallId),
    ["c1", "c2", "c3"],
    "tool 消息必须按调用顺序写入历史（即使先完成的调用更靠后）",
  );
});

test("runtime: 写操作/需审批工具不并发，退回串行执行", async () => {
  const state = { active: 0, maxActive: 0, runs: [] as string[] };
  const tools = new ToolRegistry();
  tools.register(trackingTool("write_a", state, { delayMs: 40, risk: "write", idempotent: false }));
  tools.register(trackingTool("write_b", state, { delayMs: 40, risk: "write", idempotent: false }));
  tools.register(trackingTool("bash_a", state, { delayMs: 40, risk: "destructive", idempotent: false, parallelSafe: true }));

  const provider = new MultiCallProvider([
    { id: "w1", name: "write_a", arguments: "{}", waitMs: 0 },
    { id: "w2", name: "write_b", arguments: "{}", waitMs: 0 },
    { id: "b1", name: "bash_a", arguments: "{}", waitMs: 0 },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
    approveTool: async () => true,
  });

  for await (const _event of runtime.run("serial", new AbortController().signal)) {
    // consume
  }
  assert.equal(state.maxActive, 1, "写操作和需要审批的工具必须串行");
  assert.deepEqual(state.runs, ["write_a", "write_b", "bash_a"]);
});

test("bash 工具显式声明可并行，供同批并发探测使用", () => {
  const tool = createBashTool({ allowed: true });
  assert.equal(tool.parallelSafe, true);
});

test("runtime: parallelSafeForInput 按调用参数决定并发（GET 并行、POST 串行）", async () => {
  const isGet = (input: unknown) =>
    Boolean(input && typeof input === "object" && (input as { method?: string }).method === "GET");

  const getState = { active: 0, maxActive: 0, runs: [] as string[] };
  const getTools = new ToolRegistry();
  getTools.register(
    trackingTool("http_request", getState, {
      delayMs: 50,
      risk: "write",
      idempotent: false,
      parallelSafeForInput: isGet,
    }),
  );
  const getProvider = new MultiCallProvider([
    { id: "g1", name: "http_request", arguments: JSON.stringify({ method: "GET", url: "https://a.test" }), waitMs: 0 },
    { id: "g2", name: "http_request", arguments: JSON.stringify({ method: "GET", url: "https://b.test" }), waitMs: 0 },
  ]);
  const getRuntime = new AgentRuntime({
    provider: getProvider,
    model: "primary",
    tools: getTools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
  });
  for await (const _event of getRuntime.run("并行读", new AbortController().signal)) {
    // consume
  }
  assert.equal(getState.maxActive, 2, "多个 GET 应按输入判定为可并行");

  const postState = { active: 0, maxActive: 0, runs: [] as string[] };
  const postTools = new ToolRegistry();
  postTools.register(
    trackingTool("http_request", postState, {
      delayMs: 30,
      risk: "write",
      idempotent: false,
      parallelSafeForInput: isGet,
    }),
  );
  const postProvider = new MultiCallProvider([
    { id: "p1", name: "http_request", arguments: JSON.stringify({ method: "POST", url: "https://a.test" }), waitMs: 0 },
    { id: "p2", name: "http_request", arguments: JSON.stringify({ method: "DELETE", url: "https://b.test" }), waitMs: 0 },
  ]);
  const postRuntime = new AgentRuntime({
    provider: postProvider,
    model: "primary",
    tools: postTools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
  });
  for await (const _event of postRuntime.run("顺序写", new AbortController().signal)) {
    // consume
  }
  assert.equal(postState.maxActive, 1, "POST/DELETE 等写方法仍应串行");
});

test("runtime: 常用文件工具支持并行，但同路径调用按顺序串行", async () => {
  const write = createWriteTool();
  const edit = createEditTool();
  const read = createReadTool();
  assert.equal(write.parallelSafe, true);
  assert.equal(edit.parallelSafe, true);
  assert.equal(read.parallelKey?.({ path: "src\\a.ts" }), "path:src/a.ts");
  assert.equal(write.parallelKey?.({ path: "./src//a.ts" }), "path:src/a.ts");
  assert.equal(edit.parallelKey?.({ path: "src\\a.ts" }), "path:src/a.ts");

  const active = new Map<string, number>();
  const state = { maxActive: 0, overlapSame: false, order: [] as string[] };
  const tools = new ToolRegistry();
  // 用专用实现记录不同路径的并发度与同路径是否重叠
  tools.replaceAll([
    {
      name: "write",
      description: "write",
      inputSchema: { type: "object" },
      risk: "write",
      idempotent: true,
      parallelSafe: true,
      parallelKey: (input) => "path:" + String((input as { path?: string }).path ?? ""),
      async run(raw) {
        const path = String((raw as { path?: string }).path ?? "");
        const current = (active.get(path) ?? 0) + 1;
        active.set(path, current);
        const total = [...active.values()].reduce((sum, value) => sum + value, 0);
        state.maxActive = Math.max(state.maxActive, total);
        if (current > 1) state.overlapSame = true;
        state.order.push("start:" + path);
        await delay(40);
        state.order.push("end:" + path);
        active.set(path, (active.get(path) ?? 1) - 1);
        return { ok: true, content: path };
      },
    },
  ]);
  const provider = new MultiCallProvider([
    { id: "a1", name: "write", arguments: JSON.stringify({ path: "a" }), waitMs: 0 },
    { id: "b1", name: "write", arguments: JSON.stringify({ path: "b" }), waitMs: 0 },
    { id: "a2", name: "write", arguments: JSON.stringify({ path: "a" }), waitMs: 0 },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
  });
  for await (const _event of runtime.run("并行写", new AbortController().signal)) {
    // consume
  }
  assert.equal(state.maxActive, 2, "不同路径应并行");
  assert.equal(state.overlapSame, false, "同路径调用不能重叠执行");
  assert.equal(state.order.indexOf("end:a") < state.order.indexOf("start:a", state.order.indexOf("start:a") + 1), true);
});





test("runtime: 边说边执行时模型文本继续输出，动作在后台串行完成", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "stream_action",
    description: "stream action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run() { started += 1; await gate; return { ok: true, content: "done" }; },
  });
  const provider: Provider = {
    id: "talking",
    async *complete(): AsyncIterable<ProviderEvent> {
      yield { type: "text", delta: "第一行\n" };
      await delay(30);
      yield { type: "text", delta: "仍在说明\n" };
      release?.();
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider, model: "m", tools, systemPrompt: "t", workspace: os.tmpdir(),
    streamActionLine: (line) => (line === "第一行" ? { name: "stream_action" } : null),
    concurrentStreamActions: true,
  });
  const events: string[] = [];
  for await (const event of runtime.run("go", new AbortController().signal)) {
    events.push(event.type === "text" ? "text:" + event.delta.trim() : event.type);
  }
  const talkingAt = events.indexOf("text:仍在说明");
  const resultAt = events.indexOf("tool_result");
  assert.equal(started, 1);
  assert.ok(talkingAt >= 0 && resultAt >= 0 && talkingAt < resultAt, "文本应在动作完成前继续输出");
});


test("runtime: 行式 planner 循环处理无换行尾行并在 done 时结束", async () => {
  let calls = 0;
  let executed = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "stream_action",
    description: "stream action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run() { executed += 1; return { ok: true, content: "ok" }; },
  });
  const provider: Provider = {
    id: "planner",
    async *complete(): AsyncIterable<ProviderEvent> {
      calls += 1;
      if (calls === 1) yield { type: "text", delta: "click 1 1" };
      else yield { type: "text", delta: "done" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider, model: "m", tools, systemPrompt: "t", workspace: os.tmpdir(),
    streamActionLine: (line) => (line === "click 1 1" ? { name: "stream_action" } : null),
    streamDoneLine: (line) => line === "done",
    streamPlannerLoop: true,
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) { /* consume */ }
  assert.equal(executed, 1, "无换行的尾行也要执行一次");
  assert.equal(calls, 2, "带着观察结果继续下一轮，直到 done");
});

test("runtime: 用户接管时在途流式动作被丢弃", async () => {
  let executed = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "stream_action",
    description: "stream action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run() { executed += 1; return { ok: true, content: "ok" }; },
  });
  const provider: Provider = {
    id: "interrupt",
    async *complete(): AsyncIterable<ProviderEvent> {
      yield { type: "text", delta: "click 1 1\n" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider, model: "m", tools, systemPrompt: "t", workspace: os.tmpdir(),
    streamActionLine: () => ({ name: "stream_action", input: {} }),
    userInterrupt: () => true,
  });
  let interrupted = false;
  for await (const event of runtime.run("go", new AbortController().signal)) {
    if (event.type === "error" && event.code === "INTERRUPTED") interrupted = true;
  }
  assert.equal(executed, 0);
  assert.equal(interrupted, true);
});

test("runtime: 每轮流式动作最多执行 8 条", async () => {
  let executed = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "stream_action",
    description: "stream action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run() { executed += 1; return { ok: true, content: "ok" }; },
  });
  const provider: Provider = {
    id: "long-stream",
    async *complete(): AsyncIterable<ProviderEvent> {
      for (let i = 0; i < 12; i += 1) yield { type: "text", delta: "click 1 1\n" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider, model: "m", tools, systemPrompt: "t", workspace: os.tmpdir(),
    streamActionLine: (line) => (line ? { name: "stream_action", input: {} } : null),
  });
  let budgetError = false;
  for await (const event of runtime.run("go", new AbortController().signal)) {
    if (event.type === "error" && event.code === "TOOL_BUDGET") budgetError = true;
  }
  assert.equal(executed, 8);
  assert.equal(budgetError, true);
});

test("runtime: 用户输入命中本地快捷命令时不请求模型", async () => {
  const executed: string[] = [];
  let providerCalls = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "local_action",
    description: "local action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run(input) {
      executed.push(String((input as { line?: string }).line ?? ""));
      return { ok: true, content: "本地执行完成" };
    },
  });
  const provider: Provider = {
    id: "should-not-be-called",
    async *complete(): AsyncIterable<ProviderEvent> {
      providerCalls += 1;
      yield { type: "text", delta: "不应到达" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider, model: "fast", tools, systemPrompt: "test", workspace: os.tmpdir(),
    localCommand: (text) => (text === "go" ? { name: "local_action", input: { line: text } } : null),
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) { /* consume */ }
  assert.deepEqual(executed, ["go"]);
  assert.equal(providerCalls, 0);
});

test("runtime: 流式动作在文本行结束时立即执行，不等模型回复完成", async () => {
  const executedAt: number[] = [];
  let providerFinishedAt = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: "stream_action",
    description: "stream action",
    inputSchema: { type: "object" },
    risk: "write",
    idempotent: false,
    async run(input) {
      executedAt.push(Date.now());
      return { ok: true, content: "done " + String((input as { line?: string }).line ?? "") };
    },
  });
  const provider: Provider = {
    id: "stream-text",
    async *complete(): AsyncIterable<ProviderEvent> {
      yield { type: "text", delta: "first line\n" };
      await delay(80);
      yield { type: "text", delta: "second line\n" };
      await delay(80);
      providerFinishedAt = Date.now();
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "stream-model",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
    streamActionLine: (line) => ({ name: "stream_action", input: { line } }),
  });
  for await (const _event of runtime.run("stream", new AbortController().signal)) {
    // consume
  }
  assert.equal(executedAt.length, 2, "两行动作都应执行");
  assert.ok(
    executedAt[0]! < providerFinishedAt,
    "首行动作必须在模型生成完成前执行",
  );
});

class ParallelToolProvider implements Provider {
  readonly id = "parallel-tool";
  readonly requests: CompletionRequest[] = [];
  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: "tool_call",
        call: {
          id: "call-parallel",
          name: "parallel",
          arguments: JSON.stringify({
            calls: [
              { tool: "slow_a", arguments: {} },
              { tool: "slow_b", arguments: {} },
            ],
          }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "done" };
    yield { type: "done", stopReason: "end" };
  }
}

test("parallel 工具一次提交的多个独立子调用并发执行并汇总结果", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-parallel-"));
  try {
    const state = { active: 0, maxActive: 0, runs: [] as string[] };
    const provider = new ParallelToolProvider();
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 3,
        maxToolCalls: 10,
        configPath: null,
      },
      provider,
      allowBash: false,
      extraTools: [
        trackingTool("slow_a", state, { delayMs: 120 }),
        trackingTool("slow_b", state, { delayMs: 120 }),
      ],
    });
    const texts: string[] = [];
    const toolResults = [];
    for await (const event of runtime.run("parallel", new AbortController().signal)) {
      if (event.type === "text") texts.push(event.delta);
      if (event.type === "tool_result") toolResults.push(event);
    }
    assert.equal(state.maxActive, 2, "parallel 工具内的子调用应并发");
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0]?.result.ok, true);
    assert.match(toolResults[0]?.result.content ?? "", /slow_a result/);
    assert.match(toolResults[0]?.result.content ?? "", /slow_b result/);
    assert.ok(texts.join("").includes("done"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});


test("runtime: 模型不能调用 hidden 工具，本地行命令仍可执行同一工具", async () => {
  const state = { active: 0, maxActive: 0, runs: [] as string[] };
  const tools = new ToolRegistry();
  const hidden = trackingTool("computer_batch", state, { delayMs: 0 });
  hidden.hidden = true;
  tools.register(hidden);

  // 场景一：模型直接喊出 hidden 工具名，应被挡回，run 不执行
  const provider = new MultiCallProvider([
    { id: "h1", name: "computer_batch", arguments: "{}", waitMs: 0 },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
  });
  const results = [] as Array<{ ok: boolean; content: string; code?: string }>;
  for await (const event of runtime.run("draw", new AbortController().signal)) {
    if (event.type === "tool_result") {
      results.push({
        ok: event.result.ok,
        content: event.result.content,
        code: event.result.error?.code,
      });
    }
  }
  assert.equal(results.length, 1);
  assert.equal(results[0]?.ok, false);
  assert.equal(results[0]?.code, "HIDDEN_TOOL");
  assert.match(results[0]?.content ?? "", /computer_task/);
  assert.equal(state.runs.length, 0, "hidden 工具不应被模型调用执行");

  // 场景二：本地行命令解析成同一 hidden 工具，应正常执行
  const localTools = new ToolRegistry();
  const localTool = trackingTool("computer_batch", state, { delayMs: 0 });
  localTool.hidden = true;
  localTools.register(localTool);
  const localProvider = new MultiCallProvider([]);
  const localRuntime = new AgentRuntime({
    provider: localProvider,
    model: "primary",
    tools: localTools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 10,
    localCommand: (text) => (text.trim() === "batch" ? { name: "computer_batch" } : null),
  });
  let localOk = false;
  for await (const event of localRuntime.run("batch", new AbortController().signal)) {
    if (event.type === "tool_result") localOk = event.result.ok;
  }
  assert.equal(localOk, true, "本地行命令应能执行 hidden 工具");
  assert.equal(state.runs.length, 1);
});
