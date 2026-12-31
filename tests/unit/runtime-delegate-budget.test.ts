import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type Tool } from "@hl/agent-core";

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
