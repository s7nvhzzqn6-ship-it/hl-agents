import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  AuthRequiredError,
  binaryPath,
  acquireWorkspaceAttach,
  activeTaskFor,
  CodeAgentConfigStore,
  CodeAgentSessionStore,
  collectChanges,
  configView,
  normalizeProviderConfig,
  createCodeAgentTools,
  createWorkspaceFs,
  isWorkspaceAttached,
  piFallbackModel,
  releaseWorkspaceAttach,
  resolveExecutorModel,
  resolvePiModelId,
  readOnlyPolicy,
  resetCodeAgentLocks,
  snapshotRepo,
  type CodeAgentClientLike,
} from "@hl/code-agents";
import { adapterFor } from "@hl/code-agents";
import type { Tool, ToolContext } from "@hl/agent-core";

const exec = promisify(execFile);

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-code-agent-"));
  await exec("git", ["init", "-q"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# sandbox\n", "utf8");
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init"], {
    cwd: dir,
  });
  return dir;
}

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-1",
    runId: "run-1",
    workspace,
    signal: new AbortController().signal,
    log: () => undefined,
    budget: { maxSteps: 10, maxToolCalls: 20 },
    callId: "call-1",
  };
}

function toolNamed(tools: Tool[], name: string): Tool {
  const found = tools.find((tool) => tool.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function stubClient(behaviour: (workspace: string) => Promise<string>): CodeAgentClientLike {
  return {
    session: { sessionId: "session-1" },
    async prompt() {
      const text = await behaviour("");
      return { stopReason: "end_turn", text };
    },
    async cancel() {
      return undefined;
    },
    close() {
      return undefined;
    },
  };
}

test("code agents: 越界写入被 resolveWorkspacePath 拒绝", async () => {
  const workspace = await makeRepo();
  try {
    const fs = createWorkspaceFs(workspace);
    await assert.rejects(
      () => fs.writeTextFile({ path: "../escape.txt", content: "x" }),
      /escapes workspace|PATH_OUTSIDE_WORKSPACE/i,
    );
    await assert.rejects(() => fs.readTextFile({ path: "../../etc/passwd" }), /escapes workspace/i);

    const written = await fs.writeTextFile({ path: "src/new.txt", content: "hello" });
    assert.deepEqual(written, {});
    assert.equal(await readFile(path.join(workspace, "src/new.txt"), "utf8"), "hello");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("code agents: diff 只统计任务开始后新增的改动", async () => {
  const workspace = await makeRepo();
  try {
    // 任务开始前就存在的脏文件，不应算作本次产出
    await writeFile(path.join(workspace, "dirty.txt"), "before\n", "utf8");
    const before = await snapshotRepo(workspace);
    assert.ok(before);
    assert.equal(before.status.has("dirty.txt"), true);

    await writeFile(path.join(workspace, "fresh.txt"), "after\n", "utf8");
    const changes = await collectChanges(workspace, before);
    assert.ok(changes);
    assert.deepEqual(changes.files, ["fresh.txt"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("code agents: code_task 成功时返回摘要与改动文件", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-store-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async () =>
        stubClient(async () => {
          await writeFile(path.join(workspace, "answer.js"), "export const a = 1;\n", "utf8");
          return "新增了 answer.js";
        }),
    });

    const result = await toolNamed(tools, "code_task").run(
      { goal: "加一个文件", acceptance: "answer.js 存在" },
      context(workspace),
    );

    assert.equal(result.ok, true);
    assert.match(result.content, /新增了 answer\.js/);
    assert.deepEqual(result.meta?.filesChanged, ["answer.js"]);

    const stored = await store.read("dev");
    assert.ok(stored);
    assert.equal(stored?.sessionId, "session-1");
    // 日志按 provider 存，同一会话的多次派活写在一起
    const logPath = path.join(dataRoot, "dev", "runs", "pi.log");
    assert.ok(existsSync(logPath));
    // 日志必须包含完整的 task_brief：ACP 的 session_info title 会截断，界面靠这条显示任务
    const lines = (await readFile(logPath, "utf8")).split("\n");
    const briefLine = lines.find((line) => line.includes('"sessionUpdate":"task_brief"'));
    assert.ok(briefLine, "应写入 task_brief 记录");
    const brief = JSON.parse(briefLine!) as { sessionUpdate: string; text: string };
    assert.equal(brief.sessionUpdate, "task_brief");
    assert.match(brief.text, /## 目标\n加一个文件/);
    assert.match(brief.text, /## 验收标准\nanswer\.js 存在/);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 回合中止（ctx.signal abort）立即取消 code_task 并关闭执行手", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-store-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    let promptStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });
    let cancelCalled = 0;
    let closeCalled = 0;
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async () => ({
        session: { sessionId: "session-1" },
        prompt: async () => {
          promptStarted();
          // 模拟执行手挂住：不 settle，直到被 abort 或超时
          return await new Promise<{ stopReason: string; text: string }>(() => undefined);
        },
        cancel: async () => {
          cancelCalled += 1;
        },
        close: () => {
          closeCalled += 1;
        },
      }),
    });
    const controller = new AbortController();
    const ctx: ToolContext = { ...context(workspace), signal: controller.signal };
    const running = toolNamed(tools, "code_task").run(
      { goal: "长任务", acceptance: "需要停止" },
      ctx,
    );
    await started;
    const abortStarted = Date.now();
    controller.abort();
    const result = await running;
    assert.ok(Date.now() - abortStarted < 3000, "abort 后应立即结束 code_task");
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "ABORTED");
    assert.equal(result.meta?.cancelled, true);
    assert.ok(cancelCalled >= 1, "应通知执行手 cancel");
    assert.ok(closeCalled >= 1, "应关闭执行手进程");
    assert.equal(activeTaskFor(workspace), undefined, "应释放 workspace 锁");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 空返回（无总结无改动）判为失败", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-store-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async () => stubClient(async () => ""),
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "查询", acceptance: "有结论" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "EMPTY_RESULT");
    assert.match(result.content, /判为失败/);
    assert.equal(result.meta?.emptyResult, true);
    const stored = await store.read("dev");
    assert.equal(stored?.resumeDisabled, true, "空转会话不应续聊");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 异常失败时回传失败前的残留改动", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-store-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async () =>
        stubClient(async () => {
          await writeFile(path.join(workspace, "partial.txt"), "partial\n", "utf8");
          throw new Error("boom");
        }),
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "写文件", acceptance: "partial.txt 存在" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "AGENT_FAILED");
    assert.deepEqual(result.meta?.filesChanged, ["partial.txt"]);
    assert.match(result.content, /失败前已产生的文件改动/);
    assert.match(result.content, /partial\.txt/);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 取消任务时回传残留改动", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-store-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    // 真实 ACP 的 cancel() 会结束挂起的 prompt；mock 必须模拟这个因果链，
    // 否则 code_task 会一直等到 idle 超时（180s），测试虽通过但慢得离谱。
    let finishPrompt: (value: { stopReason: string; text: string }) => void = () => undefined;
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async () => ({
        session: { sessionId: "session-1" },
        // 写入一个文件后挂起，模拟被取消时已有的残留产物
        prompt: async () => {
          await writeFile(path.join(workspace, "half.txt"), "half\n", "utf8");
          started();
          return new Promise((resolve) => {
            finishPrompt = resolve;
          });
        },
        cancel: async () => {
          finishPrompt({ stopReason: "cancelled", text: "" });
        },
        close: () => undefined,
      }),
    });
    const ctx = context(workspace);
    const running = toolNamed(tools, "code_task").run({ goal: "写", acceptance: "有文件" }, ctx);
    await startedPromise;
    const cancelStarted = Date.now();
    const canceled = await toolNamed(tools, "code_cancel").run({}, ctx);
    await running.catch(() => undefined);
    // 取消应立即返回，不能退化成等待 idle/total 超时
    assert.ok(Date.now() - cancelStarted < 5000, "code_cancel 应立即返回，不应等待超时");
    assert.equal(canceled.ok, true);
    assert.deepEqual(canceled.meta?.filesChanged, ["half.txt"]);
    assert.match(canceled.content, /终止前已产生的文件改动/);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 同一 workspace 并发派活返回 BUSY", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-busy-"));
  resetCodeAgentLocks();
  try {
    let releasePrompt: ((value: { stopReason: string; text: string }) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });

    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      onCreateClient: async () => {
        signalStarted?.();
        return {
          session: { sessionId: "session-1" },
          prompt: () =>
            new Promise<{ stopReason: string; text: string }>((resolve) => {
              releasePrompt = resolve;
            }),
          async cancel() {
            return undefined;
          },
          close() {
            return undefined;
          },
        };
      },
    });

    const codeTask = toolNamed(tools, "code_task");
    const first = codeTask.run({ goal: "长任务", acceptance: "无" }, context(workspace));
    // 等 client 真正创建，确保锁已持有，避免用 sleep 猜时序
    await started;

    const second = await codeTask.run({ goal: "再来一个", acceptance: "无" }, context(workspace));
    assert.equal(second.ok, false);
    assert.equal(second.error?.code, "BUSY");

    releasePrompt?.({ stopReason: "end_turn", text: "done" });
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 未登录映射为 AUTH_REQUIRED", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-auth-"));
  resetCodeAgentLocks();
  try {
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      onCreateClient: async () => {
        throw new AuthRequiredError("Authentication required");
      },
    });

    const result = await toolNamed(tools, "code_task").run(
      { goal: "g", acceptance: "a" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "AUTH_REQUIRED");
    assert.equal(result.error?.retryable, false);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: prompt 阶段 401/鉴权失败也映射为 AUTH_REQUIRED（不重试）", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-auth2-"));
  resetCodeAgentLocks();
  try {
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      onCreateClient: async () => ({
        session: { sessionId: "session-1" },
        async prompt() {
          throw new Error(
            "session/prompt: Authentication required: 401: Authentication Fails, Your api key: ****2aDw is invalid",
          );
        },
        async cancel() {},
        close() {},
      }),
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "g", acceptance: "a" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "AUTH_REQUIRED");
    assert.equal(result.error?.retryable, false);
    assert.match(result.content, /尚未登录或凭据已失效/);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 前置体检失败直接返回可操作错误，不启动执行手", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-preflight-"));
  resetCodeAgentLocks();
  let clientCreated = 0;
  try {
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      preflight: async () => ({
        ok: false,
        code: "NOT_INSTALLED",
        message: "执行手 pi 缺少 CLI 本体「pi」。请先安装 pi 本体并确认在 PATH 中。",
        meta: { missingCli: "pi" },
      }),
      onCreateClient: async () => {
        clientCreated += 1;
        return stubClient(async () => "should not run");
      },
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "g", acceptance: "a" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "NOT_INSTALLED");
    assert.match(result.content, /缺少 CLI 本体/);
    assert.equal(clientCreated, 0);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 非 git workspace 自动初始化后可用", async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), "hl-code-plain-"));
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-plain-store-"));
  resetCodeAgentLocks();
  try {
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace: plain,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      onCreateClient: async () => stubClient(async () => "done"),
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "g", acceptance: "a" },
      context(plain),
    );
    assert.equal(result.ok, true);
    assert.ok(existsSync(path.join(plain, ".git")), "workspace 应被自动 git init");
  } finally {
    resetCodeAgentLocks();
    await rm(plain, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 只注册已实现的 provider", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-reg-"));
  try {
    assert.ok(adapterFor("pi"));
    assert.ok(adapterFor("codebuddy"));
    assert.equal(adapterFor("claude"), undefined);

    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "claude", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
    });
    assert.deepEqual(tools, []);

    const pi = adapterFor("pi");
    assert.ok(pi);
    assert.match(binaryPath(pi!), /code-agents[\\/]node_modules[\\/]\.bin[\\/]pi-acp/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 全局能力白名单按 provider 能力保留，null 清除", () => {
  const pi = normalizeProviderConfig(
    "pi",
    { tools: ["read", "nope"], skills: ["deploy"], mcpServers: ["github"] },
    undefined,
  );
  assert.deepEqual(pi.tools, ["read"]);
  assert.deepEqual(pi.skills, ["deploy"]);
  // pi 通过 pi-mcp-adapter 支持 MCP，宿主下发的服务器列表会被保留
  assert.deepEqual(pi.mcpServers, ["github"]);

  const codebuddy = normalizeProviderConfig(
    "codebuddy",
    { tools: ["Read", "Nope"], mcpServers: ["github"], skills: ["deploy"] },
    undefined,
  );
  assert.deepEqual(codebuddy.tools, ["Read"]);
  assert.deepEqual(codebuddy.mcpServers, ["github"]);
  // CodeBuddy 通过隔离技能目录实现白名单，技能配置同样会被保留
  assert.deepEqual(codebuddy.skills, ["deploy"]);

  const cleared = normalizeProviderConfig("pi", { tools: null, skills: null }, pi);
  assert.equal(cleared.tools, undefined);
  assert.equal(cleared.skills, undefined);
});

