import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type Tool } from "@hl/agent-core";
import { createHarness } from "@hl/harness";
import { DELEGATE_TASK_TOOL_NAME } from "@hl/contracts";

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  private readonly responder: (index: number) => ProviderEvent[];

  constructor(responder: (index: number) => ProviderEvent[]) {
    this.responder = responder;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const index = this.requests.length;
    this.requests.push(request);
    for (const event of this.responder(index)) yield event;
  }
}

function callEvent(step: number, name: string, args: unknown): ProviderEvent {
  return {
    type: "tool_call",
    call: { id: `call-${step}`, name, arguments: JSON.stringify(args) },
  };
}

function stubTool(name: string, risk: Tool["risk"], onRun?: (input: unknown) => void): Tool {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    risk,
    idempotent: risk === "read",
    async run(input: unknown) {
      onRun?.(input);
      return { ok: true, content: `${name} ok` };
    },
  };
}

test("delegate budget: 只读 bash 检查不计入直接执行预算，不会被 DELEGATE_REQUIRED 拦截", async () => {
  const executed: string[] = [];
  const provider = new ScriptedProvider((index) => {
    if (index < 6) {
      return [
        callEvent(index, "bash", { command: `cd /d/code/x && grep -rn needle${index} . | head -20` }),
        { type: "done", stopReason: "tool_use" },
      ];
    }
    return [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }];
  });
  const tools = new ToolRegistry();
  tools.register(stubTool("delegate_task", "read"));
  tools.register(
    stubTool("bash", "write", (input) => {
      executed.push((input as { command?: string }).command ?? "");
    }),
  );
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 20,
    maxToolCalls: 20,
  });
  for await (const _event of runtime.run("read things", new AbortController().signal)) {
    // drain
  }
  assert.equal(executed.length, 6, "all six read-only bash calls must actually run");
  const lastRequest = JSON.stringify(provider.requests[provider.requests.length - 1]?.messages);
  assert.doesNotMatch(lastRequest, /DELEGATE_REQUIRED/);
});

test("delegate budget: 真实执行类 bash 达到 6 次硬上限后触发 DELEGATE_REQUIRED", async () => {
  const executed: string[] = [];
  const provider = new ScriptedProvider((index) => {
    if (index < 8) {
      return [
        callEvent(index, "bash", { command: `git commit -m "step-${index}"` }),
        { type: "done", stopReason: "tool_use" },
      ];
    }
    return [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }];
  });
  const tools = new ToolRegistry();
  tools.register(stubTool("delegate_task", "read"));
  tools.register(
    stubTool("bash", "write", (input) => {
      executed.push((input as { command?: string }).command ?? "");
    }),
  );
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 20,
    maxToolCalls: 20,
  });
  for await (const _event of runtime.run("mutate things", new AbortController().signal)) {
    // drain
  }
  assert.equal(executed.length, 6, "only first six mutating calls execute; 7th+ are blocked");
  const lastRequest = JSON.stringify(provider.requests[provider.requests.length - 1]?.messages);
  assert.match(lastRequest, /DELEGATE_REQUIRED/);
});

test("delegate flow: 主模型直接执行到上限触发 DELEGATE_REQUIRED 后改用 delegate_task 完成", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-flow-"));
  try {
    const main = new ScriptedProvider((index) => {
      if (index < 6) {
        return [
          callEvent(index, "bash", { command: "exit 1" }),
          { type: "done", stopReason: "tool_use" },
        ];
      }
      if (index === 6) {
        // 第 7 次直接执行应被预算拦截；下一轮模型看到 DELEGATE_REQUIRED 后改用子代理
        return [
          callEvent(index, "bash", { command: "exit 1" }),
          { type: "done", stopReason: "tool_use" },
        ];
      }
      if (index === 7) {
        return [
          {
            type: "tool_call",
            call: {
              id: "call-delegate-flow",
              name: DELEGATE_TASK_TOOL_NAME,
              arguments: JSON.stringify({ task: "完成剩余步骤", mode: "execute" }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ];
      }
      return [{ type: "text", delta: "子代理已完成剩余任务。" }, { type: "done", stopReason: "end" }];
    });
    const exec = new ScriptedProvider(() => [
      { type: "text", delta: "剩余步骤执行完成" },
      { type: "done", stopReason: "end" },
    ]);
    const harness = createHarness({
      config: {
        apiKey: "",
        baseUrl: "http://127.0.0.1:1",
        model: "main-model",
        workspace,
        maxSteps: 20,
        maxToolCalls: 32,
        maxContextChars: 60_000,
        configPath: null,
      },
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const events = [];
    for await (const event of harness.runtime.run("跑多步骤任务", new AbortController().signal)) {
      events.push(event);
    }
    const blocked = events.find(
      (event) => event.type === "tool_result" && event.result.error?.code === "DELEGATE_REQUIRED",
    );
    assert.ok(blocked, "7th direct action should be blocked with DELEGATE_REQUIRED");
    const afterBlock = JSON.stringify(main.requests[7]?.messages);
    assert.match(afterBlock, /DELEGATE_REQUIRED/);
    assert.ok(exec.requests.length >= 1, "delegate_task should run execution worker after budget block");
    const finalText = events
      .filter((event) => event.type === "text")
      .map((event) => event.delta)
      .join("");
    assert.match(finalText, /子代理已完成剩余任务/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
