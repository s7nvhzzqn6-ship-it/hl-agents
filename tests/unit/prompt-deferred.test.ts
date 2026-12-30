import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type Tool } from "@hl/agent-core";
import { buildSystemPrompt, createHarness } from "@hl/harness";
import type { DeferredToolGroup } from "@hl/harness";

function fakeTool(name: string): Tool {
  return {
    name,
    description: name + " tool",
    inputSchema: { type: "object", properties: {} },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: name + " ran" };
    },
  };
}

type StepEvent =
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "text"; delta: string };

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  private readonly script: StepEvent[][];

  constructor(script: StepEvent[][]) {
    this.script = script;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const events = this.script.shift() ?? [{ type: "text" as const, delta: "done" }];
    for (const event of events) {
      if (event.type === "tool_call") {
        yield {
          type: "tool_call",
          call: { id: event.id, name: event.name, arguments: JSON.stringify(event.input) },
        };
      } else {
        yield { type: "text", delta: event.delta };
      }
    }
    yield { type: "done", stopReason: "end" };
  }
}

const baseConfig = (workspace: string) => ({
  apiKey: "fake",
  baseUrl: "http://fake",
  model: "fake",
  workspace,
  maxSteps: 8,
  maxToolCalls: 20,
  configPath: null,
});

test("prompt: 核心 prompt 精简、支持模型 profile 与工作区 AGENTS.md", () => {
  const prompt = buildSystemPrompt({
    config: baseConfig("D:/ws"),
    provider: { id: "fake", async *complete() { yield { type: "done", stopReason: "end" }; } },
    allowBash: true,
    modelProfile: "deepseek",
    workspaceInstructions: { path: "D:/ws/AGENTS.md", content: "项目规则：先读 README。" },
    deferredToolGroups: [
      { id: "openui", description: "图表/看板规范", prompt: "OPENUI-SPEC" },
    ],
  });
  assert.ok(prompt.length < 6_000, "核心 prompt 不应再包含 1.7 万字的 OpenUI 规范");
  assert.doesNotMatch(prompt, /Component Signatures|Syntax Rules/);
  assert.match(prompt, /模型执行偏好/);
  assert.match(prompt, /先思考再动手/);
  assert.match(prompt, /并行取齐信息/);
  assert.match(prompt, /并行取齐/);
  assert.match(prompt, /项目规则：先读 README/);
  assert.match(prompt, /可加载工具组/);
  assert.match(prompt, /openui：图表\/看板规范/);
  // 全局强制精简回复风格，放在提示词末尾覆盖人格里的冗长表达习惯
  assert.match(prompt, /## 回复风格（强制/);
  assert.match(prompt, /默认极简/);
  assert.match(prompt, /内容确实较多时/);
});

test("deferred tools: 默认不注入 schema，命中关键词自动加载，tool_load 也可加载", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-deferred-"));
  try {
    const groups: DeferredToolGroup[] = [
      {
        id: "browser",
        description: "浏览器工具",
        tools: ["browser_open", "browser_screenshot"],
        keywords: ["浏览器"],
      },
      {
        id: "openui",
        description: "UI 规范",
        prompt: "OPENUI-SPEC",
        keywords: ["看板"],
      },
    ];
    const provider = new ScriptedProvider([
      // 1) 未命中关键词：应看到 tool_load 与核心工具，但看不到被延迟的 browser_open
      [{ type: "text", delta: "ok" }],
      // 2) 显式 tool_load 后，下一步请求应包含 browser_open；openui prompt 注入上下文
      [
        { type: "tool_call", id: "c1", name: "tool_load", input: { name: "browser" } },
      ],
      [{ type: "text", delta: "loaded" }],
    ]);
    const { runtime } = createHarness({
      config: baseConfig(workspace),
      provider,
      allowBash: false,
      extraTools: [fakeTool("browser_open"), fakeTool("browser_screenshot")],
      deferredToolGroups: groups,
    });

    for await (const _event of runtime.run("hello", new AbortController().signal)) {
      // consume
    }
    const firstTools = provider.requests[0]!.tools.map((tool) => tool.name);
    assert.ok(firstTools.includes("tool_load"));
    assert.equal(firstTools.includes("browser_open"), false);

    for await (const _event of runtime.run("hello again", new AbortController().signal)) {
      // consume
    }
    const stillHidden = provider.requests[1]!.tools.map((tool) => tool.name);
    assert.equal(stillHidden.includes("browser_open"), false);
    const afterLoad = provider.requests[2]!.tools.map((tool) => tool.name);
    assert.ok(afterLoad.includes("browser_open"), "tool_load 后下一步请求应包含该组工具");
    assert.equal(provider.requests[2]!.messages[0]?.content.includes("OPENUI-SPEC"), false);

    // 关键词自动预加载：下一轮输入「用浏览器打开页面」
    const provider2 = new ScriptedProvider([[{ type: "text", delta: "ok" }]]);
    const { runtime: runtime2 } = createHarness({
      config: baseConfig(workspace),
      provider: provider2,
      allowBash: false,
      extraTools: [fakeTool("browser_open"), fakeTool("browser_screenshot")],
      deferredToolGroups: groups,
    });
    for await (const _event of runtime2.run("用浏览器打开页面", new AbortController().signal)) {
      // consume
    }
    const autoTools = provider2.requests[0]!.tools.map((tool) => tool.name);
    assert.ok(autoTools.includes("browser_open"), "命中关键词应自动加载 browser 组");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runtime: 连续单发 bash 多步后在请求里临时注入效率提示，不写入历史", async () => {
  const bash: Tool = {
    name: "bash",
    description: "fake bash",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    risk: "destructive",
    idempotent: false,
    parallelSafe: true,
    async run() {
      return { ok: true, content: "ok" };
    },
  };
  const tools = new ToolRegistry();
  tools.register(bash);
  const provider = new ScriptedProvider([
    [{ type: "tool_call", id: "c1", name: "bash", input: { command: "a" } }],
    [{ type: "tool_call", id: "c2", name: "bash", input: { command: "b" } }],
    [{ type: "tool_call", id: "c3", name: "bash", input: { command: "c" } }],
    [{ type: "text", delta: "done" }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 20,
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }
  // 首次任务请求就注入“先思考再并行取信息”的临时提示；第 2 次请求叠加单发提醒
  const initial = provider.requests[0]!.messages.at(-1);
  assert.equal(initial?.role, "user");
  assert.match(initial?.content ?? "", /先思考再并行取信息/);
  assert.match(initial?.content ?? "", /多个 tool_calls/);
  assert.doesNotMatch(JSON.stringify(provider.requests[0]!.messages), /执行效率提示/);
  const firstHint = provider.requests[1]!.messages.at(-1);
  assert.equal(firstHint?.role, "user");
  assert.match(firstHint?.content ?? "", /以下是系统注入的上下文/);
  assert.match(firstHint?.content ?? "", /执行效率提示/);
  assert.match(firstHint?.content ?? "", /一次发出多个 tool_calls/);
  const escalated = provider.requests[3]!.messages.at(-1);
  assert.match(escalated?.content ?? "", /已连续 3 轮每次只调用 1 个工具/);
  // 真实 user 消息保持原样；提示只存在于请求副本，不污染持久消息
  assert.equal(provider.requests[3]!.messages[1]?.content, "go");
  assert.doesNotMatch(JSON.stringify(runtime.snapshotMessages()), /执行效率提示/);
  assert.doesNotMatch(JSON.stringify(runtime.snapshotMessages()), /先思考再并行取信息/);
});

test("deferred tools: 未加载直接调用会提示先 tool_load", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-deferred-gate-"));
  try {
    const provider = new ScriptedProvider([
      [{ type: "tool_call", id: "c1", name: "browser_open", input: {} }],
      [{ type: "text", delta: "done" }],
    ]);
    const { runtime } = createHarness({
      config: baseConfig(workspace),
      provider,
      allowBash: false,
      extraTools: [fakeTool("browser_open")],
      deferredToolGroups: [
        { id: "browser", description: "浏览器工具", tools: ["browser_open"] },
      ],
    });
    const results: Array<{ ok: boolean; code?: string; content: string }> = [];
    for await (const event of runtime.run("直接调用", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({ ok: event.result.ok, code: event.result.error?.code, content: event.result.content });
      }
    }
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.code, "TOOL_NOT_LOADED");
    assert.match(results[0]?.content ?? "", /tool_load\(name="browser"\)/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
