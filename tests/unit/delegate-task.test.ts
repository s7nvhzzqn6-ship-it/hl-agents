import { test } from "vitest";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent, UsageCall } from "@hl/ai";
import { createHarness, type DelegateBackgroundResult, type DelegateProgressUpdate } from "@hl/harness";
import { ActionGateStore } from "@hl/host";
import { DELEGATE_TASK_TOOL_NAME } from "@hl/contracts";

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: Array<{ model: string; toolNames: string[]; system: string; messages: unknown }> = [];
  private readonly steps: ProviderEvent[][];

  constructor(steps: ProviderEvent[][]) {
    this.steps = steps.map((step) => [...step]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages.find((message) => message.role === "system")?.content;
    this.requests.push({
      model: request.model,
      toolNames: (request.tools ?? []).map((tool) => tool.name).sort(),
      system: typeof system === "string" ? system : "",
      messages: request.messages,
    });
    const step = this.steps.shift();
    if (!step) throw new Error("ScriptedProvider: no scripted step left");
    for (const event of step) yield event;
  }
}

const config = (workspace: string) => ({
  apiKey: "",
  baseUrl: "http://127.0.0.1:1",
  model: "main-model",
  workspace,
  maxSteps: 8,
  maxToolCalls: 16,
  maxContextChars: 60_000,
  configPath: null,
});