test("code agents: prepare 注入的启动参数与环境会传给执行手", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-prepare-"));
  resetCodeAgentLocks();
  try {
    let captured: { agentArgs?: string[]; extraEnv?: Record<string, string> } | undefined;
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "codebuddy", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      extraEnv: { BASE: "1" },
      prepare: async () => ({
        args: ["--tools", "Read"],
        env: { PI_ACP_PI_COMMAND: "shim.cmd" },
      }),
      onCreateClient: async (clientOptions) => {
        captured = clientOptions;
        return stubClient(async () => "done");
      },
    });

    await toolNamed(tools, "code_task").run({ goal: "看代码", acceptance: "有结论" }, context(workspace));
    assert.deepEqual(captured?.agentArgs, ["--tools", "Read"]);
    assert.equal(captured?.extraEnv?.BASE, "1");
    assert.equal(captured?.extraEnv?.PI_ACP_PI_COMMAND, "shim.cmd");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 上下文超阈值后不再续聊，只把摘要带进新会话", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-compact-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const seen: Array<{ resumeSessionId?: string; promptText: string }> = [];

    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      onCreateClient: async (clientOptions) => ({
        session: { sessionId: "session-1" },
        async prompt(promptText: string) {
          seen.push({ resumeSessionId: clientOptions.resumeSessionId, promptText });
          // 模拟执行手报告上下文已用到 90%
          clientOptions.onUpdate?.({ sessionUpdate: "usage_update", used: 90, size: 100 });
          return { stopReason: "end_turn", text: "第一轮摘要" };
        },
        async cancel() {
          return undefined;
        },
        close() {
          return undefined;
        },
      }),
    });

    const codeTask = toolNamed(tools, "code_task");
    await codeTask.run({ goal: "第一轮", acceptance: "无" }, context(workspace));

    const stored = await store.read("dev");
    assert.equal(stored?.resumeDisabled, true);
    assert.equal(stored?.usage?.used, 90);

    await codeTask.run({ goal: "第二轮", acceptance: "无" }, context(workspace));
    const second = seen.at(-1);
    assert.equal(second?.resumeSessionId, undefined);
    assert.match(second?.promptText ?? "", /上一轮任务摘要/);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 超时后取消并关闭执行手，避免继续消耗", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-timeout-"));
  resetCodeAgentLocks();
  try {
    let cancelled = false;
    let closed = false;
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      taskTimeoutMs: 20,
      onCreateClient: async () => ({
        session: { sessionId: "session-timeout" },
        prompt: () => new Promise<never>(() => undefined),
        async cancel() {
          cancelled = true;
        },
        close() {
          closed = true;
        },
      }),
    });

    const result = await toolNamed(tools, "code_task").run(
      { goal: "跑一个永远不结束的任务", acceptance: "无" },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.equal(result.meta?.timedOut, true);
    assert.equal(result.meta?.cancelled, true);
    assert.equal(cancelled, true, "超时后应尝试取消执行手");
    assert.equal(closed, true, "超时后应关闭执行手进程");
    assert.equal(activeTaskFor(workspace), undefined, "超时任务不应继续占用 workspace");

    const status = await toolNamed(tools, "code_status").run({}, context(workspace));
    assert.equal(status.content, "none");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 模型请求卡住时按无进展超时提前取消", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-idle-"));
  resetCodeAgentLocks();
  try {
    let closed = false;
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      taskTimeoutMs: 20_000,
      idleTimeoutMs: 30,
      onCreateClient: async () => {
        // 模拟卡住前已经产出的文件，超时结果里应能直接看到
        await writeFile(path.join(workspace, "partial.txt"), "done\n", "utf8");
        return {
          session: { sessionId: "session-idle" },
          prompt: () => new Promise<never>(() => undefined),
          async cancel() {
            return undefined;
          },
          close() {
            closed = true;
          },
        };
      },
    });

    const started = Date.now();
    const result = await toolNamed(tools, "code_task").run(
      { goal: "模拟模型请求卡住", acceptance: "无" },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.equal(result.meta?.timedOut, true);
    assert.equal(result.meta?.cancelled, true);
    assert.equal(result.meta?.reason, "idle");
    assert.ok(Date.now() - started < 10_000, "无进展超时应远早于总超时");
    assert.equal(closed, true);
    assert.equal(activeTaskFor(workspace), undefined);
    assert.match(result.content, /partial\.txt/, "超时结果应带上卡住前已产出的文件");
    const stored = await store.read("dev");
    assert.equal(stored?.resumeDisabled, true, "卡住的会话下一轮不应继续续聊");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 工具仍在执行时不触发无进展超时", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-busy-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store,
      taskTimeoutMs: 220,
      idleTimeoutMs: 20,
      onCreateClient: async (clientOptions) => {
        // 模拟一个长时间运行的 bash：没有输出，但工具仍在执行
        clientOptions.onUpdate?.({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "bash" });
        return {
          session: { sessionId: "session-busy" },
          prompt: () => new Promise<never>(() => undefined),
          async cancel() {
            return undefined;
          },
          close() {
            return undefined;
          },
        };
      },
    });

    const result = await toolNamed(tools, "code_task").run(
      { goal: "模拟长时间工具", acceptance: "无" },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.equal(result.meta?.timedOut, true);
    assert.equal(result.meta?.reason, "total");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: pi 的宿主模型名会映射成执行手模型 id", () => {
  assert.equal(resolvePiModelId("deepseek-v4-flash"), "deepseek-flash");
  assert.equal(resolvePiModelId("deepseek-v4.1-flash"), "deepseek-flash");
  assert.equal(resolvePiModelId("deepseek-flash"), "deepseek-flash");
  assert.equal(resolvePiModelId("deepseek-v4-pro"), "deepseek-v4-pro");
  assert.equal(resolvePiModelId("openai/gpt-5.6"), "openai/gpt-5.6");
});

