import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";

class RepeatExploreProvider implements Provider {
  readonly id = "repeat-explore";
  readonly requests: CompletionRequest[] = [];
  private step = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    this.step += 1;
    // 每步并行发两个只读查看调用，模拟模型陷入反复翻文档的循环
    yield {
      type: "tool_call",
      call: {
        id: `ls-${this.step}-a`,
        name: "bash",
        arguments: JSON.stringify({ command: "ls -la docs" }),
      },
    };
    yield {
      type: "tool_call",
      call: {
        id: `ls-${this.step}-b`,
        name: "bash",
        arguments: JSON.stringify({ command: "sed -n '1,80p' docs/guide.md" }),
      },
    };
    yield { type: "done", stopReason: "tool_use" };
  }
}

test("runtime: 连续只读查资料循环会被提醒并中止，不再拖到工具预算耗尽", async () => {
  const provider = new RepeatExploreProvider();
  const tools = new ToolRegistry();
  let executed = 0;
  const bash: Tool = {
    name: "bash",
    description: "fake bash",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    risk: "destructive",
    idempotent: false,
    parallelSafe: true,
    async run() {
      executed += 1;
      return { ok: true, content: "file content" };
    },
  };
  tools.register(bash);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 100,
    maxToolCalls: 200,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("do the task", new AbortController().signal)) {
    events.push(event);
  }
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.code, "NO_PROGRESS");
  assert.ok(executed <= 24, `只读调用执行数应被封顶，实际 ${executed}`);
  assert.ok(provider.requests.length <= 15, `模型请求数应被限制，实际 ${provider.requests.length}`);
  const warned = provider.requests.some((request) =>
    JSON.stringify(request.messages).includes("停滞警告"),
  );
  assert.equal(warned, true, "达到阈值后应在请求里注入停滞警告");
});

class CommandSequenceProvider implements Provider {
  readonly id = "command-sequence";
  readonly requests: CompletionRequest[] = [];
  private step = 0;
  private readonly commands: readonly string[];

  constructor(commands: readonly string[]) {
    this.commands = commands;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const command = this.commands[this.step % this.commands.length]!;
    this.step += 1;
    yield {
      type: "tool_call",
      call: {
        id: `cmd-${this.step}`,
        name: "bash",
        arguments: JSON.stringify({ command }),
      },
    };
    yield { type: "done", stopReason: "tool_use" };
  }
}

function bashTool(onRun: () => void): Tool {
  return {
    name: "bash",
    description: "fake bash",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    risk: "destructive",
    idempotent: false,
    parallelSafe: true,
    async run() {
      onRun();
      return { ok: true, content: "ok" };
    },
  };
}

test("runtime: 设备 CLI 只读查询（show/dump/nr cat）也计入空转并会被中止", async () => {
  const provider = new CommandSequenceProvider([
    'cd /root/code/liushai/ceshi && source scripts/aliases.sh >/dev/null 2>&1; ndclish 213 "show global hzbs info" 2>&1 | head -20',
    'cd /root/code/liushai/ceshi && source scripts/aliases.sh >/dev/null 2>&1; ndopencli 213 "show sigsummary main" 2>&1 | tail -20',
    'cd /root/code/liushai/ceshi && source scripts/aliases.sh >/dev/null 2>&1; nr exec 213 "cat /proc/uptime" 2>&1 | tail -2',
    "cd /root/code/liushai/ceshi && source scripts/aliases.sh >/dev/null 2>&1; nzt dump ethPortStats --device 213 2>&1 | head -20",
  ]);
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register(bashTool(() => { executed += 1; }));
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 100,
    maxToolCalls: 200,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("查设备状态", new AbortController().signal)) {
    events.push(event);
  }
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.code, "NO_PROGRESS");
  assert.ok(executed <= 24, `只读设备查询应被封顶，实际 ${executed}`);
});

test("runtime: 会改设备状态的 CLI 命令不算只读查看，不会误触发 NO_PROGRESS", async () => {
  const provider = new CommandSequenceProvider([
    'cd /root/code/liushai/ceshi && source scripts/aliases.sh >/dev/null 2>&1; ndclish 213 "set global hzbs enable" 2>&1 | tail -2',
  ]);
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register(bashTool(() => { executed += 1; }));
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 200,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("打开开关", new AbortController().signal)) {
    events.push(event);
  }
  const error = events.find((event) => event.type === "error");
  assert.notEqual(error?.type === "error" ? error.code : undefined, "NO_PROGRESS");
  assert.ok(executed >= 5, `写命令应被正常执行，实际 ${executed}`);
});