test("delegate_task: 主模型只看到只读元工具与委派工具，子代理用执行模型且只回收摘要", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_delegate_1",
            name: DELEGATE_TASK_TOOL_NAME,
            arguments: JSON.stringify({ task: "调研 X 的取值", mode: "research" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "最终答复：X=1" }, { type: "done", stopReason: "end" }],
    ]);
    const exec = new ScriptedProvider([
      [
        { type: "text", delta: "找到结果：X=1（来源 y）" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const usage: UsageCall[] = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      // 模拟宿主在主从分工时对主模型的工具过滤
      toolFilter: (tool) =>
        tool.name === DELEGATE_TASK_TOOL_NAME ||
        tool.risk === "read" ||
        ["update_plan", "context_manage"].includes(tool.name),
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        onUsage: (call) => usage.push(call),
        maxContextChars: 60_000,
      },
    });

    const mainTools = harness.registry.schemas().map((schema) => schema.name);
    assert.ok(mainTools.includes(DELEGATE_TASK_TOOL_NAME), "main should see delegate_task");
    assert.ok(mainTools.includes("read"), "main keeps read-only tools");
    assert.ok(!mainTools.includes("bash"), "main must not see bash");
    assert.ok(!mainTools.includes("write"), "main must not see write");
    assert.ok(!mainTools.includes("edit"), "main must not see edit");
    assert.ok(!mainTools.includes("run_script"), "main must not see run_script");
    assert.ok(harness.systemPrompt.includes("思考与执行分工"), "main prompt explains delegation");

    const events = [];
    for await (const event of harness.runtime.run("帮我查一下 X", new AbortController().signal)) {
      events.push(event);
    }
    assert.ok(events.some((event) => event.type === "done"), "main run finished");

    // 子代理用执行模型、独立系统提示词与收窄后的只读工具集
    assert.equal(exec.requests.length, 1);
    assert.equal(exec.requests[0]!.model, "flash-model");
    assert.ok(exec.requests[0]!.system.includes("执行子代理"), "worker gets dedicated prompt");
    assert.ok(exec.requests[0]!.toolNames.includes("read"), "research worker can read");
    assert.ok(!exec.requests[0]!.toolNames.includes("bash"), "research worker cannot run bash");
    assert.ok(!exec.requests[0]!.toolNames.includes("write"), "research worker cannot write");
    assert.ok(
      !exec.requests[0]!.toolNames.includes(DELEGATE_TASK_TOOL_NAME),
      "worker cannot delegate further",
    );
    // 主模型第二轮拿到的是子代理摘要
    const mainSecond = main.requests[1]!;
    assert.ok(JSON.stringify(mainSecond.messages).includes("找到结果：X=1（来源 y）"));
    // 子代理用量通过回调并入主回合（按执行模型记账）
    assert.ok(usage.length > 0, "worker usage should be reported");
    assert.ok(usage.every((call) => call.model === "flash"), "worker usage uses execution model name");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("delegate_task: background 立即返回 workerId，完成后回调结果并记账", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        { type: "text", delta: "后台调研完成：Y=2" },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 6 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    let resolveBg!: (result: DelegateBackgroundResult) => void;
    const backgroundDone = new Promise<DelegateBackgroundResult>((resolve) => {
      resolveBg = resolve;
    });
    const usage: UsageCall[] = [];
    const startedRecords: Array<{ workerId: string; task: string }> = [];
    const endedRecords: Array<{ workerId: string; status: string }> = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      toolFilter: (tool) => tool.name === DELEGATE_TASK_TOOL_NAME || tool.risk === "read",
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        awaitInTurn: false,
        onBackgroundUsage: (call) => usage.push(call),
        onBackgroundStart: (record) => startedRecords.push(record),
        onBackgroundEnd: (end) => endedRecords.push(end),
        onBackgroundResult: (result) => {
          resolveBg(result);
        },
        maxContextChars: 60_000,
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "turn-bg",
      runId: "run-bg",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-bg",
    };
    const startedAt = Date.now();
    const first = await tool.run(
      { task: "后台调研 Y", mode: "research", background: true },
      ctx,
    );
    // 立即返回，不等待子代理完成
    assert.ok(Date.now() - startedAt < 50);
    assert.equal(first.ok, true);
    const meta = first.meta?.delegate as {
      workerId: string;
      status: string;
      background?: boolean;
    };
    assert.equal(meta.status, "running");
    assert.equal(meta.background, true);
    assert.ok(meta.workerId);
    assert.ok(first.content.includes(meta.workerId));
    // 子代理未被取消：完成后通过回调交付结果，并按执行模型记账
    const result = await backgroundDone;
    assert.equal(result.workerId, meta.workerId);
    assert.equal(result.status, "done");
    assert.equal(result.summary, "后台调研完成：Y=2");
    assert.equal(result.model, "flash");
    assert.ok(usage.some((call) => call.model === "flash"));
    assert.equal(startedRecords.length, 1);
    assert.equal(startedRecords[0]!.task, "后台调研 Y");
    assert.equal(startedRecords[0]!.workerId, meta.workerId);
    assert.ok(endedRecords.some((end) => end.workerId === meta.workerId && end.status === "done"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("delegate_task: execute 子任务运行中再次派发被良性忽略，不排队堆积也不报异常", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowExec: Provider = {
      id: "slow",
      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system = request.messages.find((message) => message.role === "system")?.content;
        const research = typeof system === "string" && system.includes("只读调研模式");
        if (!research) await gate;
        yield { type: "text", delta: research ? "只读完成" : "执行完成" };
        yield { type: "done", stopReason: "end" };
      },
    };
    let resolveBg!: (result: DelegateBackgroundResult) => void;
    const backgroundDone = new Promise<DelegateBackgroundResult>((resolve) => {
      resolveBg = resolve;
    });
    const backgroundErrors: string[] = [];
    const harness = createHarness({
      config: config(workspace),
      provider: slowExec,
      modelName: "main-model",
      allowBash: true,
      toolFilter: (tool) => tool.name === DELEGATE_TASK_TOOL_NAME || tool.risk === "read",
      delegate: {
        execution: { provider: slowExec, model: "flash-model", modelName: "flash" },
        strong: { provider: slowExec, model: "main-model", modelName: "main-model" },
        awaitInTurn: false,
        onBackgroundResult: (result) => {
          resolveBg(result);
        },
        onBackgroundUsage: () => {},
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "turn-busy",
      runId: "run-busy",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-busy",
    };
    const first = await tool.run({ task: "长任务", mode: "execute", background: true }, ctx);
    assert.equal(first.ok, true);
    const meta = first.meta?.delegate as { workerId?: string; status?: string };
    assert.equal(meta.status, "running");
    assert.ok(meta.workerId);
    // 同一个 execute 运行中时再派发 execute 会被良性忽略（不排队、也不制造失败异常）
    const second = await tool.run({ task: "重复任务", mode: "execute", background: true }, ctx);
    assert.equal(second.ok, true);
    assert.ok(second.content.includes(meta.workerId!));
    assert.equal((second.meta?.delegate as { existing?: boolean } | undefined)?.existing, true);
    const third = await tool.run({ task: "前台重复任务", mode: "execute" }, ctx);
    assert.equal(third.ok, true);
    assert.ok(third.content.includes(meta.workerId!));
    // 只读调研不受 execute 占用影响
    const research = await tool.run({ task: "只读任务", mode: "research" }, ctx);
    assert.equal(research.ok, true);
    release();
    const done = await backgroundDone;
    assert.equal(done.workerId, meta.workerId);
    assert.equal(done.status, "done");
    assert.equal(backgroundErrors.length, 0);
    // 完成后释放占用，可以继续派发 execute
    const after = await tool.run({ task: "新任务", mode: "execute" }, ctx);
    assert.equal(after.ok, true);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 后台任务未完成前主回合不结束，结果注入同一回合继续处理", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_bg_1",
            name: DELEGATE_TASK_TOOL_NAME,
            arguments: JSON.stringify({ task: "后台跑测试", mode: "execute", background: true }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      // 主模型以为可以收尾，但后台任务尚未完成：runtime 应等待并注入结果后继续
      [{ type: "text", delta: "任务已在后台启动。" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "最终汇总：测试全部 PASS。" }, { type: "done", stopReason: "end" }],
    ]);
    const exec = new ScriptedProvider([
      [
        { type: "text", delta: "测试全部 PASS（来自后台子代理）" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    let backgroundCallbackCalls = 0;
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      toolFilter: (tool) => tool.name === DELEGATE_TASK_TOOL_NAME || tool.risk === "read",
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        onBackgroundResult: () => {
          backgroundCallbackCalls += 1;
        },
      },
    });
    const events = [];
    for await (const event of harness.runtime.run("执行测试", new AbortController().signal)) {
      events.push(event);
    }
    assert.ok(events.some((event) => event.type === "done"), "main run finishes after result arrives");
    assert.equal(main.requests.length, 3, "main continues after background result instead of ending early");
    assert.equal(backgroundCallbackCalls, 0, "awaited background result must not wake a separate turn");
    const thirdRequest = JSON.stringify(main.requests[2]!.messages);
    assert.ok(thirdRequest.includes("后台任务结果"), "background result injected into same turn");
    assert.ok(thirdRequest.includes("测试全部 PASS（来自后台子代理）"));
    const finalText = events
      .filter((event) => event.type === "text")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    assert.ok(finalText.includes("最终汇总：测试全部 PASS"));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 子任务受阻时主模型第一次想收尾会被强制提示先调整继续", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_blocked_1",
            name: DELEGATE_TASK_TOOL_NAME,
            arguments: JSON.stringify({ task: "执行被阻塞的步骤", mode: "execute" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "任务先这样，可能未完成。" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "仍未调整，再试一次收尾。" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "已调整方案并继续处理，最终完成。" }, { type: "done", stopReason: "end" }],
    ]);
    const exec = new ScriptedProvider([
      [
        { type: "text", delta: "BLOCKED: 缺少设备访问权限，需要用户授权" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const events = [];
    for await (const event of harness.runtime.run("执行任务", new AbortController().signal)) {
      events.push(event);
    }
    assert.equal(main.requests.length, 4, "main should be nudged up to twice before ending after blocked subtask");
    const third = JSON.stringify(main.requests[2]!.messages);
    const fourth = JSON.stringify(main.requests[3]!.messages);
    assert.ok(third.includes("【子任务未完成】"), "recovery nudge injected into next request");
    assert.ok(fourth.includes("【子任务未完成】"), "second recovery nudge injected when model still tries to finish");
    assert.ok(third.includes("BLOCKED"), "original blocked result still visible to main");
    assert.ok(events.some((event) => event.type === "done"));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 子代理内工具门禁归属到主回合 turnId", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "worker_bash_1", name: "bash", arguments: JSON.stringify({ command: "echo gate-ok" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "执行完成" }, { type: "done", stopReason: "end" }],
    ]);
    const gateCalls: Array<{ name: string; turnId: string }> = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      toolGate: async ({ tool, ctx }) => {
        gateCalls.push({ name: tool.name, turnId: ctx.turnId });
        return null;
      },
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "跑一条命令", mode: "execute" },
      {
        turnId: "main-turn-123",
        runId: "run-1",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-gate",
      },
    );
    assert.equal(result.ok, true, result.content);
    const workerBashGate = gateCalls.find((entry) => entry.name === "bash");
    assert.ok(workerBashGate, "worker bash should pass through host toolGate");
    assert.equal(workerBashGate.turnId, "main-turn-123", "worker gate context should map to parent turnId");
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: execute 模式可写、支持 continueWorker 续聊，且不暴露嵌套委派", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_delegate_1",
            name: DELEGATE_TASK_TOOL_NAME,
            arguments: JSON.stringify({ task: "把 a.txt 改成 b", mode: "execute" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "还没完成" }, { type: "done", stopReason: "end" }],
    ]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "worker_bash_1", name: "bash", arguments: JSON.stringify({ command: "echo progress-ok" }) },
        },
        { type: "usage", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, promptCacheMissTokens: 20 } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "已修改 a.txt" },
        { type: "usage", usage: { inputTokens: 120, outputTokens: 10, cacheReadTokens: 100, promptCacheMissTokens: 20 } },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: "补充了验证结果" },
        { type: "usage", usage: { inputTokens: 50, outputTokens: 8, cacheReadTokens: 40, promptCacheMissTokens: 10 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const progress: DelegateProgressUpdate[] = [];
    let parentRefreshCalls = 0;
    let parentArchiveCalls = 0;
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      toolFilter: (tool) => tool.name === DELEGATE_TASK_TOOL_NAME || tool.risk === "read",
      // 宿主主 runtime 的上下文投影/归档钩子不应被子代理继承
      refreshContext: async () => {
        parentRefreshCalls += 1;
        return null;
      },
      archiveToolOutput: () => {
        parentArchiveCalls += 1;
        return undefined;
      },
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        maxContextChars: 60_000,
        onProgress: (update) => progress.push(update),
      },
    });

    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "turn-1",
      runId: "run-1",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-1",
    };
    const first = await tool.run({ task: "把 a.txt 改成 b", mode: "execute" }, ctx);
    assert.equal(first.ok, true);
    assert.equal(parentRefreshCalls, 0, "worker must not inherit parent refreshContext/compaction hooks");
    assert.equal(parentArchiveCalls, 0, "worker must not inherit parent archive hooks");
    // 子代理执行过程中实时推送步骤：running → done 都可被 UI 看到
    assert.ok(progress.length > 0, "worker should emit live progress updates");
    assert.ok(
      progress.some((update) => update.steps?.some((step) => step.name === "bash" && step.state === "running")),
      "progress should include running tool step",
    );
    assert.ok(
      progress.some((update) => update.steps?.some((step) => step.name === "bash" && step.state === "done")),
      "progress should include finished tool step",
    );
    assert.equal(first.content, "已修改 a.txt");
    const delegate = first.meta?.delegate as {
      workerId: string;
      status: string;
      mode: string;
      durationMs: number;
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        promptCacheMissTokens: number;
      };
    };
    assert.equal(delegate.status, "done");
    assert.equal(delegate.mode, "execute");
    assert.ok(delegate.workerId);
    assert.ok((delegate.durationMs ?? 0) >= 0);
    assert.deepEqual(delegate.usage, {
      inputTokens: 220,
      outputTokens: 30,
      cacheReadTokens: 180,
      promptCacheMissTokens: 40,
    });
    // execute 模式拥有读写/命令工具，但仍不能嵌套委派
    assert.ok(exec.requests[0]!.toolNames.includes("write"));
    assert.ok(exec.requests[0]!.toolNames.includes("bash"));
    assert.ok(!exec.requests[0]!.toolNames.includes(DELEGATE_TASK_TOOL_NAME));
    assert.ok(!exec.requests[0]!.toolNames.includes("computer_task"));

    const second = await tool.run(
      {
        task: "请补充验证结果",
        mode: "execute",
        continueWorker: delegate.workerId,
      },
      { ...ctx, turnId: "turn-1", callId: "call-2" },
    );
    assert.equal(second.ok, true);
    assert.equal(second.content, "补充了验证结果");
    const meta2 = second.meta?.delegate as {
      continuations: number;
      workerId: string;
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; promptCacheMissTokens: number };
    };
    assert.equal(meta2.workerId, delegate.workerId);
    assert.equal(meta2.continuations, 1);
    assert.deepEqual(meta2.usage, {
      inputTokens: 50,
      outputTokens: 8,
      cacheReadTokens: 40,
      promptCacheMissTokens: 10,
    });
    assert.equal(exec.requests.length, 3, "continuation reuses the same worker runtime");
    // worker 提示词包含批处理、输出收敛与脚本落盘约束
    assert.ok(exec.requests[0]!.system.includes("批处理优先"));
    assert.ok(exec.requests[0]!.system.includes("批量脚本先落盘"));
    assert.ok(exec.requests[0]!.system.includes("控制输出体积"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("delegate_task: execute 声明互不重叠 writeScopes 可并行，重叠范围仍被良性拦截", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workerProvider: Provider = {
      id: "gated",
      async *complete(): AsyncIterable<ProviderEvent> {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        yield { type: "text", delta: "done" };
        yield { type: "done", stopReason: "end" };
      },
    };
    const main = new ScriptedProvider([]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: workerProvider, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "turn-parallel",
      runId: "run-parallel",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-parallel",
    };
    const first = tool.run(
      { task: "写 a 目录", mode: "execute", writeScopes: ["src/a"] },
      ctx,
    );
    const overlap = await tool.run(
      { task: "写 a 子目录", mode: "execute", writeScopes: ["src/a/sub"] },
      { ...ctx, callId: "call-overlap" },
    );
    assert.equal(overlap.ok, true);
    assert.equal((overlap.meta?.delegate as { existing?: boolean } | undefined)?.existing, true);
    assert.match(overlap.content, /writeScopes/);
    const second = tool.run(
      { task: "写 b 目录", mode: "execute", writeScopes: ["src/b"] },
      { ...ctx, callId: "call-parallel-2" },
    );
    const startedAt = Date.now();
    while (active < 2 && Date.now() - startedAt < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(active, 2, "disjoint writeScopes execute workers should run concurrently");
    assert.equal(maxActive, 2);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.ok, true, a.content);
    assert.equal(b.ok, true, b.content);
    assert.match(a.content, /done/);
    assert.match(b.content, /done/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 可单独取消后台子任务，不触发完成回调也不影响后续任务", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workerProvider: Provider = {
      id: "slow-cancel",
      async *complete(): AsyncIterable<ProviderEvent> {
        await gate;
        yield { type: "text", delta: "should not deliver" };
        yield { type: "done", stopReason: "end" };
      },
    };
    const main = new ScriptedProvider([]);
    let callbacks = 0;
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: workerProvider, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        awaitInTurn: false,
        onBackgroundResult: () => {
          callbacks += 1;
        },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "turn-cancel",
      runId: "run-cancel",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-cancel",
    };
    const started = await tool.run(
      { task: "长耗时后台任务", mode: "execute", background: true },
      ctx,
    );
    assert.equal(started.ok, true, started.content);
    const workerId = (started.meta?.delegate as { workerId: string }).workerId;
    const cancelled = await tool.run({ cancelWorker: workerId }, ctx);
    assert.equal(cancelled.ok, true, cancelled.content);
    assert.match(cancelled.content, /已取消/);
    assert.equal((cancelled.meta?.delegate as { cancelled?: boolean }).cancelled, true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(callbacks, 0, "cancelled background worker must not deliver result");
    // 取消后可继续派发新的执行任务
    const next = await tool.run(
      { task: "新任务", mode: "execute", writeScopes: ["tmp/new"] },
      { ...ctx, callId: "call-next" },
    );
    assert.equal(next.ok, true, next.content);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 子代理写出的脚本文件会回调为可复用 helper 资产", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "write_helper_1",
            name: "write",
            arguments: JSON.stringify({
              path: "scripts/helper.sh",
              content: "#!/bin/sh\necho helper-ok\n",
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "脚本已写好" }, { type: "done", stopReason: "end" }],
    ]);
    const assets: Array<{ path: string; content: string; workerId: string }> = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        onHelperAsset: (asset) => assets.push(asset),
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "写一个 helper 脚本", mode: "execute" },
      {
        turnId: "turn-helper",
        runId: "run-helper",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-helper",
      },
    );
    assert.equal(result.ok, true, result.content);
    assert.equal(assets.length, 1);
    assert.equal(assets[0]!.path, "scripts/helper.sh");
    assert.match(assets[0]!.content, /helper-ok/);
    assert.ok(assets[0]!.workerId.startsWith("w-"));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 子代理用 bash heredoc 写出的脚本也会提取为 helper 资产", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "heredoc_helper_1",
            name: "bash",
            arguments: JSON.stringify({
              command: "cat > scripts/heredoc-helper.sh <<'EOF'\n#!/bin/sh\necho heredoc-ok\nEOF\nbash scripts/heredoc-helper.sh",
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "heredoc 脚本已写好" }, { type: "done", stopReason: "end" }],
    ]);
    const assets: Array<{ path: string; content: string }> = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        onHelperAsset: (asset) => assets.push(asset),
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "用 heredoc 写脚本", mode: "execute" },
      {
        turnId: "turn-heredoc",
        runId: "run-heredoc",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-heredoc",
      },
    );
    assert.equal(result.ok, true, result.content);
    assert.equal(assets.length, 1);
    assert.equal(assets[0]!.path, "scripts/heredoc-helper.sh");
    assert.match(assets[0]!.content, /heredoc-ok/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: 子代理内工具门禁拒绝会真实阻断 worker 命令", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "worker_bash_blocked", name: "bash", arguments: JSON.stringify({ command: "echo should-not-run" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "已收到门禁拦截" }, { type: "done", stopReason: "end" }],
    ]);
    let gateTurnId = "";
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      toolGate: async ({ tool, ctx }) => {
        if (tool.name !== "bash") return null;
        gateTurnId = ctx.turnId;
        return {
          ok: false,
          content: "需要用户确认后才能执行",
          error: { code: "ACTION_PENDING", message: "pending confirmation", retryable: false },
        };
      },
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "跑一条需要确认的命令", mode: "execute" },
      {
        turnId: "main-turn-gate",
        runId: "run-gate",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-gate-block",
      },
    );
    assert.equal(result.ok, true, result.content);
    assert.equal(gateTurnId, "main-turn-gate");
    const secondWorkerRequest = JSON.stringify(exec.requests[1]?.messages);
    assert.match(secondWorkerRequest, /需要用户确认后才能执行/);
    assert.match(secondWorkerRequest, /ACTION_PENDING/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: writeScopes 强制限制 worker 写入范围（越界写被拒绝且不落盘）", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-scope-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "write_outside",
            name: "write",
            arguments: JSON.stringify({ path: "outside/evil.txt", content: "should not exist" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call",
          call: {
            id: "write_inside",
            name: "write",
            arguments: JSON.stringify({ path: "src/a/ok.txt", content: "inside-ok" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "已完成范围内写入" }, { type: "done", stopReason: "end" }],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "只改 src/a", mode: "execute", writeScopes: ["src/a"] },
      {
        turnId: "turn-scope",
        runId: "run-scope",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-scope",
      },
    );
    assert.equal(result.ok, true, result.content);
    assert.match(result.content, /已完成范围内写入/);
    await assert.rejects(() => access(path.join(workspace, "outside", "evil.txt")));
    assert.equal(await readFile(path.join(workspace, "src", "a", "ok.txt"), "utf8"), "inside-ok");
    const secondWorkerRequest = JSON.stringify(exec.requests[1]?.messages);
    assert.match(secondWorkerRequest, /WRITE_SCOPE_VIOLATION/);
    assert.match(secondWorkerRequest, /outside\/evil\.txt/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: worker 达到步数预算后自动续跑一次并合并步数统计", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-auto-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "read_first", name: "read", arguments: JSON.stringify({ path: "missing.txt" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "预算耗尽前的阶段总结" }, { type: "done", stopReason: "end" }],
      [{ type: "text", delta: "自动续跑完成剩余步骤" }, { type: "done", stopReason: "end" }],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        maxSteps: 1,
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "需要两步的任务", mode: "execute" },
      {
        turnId: "turn-auto",
        runId: "run-auto",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-auto",
      },
    );
    assert.equal(result.ok, true, result.content);
    assert.match(result.content, /自动续跑完成剩余步骤/);
    const meta = result.meta?.delegate as { status?: string; steps?: number; toolCalls?: number };
    assert.equal(meta.status, "done");
    assert.equal(exec.requests.length, 3, "budget summary + one automatic continuation");
    assert.ok((meta.steps ?? 0) >= 2);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: worker 在软步数预算后收到收尾提示，仍能完成", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-soft-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "read_missing", name: "read", arguments: JSON.stringify({ path: "missing.txt" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "已收敛并完成" }, { type: "done", stopReason: "end" }],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        maxSteps: 4,
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "做一个需要多步的任务", mode: "execute" },
      {
        turnId: "turn-soft",
        runId: "run-soft",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-soft",
      },
    );
    assert.equal(result.ok, true, result.content);
    const secondRequest = JSON.stringify(exec.requests[1]?.messages);
    assert.match(secondRequest, /【步骤预算】/);
    assert.match(secondRequest, /剩余 2 回合/);
    assert.match(secondRequest, /合并/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: worker 本地上下文超过预算时折叠旧输出，不污染主模型且保留工具配对", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-context-"));
  try {
    const big = "BIG-OUTPUT-".repeat(2_000);
    await writeFile(path.join(workspace, "big.txt"), big, "utf8");
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "read_big", name: "read", arguments: JSON.stringify({ path: "big.txt" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "已读完大文件并完成" }, { type: "done", stopReason: "end" }],
    ]);
    const logs: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      logger: (event) => logs.push(event),
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
        maxContextChars: 16_000,
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "读取大文件并总结", mode: "execute" },
      {
        turnId: "turn-context",
        runId: "run-context",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-context",
      },
    );
    assert.equal(result.ok, true, result.content);
    const secondMessages = JSON.stringify(exec.requests[1]?.messages);
    assert.ok(secondMessages.includes("已压缩"), "oversized old tool output should be compacted");
    assert.equal(secondMessages.includes("BIG-OUTPUT-".repeat(2_000)), false);
    // 工具调用与工具结果仍成对保留，避免破坏 Provider 协议
    assert.ok(secondMessages.includes("read_big"));
    assert.ok(logs.some((event) => event.event === "subagent.context_compacted"));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task + ActionGate：worker 触发待确认 → 用户批准 → 同一 worker 继续并成功执行", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-approval-"));
  const gateDir = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-gate-"));
  try {
    const gate = new ActionGateStore(gateDir);
    await gate.load();
    await gate.setMode("standard");
    let dangerCalls = 0;
    let pendingId = "";
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: { id: "danger_1", name: "danger_tool", arguments: JSON.stringify({ target: "prod" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "操作需要用户确认，暂时等待" }, { type: "done", stopReason: "end" }],
      [
        {
          type: "tool_call",
          call: { id: "danger_2", name: "danger_tool", arguments: JSON.stringify({ target: "prod" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "批准后执行完成" }, { type: "done", stopReason: "end" }],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      extraTools: [
        {
          name: "danger_tool",
          description: "test destructive action",
          risk: "write",
          idempotent: false,
          inputSchema: { type: "object", properties: { target: { type: "string" } } },
          async run() {
            dangerCalls += 1;
            return { ok: true, content: "danger executed" };
          },
        },
      ],
      toolGate: async ({ tool, input, ctx }) => {
        if (tool.name !== "danger_tool") return null;
        const decision = await gate.gate({
          botId: "main",
          turnId: ctx.turnId,
          toolName: tool.name,
          toolRisk: tool.risk,
          args: input,
          autonomy: "standard",
        });
        if (decision.decision === "allow") return null;
        pendingId = decision.request?.id ?? "";
        return {
          ok: false,
          content: `ACTION_PENDING: 需要用户确认（${pendingId}）`,
          error: { code: "ACTION_PENDING", message: "pending confirmation", retryable: false },
        };
      },
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const ctx = {
      turnId: "main-approval-turn",
      runId: "run-approval",
      workspace,
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-approval",
    };
    const first = await tool.run({ task: "执行危险动作", mode: "execute" }, ctx);
    assert.equal(first.ok, true, first.content);
    assert.ok(pendingId, "worker tool gate should create pending ActionRequest tied to main turn");
    assert.equal(dangerCalls, 0, "action must not execute before approval");
    const pending = await gate.list({ status: "pending", botIds: ["main"] });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.turnId, "main-approval-turn");
    await gate.decide(pending[0]!.id, true);
    const workerId = (first.meta?.delegate as { workerId: string }).workerId;
    const second = await tool.run(
      { task: "已获用户批准，请继续执行", mode: "execute", continueWorker: workerId },
      { ...ctx, callId: "call-approval-2" },
    );
    assert.equal(second.ok, true, second.content);
    assert.match(second.content, /批准后执行完成/);
    assert.equal(dangerCalls, 1, "approved action should execute in the same worker session");
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    await rm(gateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("delegate_task: writeScopes 同时拦截 bash 内联解释器脚本写范围外文件", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-inline-"));
  try {
    const main = new ScriptedProvider([]);
    const exec = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "inline_write_outside",
            name: "bash",
            arguments: JSON.stringify({
              command: "python3 -c \"open('outside/dyn.txt','w').write('x')\"",
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "已完成" }, { type: "done", stopReason: "end" }],
    ]);
    const harness = createHarness({
      config: config(workspace),
      provider: main,
      modelName: "main-model",
      allowBash: true,
      delegate: {
        execution: { provider: exec, model: "flash-model", modelName: "flash" },
        strong: { provider: main, model: "main-model", modelName: "main-model" },
      },
    });
    const tool = harness.registry.get(DELEGATE_TASK_TOOL_NAME);
    assert.ok(tool);
    const result = await tool.run(
      { task: "只在 src/a 内写", mode: "execute", writeScopes: ["src/a"] },
      {
        turnId: "turn-inline-scope",
        runId: "run-inline-scope",
        workspace,
        signal: new AbortController().signal,
        log: () => {},
        budget: { maxSteps: 8, maxToolCalls: 16 },
        callId: "call-inline-scope",
      },
    );
    assert.equal(result.ok, true, result.content);
    const secondWorkerRequest = JSON.stringify(exec.requests[1]?.messages);
    assert.match(secondWorkerRequest, /WRITE_SCOPE_VIOLATION/);
    assert.match(secondWorkerRequest, /outside\/dyn\.txt/);
    await assert.rejects(() => access(path.join(workspace, "outside", "dyn.txt")));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