test("code agents: pi 全局默认对 DeepSeek 固定走 flash 兜底", () => {
  // pi 自己的 settings.json 默认值：DeepSeek 家固定 flash，避免主模型换 pro 后默认账单上涨
  assert.equal(piFallbackModel("deepseek-v4-pro"), "deepseek-flash");
  assert.equal(piFallbackModel("deepseek-v4-flash"), "deepseek-flash");
  assert.equal(piFallbackModel(undefined), "deepseek-flash");
  // 非 DeepSeek 模型保持原样，避免把跨家模型名发给 pi
  assert.equal(piFallbackModel("openai/gpt-5.6"), "openai/gpt-5.6");
});

test("code agents: 执行手自身配置优先，未配置时跟随 Bot 模型", () => {
  // Bot 显式配置优先于全局默认与 Bot 自身模型
  assert.equal(
    resolveExecutorModel("pi", {
      configured: "deepseek-v4-flash",
      globalDefault: "deepseek-v4-pro",
      botModel: "qwen4-max",
    }),
    "deepseek-flash",
  );
  // 没有 Bot 端执行手配置时，先跟随 Bot 模型，再看执行手全局默认
  assert.equal(
    resolveExecutorModel("pi", {
      globalDefault: "deepseek-v4-pro",
      botModel: "deepseek-v4-flash",
    }),
    "deepseek-flash",
  );
  // Bot 模型也没有时才退回执行手全局默认
  assert.equal(
    resolveExecutorModel("pi", { globalDefault: "deepseek-v4-pro" }),
    "deepseek-v4-pro",
  );
  assert.equal(resolveExecutorModel("pi", { botModel: "deepseek-v4-pro" }), "deepseek-v4-pro");
  assert.equal(resolveExecutorModel("pi", {}), undefined);
  // 非 pi 不把宿主模型名硬塞给执行手，仍按显式配置 / 全局默认走
  assert.equal(resolveExecutorModel("codebuddy", { botModel: "deepseek-v4-pro" }), undefined);
  assert.equal(
    resolveExecutorModel("codebuddy", {
      configured: "glm-5.4",
      globalDefault: "gpt-5.6",
      botModel: "deepseek-v4-pro",
    }),
    "glm-5.4",
  );
  assert.equal(
    resolveExecutorModel("codebuddy", {
      globalDefault: "gpt-5.6",
      botModel: "deepseek-v4-pro",
    }),
    "gpt-5.6",
  );
});

