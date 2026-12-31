import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { TurnView } from "@hl/contracts";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";
import { LearningStore, shouldReflect } from "@hl/host";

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

test("runtime friction: repeated same-tool failures inject a hint and log once triggered", async () => {
  const provider = new ScriptedProvider((index) => {
    if (index < 2) {
      return [callEvent(index, "flaky", { attempt: index }), { type: "done", stopReason: "tool_use" }];
    }
    // 两次失败后，第 3 次请求（index=2）应带上重复受阻提示
    return [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }];
  });
  const tools = new ToolRegistry();
  const flaky: Tool = {
    name: "flaky",
    description: "always fails",
    inputSchema: { type: "object", properties: { attempt: { type: "number" } } },
    risk: "read",
    idempotent: true,
    async run() {
      return {
        ok: false,
        content: "Boom happened",
        error: { code: "BOOM", message: "boom", retryable: false },
      };
    },
  };
  tools.register(flaky);
  const logs: Array<Record<string, unknown>> = [];
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 8,
    logger: (event) => logs.push(event),
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("try it", new AbortController().signal)) events.push(event);
  assert.equal(provider.requests.length, 3);
  const third = JSON.stringify(provider.requests[2]?.messages);
  assert.match(third, /【重复受阻】同类失败已出现 2 次（flaky\/BOOM）/);
  const frictionLog = logs.find((entry) => entry.event === "runtime.friction");
  assert.ok(frictionLog);
  assert.equal(frictionLog.kind, "repeated_failure");
  assert.equal(frictionLog.count, 2);
  assert.equal(frictionLog.tool, "flaky");
  assert.equal(frictionLog.code, "BOOM");
  assert.equal(events.some((event) => event.type === "done"), true);
});

test("runtime friction: same exact call repeated 3 times triggers repeated_call hint", async () => {
  let contentSeq = 0;
  const provider = new ScriptedProvider((index) => {
    if (index < 3) {
      return [callEvent(index, "read", { path: "a.txt" }), { type: "done", stopReason: "tool_use" }];
    }
    return [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }];
  });
  const tools = new ToolRegistry();
  tools.register({
    name: "read",
    description: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    risk: "read",
    idempotent: true,
    async run() {
      contentSeq += 1;
      return { ok: true, content: `content ${contentSeq}` };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 8,
  });
  for await (const _event of runtime.run("read it", new AbortController().signal)) {
    // drain
  }
  const fourth = JSON.stringify(provider.requests[3]?.messages);
  assert.match(fourth, /【重复受阻】相同工具调用已重复 3 次（read）/);
});

function turnWithTools(tools: TurnView["tools"]): TurnView {
  const now = Date.now();
  return {
    id: "turn-friction",
    botId: "main",
    clientTurnId: "client-1",
    status: "done",
    startedAt: now - 1_000,
    endedAt: now,
    steps: 2,
    user: { id: "u1", role: "user", content: "do task", createdAt: now - 1_000 },
    assistant: { id: "a1", role: "assistant", content: "ok", createdAt: now },
    tools,
  };
}

test("learning: friction signal from repeated objective failures enables reflection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-friction-"));
  try {
    const store = new LearningStore(root);
    const trace = await store.recordTurn(
      "main",
      turnWithTools([
        { callId: "c1", name: "bash", state: "error", errorCode: "EXIT_1" },
        { callId: "c2", name: "bash", state: "error", errorCode: "EXIT_1" },
      ]),
    );
    assert.ok(trace);
    assert.ok(trace.signals.includes("friction"));
    assert.equal(shouldReflect(trace), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("learning: guard rejection repeated twice sets friction signal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-friction-"));
  try {
    const store = new LearningStore(root);
    const trace = await store.recordTurn(
      "main",
      turnWithTools([
        { callId: "c1", name: "bash", state: "error", errorCode: "SKILL_WRAPPER_PREFERRED" },
        { callId: "c2", name: "bash", state: "done", errorCode: "SKILL_WRAPPER_PREFERRED" },
      ]),
    );
    assert.ok(trace);
    assert.ok(trace.signals.includes("friction"));
    assert.equal(trace.skillGuardRejections, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("learning: repeated skill guard rejections generate a pending skill improvement draft", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-skill-friction-"));
  try {
    const store = new LearningStore(root);
    const guardPreview =
      "SKILL_WRAPPER_PREFERRED: 这条命令命中了已加载技能「device」已覆盖的能力，但用了底层/替代写法。\n" +
      "技能：device\n" +
      "检测到禁用写法：adr。\n" +
      "请优先使用技能提供的封装命令：ndclish / ndopencli";
    for (let index = 1; index <= 2; index += 1) {
      const trace = await store.recordTurn("main", {
        ...turnWithTools([
          { callId: `c${index}`, name: "bash", state: "error", errorCode: "SKILL_WRAPPER_PREFERRED", preview: guardPreview },
        ]),
        id: `turn-skill-guard-${index}`,
      });
      assert.ok(trace);
      assert.deepEqual(trace.skillGuardFriction, [
        { skill: "device", code: "SKILL_WRAPPER_PREFERRED", count: 1 },
      ]);
    }
    const drafts = await store.listSkillDrafts("main");
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.kind, "improve");
    assert.equal(drafts[0]!.targetSkill, "device");
    assert.equal(drafts[0]!.name, "device-improve");
    assert.match(drafts[0]!.description, /门禁误拦/);
    assert.match(drafts[0]!.body, /## 触发条件/);
    assert.match(drafts[0]!.body, /adr/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("learning: worker subagent guard rejections are counted for post-task skill reflection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-friction-"));
  try {
    const store = new LearningStore(root);
    const trace = await store.recordTurn(
      "main",
      turnWithTools([
        {
          callId: "d1",
          name: "delegate_task",
          state: "done",
          steps: [
            {
              name: "bash",
              state: "error",
              errorCode: "SKILL_WRAPPER_PREFERRED",
              preview: "SKILL_WRAPPER_PREFERRED\n技能：device\n检测到禁用写法：adr",
            },
            {
              name: "bash",
              state: "error",
              errorCode: "SKILL_SCRIPT_PREFERRED",
              preview: "SKILL_SCRIPT_PREFERRED\n技能：device",
            },
            { name: "bash", state: "done" },
          ],
        },
      ]),
    );
    assert.ok(trace);
    assert.equal(trace.skillGuardRejections, 2);
    assert.ok(trace.signals.includes("friction"));
    assert.equal(shouldReflect(trace), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