test("code agents: 模型变更后不续聊旧 session", async () => {
  const workspace = await makeRepo();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-model-"));
  resetCodeAgentLocks();
  try {
    const store = new CodeAgentSessionStore(dataRoot);
    const seen: Array<{ model?: string; resumeSessionId?: string }> = [];
    const run = async (model: string) => {
      const tools = createCodeAgentTools({
        botId: "dev",
        workspace,
        settings: { provider: "pi", permission: "workspace-write", model },
        store,
        onCreateClient: async (clientOptions) => {
          seen.push({
            model: clientOptions.model,
            resumeSessionId: clientOptions.resumeSessionId,
          });
          return stubClient(async () => "done");
        },
      });
      await toolNamed(tools, "code_task").run(
        { goal: "g", acceptance: "a" },
        context(workspace),
      );
    };

    await run("deepseek-flash");
    await run("deepseek-flash");
    await run("deepseek-v4-pro");

    assert.deepEqual(
      seen.map((item) => item.model),
      ["deepseek-flash", "deepseek-flash", "deepseek-v4-pro"],
    );
    assert.equal(seen[0]?.resumeSessionId, undefined);
    assert.equal(seen[1]?.resumeSessionId, "session-1");
    assert.equal(seen[2]?.resumeSessionId, undefined, "模型变化后应重新建会话");
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("code agents: 只读挂载拒绝 ExitPlanMode，但放行普通只读工具", async () => {
  const policy = readOnlyPolicy();
  const allowOption = [{ optionId: "allow-1", kind: "allow_once" }];

  const escalate = await policy.decide({
    toolCall: { _meta: { "codebuddy.ai/toolName": "ExitPlanMode" } },
    options: allowOption,
  });
  assert.equal(escalate.allow, false);
  assert.match(escalate.reason, /只读挂载拒绝提升权限/);

  const readOnlyTool = await policy.decide({
    toolCall: { _meta: { "codebuddy.ai/toolName": "Glob" } },
    options: allowOption,
  });
  assert.equal(readOnlyTool.allow, true);
  assert.equal(readOnlyTool.optionId, "allow-1");
});

test("code agents: 只读挂载在 fs 层直接拒绝写入", async () => {
  const workspace = await makeRepo();
  try {
    const fs = createWorkspaceFs(workspace, { readOnly: true });
    await assert.rejects(
      () => fs.writeTextFile({ path: "x.txt", content: "hi" }),
      /read-only/,
    );
    // 读取不受影响
    const read = await fs.readTextFile({ path: "README.md" });
    assert.match(read.content, /sandbox/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("code agents: 空目录不会被误建为仓库", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-code-nogit-"));
  try {
    assert.equal(await snapshotRepo(dir), null);
    await mkdir(path.join(dir, "sub"), { recursive: true });
    assert.equal(await snapshotRepo(path.join(dir, "sub")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("code agents: 配置规整只保留本家字段，且拒绝明文 key 落盘", async () => {
  const pi = normalizeProviderConfig("pi", {
    apiKey: "sk-plaintext-should-not-be-stored",
    apiKeyRef: "vault://abc/secret",
    modelProvider: "deepseek",
    defaultModel: "deepseek-v4-flash",
    thinking: "high",
    sandbox: true, // pi 不该有这个字段
    baseUrl: "https://api.example.com/v1",
  });
  assert.equal(pi.apiKeyRef, "vault://abc/secret");
  assert.equal((pi as unknown as Record<string, unknown>).apiKey, undefined);
  assert.equal(pi.thinking, "high");
  assert.equal(pi.sandbox, undefined);
  assert.equal(pi.modelProvider, "deepseek");

  const cb = normalizeProviderConfig("codebuddy", {
    apiKeyRef: "vault://def/secret",
    authMethod: "api-key",
    internetEnvironment: "internal",
    fallbackModel: "glm-5.4",
    thinking: "high", // codebuddy 不该有
    modelProvider: "deepseek", // codebuddy 不该有
  });
  assert.equal(cb.thinking, undefined);
  assert.equal(cb.modelProvider, undefined);
  assert.equal(cb.fallbackModel, "glm-5.4");
  assert.equal(cb.internetEnvironment, "internal");

  const view = configView(pi, "pi", { hasApiKey: true, apiKeyLabel: "pi API key" });
  assert.equal(view.hasApiKey, true);
  assert.equal(view.apiKeyLabel, "pi API key");
  assert.doesNotMatch(JSON.stringify(view), /sk-plaintext/);
});

test("code agents: 执行手超时配置按范围规整", () => {
  const configured = normalizeProviderConfig("pi", {
    taskTimeoutSeconds: 1800,
    idleTimeoutSeconds: 300,
  });
  assert.equal(configured.taskTimeoutSeconds, 1800);
  assert.equal(configured.idleTimeoutSeconds, 300);

  const clamped = normalizeProviderConfig("pi", {
    taskTimeoutSeconds: 999_999,
    idleTimeoutSeconds: 1,
  });
  assert.equal(clamped.taskTimeoutSeconds, 7200);
  assert.equal(clamped.idleTimeoutSeconds, 30);

  const cleared = normalizeProviderConfig("pi", {
    taskTimeoutSeconds: 0,
    idleTimeoutSeconds: "abc",
  });
  assert.equal(cleared.taskTimeoutSeconds, undefined);
  assert.equal(cleared.idleTimeoutSeconds, undefined);
});

test("code agents: 配置 store 按 provider 隔离落盘", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-config-"));
  const store = new CodeAgentConfigStore(dataDir);
  try {
    const config = normalizeProviderConfig("pi", {
      apiKeyRef: "vault://abc/secret",
      defaultModel: "deepseek-v4-flash",
    });
    await store.write("pi", config);
    assert.equal((await store.read("pi"))?.defaultModel, "deepseek-v4-flash");
    assert.equal(await store.read("codebuddy"), null);
    const raw = await readFile(path.join(dataDir, "code-agents", "configs", "pi.json"), "utf8");
    assert.doesNotMatch(raw, /sk-|apiKey":/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents: 同一 provider 的多次派活合并为一条会话记录", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-runs-"));
  const store = new CodeAgentSessionStore(dataDir);
  try {
    await store.appendRunLog("dev", "code-aaa", '{"sessionUpdate":"task_brief","text":"第一次"}\n', "pi");
    await store.appendRunLog("dev", "code-bbb", '{"sessionUpdate":"task_brief","text":"第二次"}\n', "pi");
    const runs = await store.listRuns("dev");
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.taskId, "pi");
    const raw = await store.readRun("dev", "pi");
    assert.ok(raw?.includes("第一次"));
    assert.ok(raw?.includes("第二次"));
    assert.equal(await store.readRun("dev", "..%2Fsecret"), null);
    assert.equal((await store.listRuns("other")).length, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents: 终端接管占用 workspace 时 code_task 返回 BUSY", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-code-attach-"));
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "hl-code-attach-data-"));
  resetCodeAgentLocks();
  try {
    const acquired = acquireWorkspaceAttach(workspace);
    assert.equal(acquired, true);
    assert.equal(isWorkspaceAttached(workspace), true);

    const tools = createCodeAgentTools({
      botId: "dev",
      workspace,
      settings: { provider: "pi", permission: "workspace-write" },
      store: new CodeAgentSessionStore(dataRoot),
      onCreateClient: async () => stubClient(async () => "should not run"),
    });
    const result = await toolNamed(tools, "code_task").run(
      { goal: "g", acceptance: "a" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "BUSY");

    releaseWorkspaceAttach(workspace);
    assert.equal(isWorkspaceAttached(workspace), false);
  } finally {
    resetCodeAgentLocks();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("执行手凭据优先级：执行手 > Bot 模型条目 > 全局", async () => {
  const { codeAgentEnvForBot } = await import(
    "../../packages/host/src/manager/code-agent-api.ts"
  );
  const globalEnv = { PI_CODING_AGENT_DIR: "/tmp/pi", DEEPSEEK_API_KEY: "global-key" };
  const botModel = { name: "deepseek", provider: "deepseek", model: "deepseek-v3", apiKey: "bot-key" } as never;

  // 执行手自己配了 key：Bot 与全局都不能覆盖
  assert.deepEqual(
    codeAgentEnvForBot("pi", botModel, globalEnv, true),
    globalEnv,
  );
  // 执行手没配 key：Bot 模型条目的 key 覆盖全局兜底
  assert.equal(
    codeAgentEnvForBot("pi", botModel, globalEnv, false)?.DEEPSEEK_API_KEY,
    "bot-key",
  );
  // Bot 也没 key：保留全局兜底
  assert.equal(
    codeAgentEnvForBot("pi", undefined, globalEnv, false)?.DEEPSEEK_API_KEY,
    "global-key",
  );
  // 非 pi 执行手不参与该优先级
  assert.deepEqual(
    codeAgentEnvForBot("codebuddy", botModel, globalEnv, false),
    globalEnv,
  );
});

test("pi per-bot 配置：只在 Bot 条目改了 provider/baseUrl/key 时覆盖", async () => {
  const { resolveBotPiConfig } = await import(
    "../../packages/host/src/manager/code-agent-api.ts"
  );
  const base = {
    globalProvider: "deepseek",
    globalBaseUrl: "https://api.deepseek.com",
    ownKeyConfigured: false,
  };
  assert.equal(resolveBotPiConfig({ ...base, botModel: undefined }), undefined);
  const plain = {
    name: "main",
    provider: "deepseek",
    model: "deepseek-v3",
    baseUrl: "https://api.deepseek.com",
  };
  assert.equal(resolveBotPiConfig({ ...base, botModel: plain as never }), undefined);
  const withKey = { ...plain, apiKey: "bot-key" } as never;
  assert.deepEqual(resolveBotPiConfig({ ...base, botModel: withKey }), {
    provider: "deepseek",
    apiKey: "bot-key",
  });
  const qwen = {
    ...plain,
    provider: "qwen",
    baseUrl: "https://dashscope.example.com",
  } as never;
  assert.deepEqual(resolveBotPiConfig({ ...base, botModel: qwen }), {
    provider: "qwen",
    baseUrl: "https://dashscope.example.com",
  });
  // 执行手自己配了 key：Bot 条目不能再覆盖
  assert.equal(resolveBotPiConfig({ ...base, botModel: withKey, ownKeyConfigured: true }), undefined);
});

test("pi per-bot 配置目录：provider/baseUrl/key 三者对齐且不落盘密钥", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-pi-bot-"));
  const botId = path.basename(root);
  try {
    const { codeAgentApi } = await import(
      "../../packages/host/src/manager/code-agent-api.ts"
    );
    const ctx = {
      store: { root },
      codeAgentConfigs: { read: async () => null },
      config: { provider: "deepseek", apiKey: "global-key" },
      models: [],
      model: "main",
      codeAgentOwnKeyProviders: new Set(),
    } as never;
    const botModel = {
      name: "gateway",
      provider: "qwen",
      model: "qwen-plus",
      baseUrl: "https://dashscope.example.com",
      apiKey: "bot-key",
    };
    const env = await codeAgentApi.prepareBotPiEnv.call(
      ctx,
      botId,
      botModel as never,
      "deepseek-v4-flash",
      (value: string) => value,
    );
    const dir = path.resolve(root, "..", "code-agents", "pi-config", "bots", botId);
    assert.equal(env.PI_CODING_AGENT_DIR, dir);
    assert.equal(env.DASHSCOPE_API_KEY, "bot-key");

    const settings = JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, "qwen");
    assert.equal(settings.defaultModel, "deepseek-flash");
    const models = JSON.parse(await readFile(path.join(dir, "models.json"), "utf8"));
    assert.equal(models.providers.qwen.baseUrl, "https://dashscope.example.com");
    for (const file of ["settings.json", "models.json"]) {
      assert.equal((await readFile(path.join(dir, file), "utf8")).includes("bot-key"), false);
    }

    // Bot 条目没写 key 时沿用宿主全局 key，避免换了 provider 拿不到凭据
    const noKey = await codeAgentApi.prepareBotPiEnv.call(
      ctx,
      botId,
      { ...botModel, apiKey: undefined } as never,
      undefined,
      (value: string) => value,
    );
    assert.equal(noKey.DASHSCOPE_API_KEY, "global-key");
    assert.equal(noKey.DEEPSEEK_API_KEY, undefined);
  } finally {
    await rm(path.resolve(root, "..", "code-agents"), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("code agents: run log rotates and readRun merges shards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-runlog-"));
  try {
    const store = new CodeAgentSessionStore(root, { maxRunLogBytes: 200 });
    await store.appendRunLog("main", "task-1", "# provider=pi\nfirst-chunk\n", "pi");
    await store.appendRunLog("main", "task-1", "x".repeat(180), "pi");
    await store.appendRunLog("main", "task-1", "last-chunk\n", "pi");

    const dir = path.join(root, "main", "runs");
    assert.ok(existsSync(path.join(dir, "pi.1.log")), "超出阈值的旧日志应归档");
    const log = await store.readRun("main", "pi");
    assert.match(log ?? "", /first-chunk/);
    assert.match(log ?? "", /last-chunk/);
    assert.equal(
      (log ?? "").match(/# provider=/g)?.length ?? 0,
      0,
      "分片开头的 provider 标记应被剥离",
    );

    const runs = await store.listRuns("main");
    assert.equal(runs.length, 1, "轮转分片不应被当成独立会话");
    assert.ok((runs[0]?.bytes ?? 0) > 180, "会话大小应包含归档分片");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
