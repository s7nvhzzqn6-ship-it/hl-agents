import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunEvent, ToolContext } from "@hl/agent-core";
import { createHarness, createReadTool, createBashTool } from "@hl/harness";
import { loadConfig } from "@hl/harness";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

async function tempWorkspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "hl-m0-"));
}

test("M0 e2e: model calls write, file lands, reply returns", async () => {
  const workspace = await tempWorkspace();
  try {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_write",
            name: "write",
            arguments: JSON.stringify({ path: "notes/hello.md", content: "hello from m0\n" }),
          },
        },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "written" },
        { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } },
        { type: "done", stopReason: "end" },
      ],
    ]);

    const { runtime, registry } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 4,
        maxToolCalls: 4,
        configPath: null,
      },
      provider,
      allowBash: true,
    });

    const events: RunEvent[] = [];
    for await (const event of runtime.run("write notes/hello.md", new AbortController().signal)) {
      events.push(event);
    }

    assert.equal(await readFile(path.join(workspace, "notes/hello.md"), "utf8"), "hello from m0\n");
    assert.ok(events.some((event) => event.type === "tool_result" && event.result.ok));
    assert.ok(events.some((event) => event.type === "text" && event.delta === "written"));
    const doneEvents = events.filter((event) => event.type === "done");
    assert.equal(doneEvents.length, 1);
    assert.deepEqual(
      doneEvents[0]?.type === "done" ? doneEvents[0].usage : undefined,
      { inputTokens: 13, outputTokens: 7 },
    );

    const read = registry.get("read");
    assert.ok(read);
    const result = await read.run({ path: "notes/hello.md" }, context(workspace));
    assert.equal(result.ok, true);
    assert.match(result.content, /hello from m0/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("M0 runtime: tool budget keeps history valid", async () => {
  const workspace = await tempWorkspace();
  try {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_budget",
            name: "write",
            arguments: JSON.stringify({ path: "never.txt", content: "x" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
    ]);
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 4,
        maxToolCalls: 0,
        configPath: null,
      },
      provider,
      allowBash: true,
    });

    for await (const _event of runtime.run("try a tool", new AbortController().signal)) {
      // consume
    }

    const messages = runtime.getMessages();
    const assistant = messages.find(
      (message) => message.role === "assistant" && message.toolCalls?.length,
    );
    const tool = messages.find((message) => message.role === "tool");
    assert.ok(assistant);
    assert.ok(tool);
    assert.equal(tool.toolCallId, "call_budget");
    assert.match(tool.content, /TOOL_BUDGET/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("M0 runtime: budget exhaustion still returns a partial summary", async () => {
  const workspace = await tempWorkspace();
  try {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_budget_summary",
            name: "write",
            arguments: JSON.stringify({ path: "partial.txt", content: "x" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "已写入 partial.txt，但工具预算用尽，后续步骤未完成。" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 8,
        maxToolCalls: 0,
        configPath: null,
      },
      provider,
      allowBash: true,
    });

    const events: RunEvent[] = [];
    for await (const event of runtime.run("write then stop", new AbortController().signal)) {
      events.push(event);
    }
    assert.ok(
      events.some((event) => event.type === "text" && event.delta.includes("已写入 partial.txt")),
      "预算耗尽时应输出模型收尾总结",
    );
    assert.ok(
      events.some((event) => event.type === "error" && event.code === "TOOL_BUDGET"),
      "仍应保留 TOOL_BUDGET 错误码",
    );
    assert.ok(
      runtime
        .getMessages()
        .some((message) => message.role === "assistant" && message.content.includes("partial.txt")),
      "收尾总结应写回消息，供下一轮继续",
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("M0 tools: edit, path guard, bash allow/deny and exit code", async () => {
  const workspace = await tempWorkspace();
  try {
    const write = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 2,
        maxToolCalls: 2,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: true,
    }).registry;

    const writeTool = write.get("write");
    const editTool = write.get("edit");
    const readTool = createReadTool();
    assert.ok(writeTool && editTool && readTool);

    const wrote = await writeTool.run({ path: "a.txt", content: "hello world" }, context(workspace));
    assert.equal(wrote.ok, true);

    const edited = await editTool.run(
      { path: "a.txt", old_string: "world", new_string: "m0" },
      context(workspace),
    );
    assert.equal(edited.ok, true);
    const readBack = await readTool.run({ path: "a.txt" }, context(workspace));
    assert.equal(readBack.ok, true);
    assert.equal(readBack.content, "hello m0");

    const scriptPath = path.join(workspace, "script.sh");
    await writeFile(scriptPath, "echo hi", { mode: 0o755 });
    const modeBefore = (await stat(scriptPath)).mode & 0o777;
    const scriptEdit = await editTool.run(
      { path: "script.sh", old_string: "hi", new_string: "bye" },
      context(workspace),
    );
    assert.equal(scriptEdit.ok, true);
    // Windows 的 Node 不保留 Unix 权限位；这里只要求 edit 不改变原权限。
    assert.equal((await stat(scriptPath)).mode & 0o777, modeBefore);
    if (process.platform !== "win32") assert.equal(modeBefore, 0o755);

    const escaped = await readTool.run({ path: "../outside.txt" }, context(workspace));
    assert.equal(escaped.ok, false);
    assert.equal(escaped.error?.code, "PATH_OUTSIDE_WORKSPACE");

    // Windows 创建文件符号链接需要管理员权限；该守卫在 POSIX 上验证。
    if (process.platform !== "win32") {
      const outside = path.join(path.dirname(workspace), "outside.txt");
      await writeFile(outside, "secret", "utf8");
      await symlink(outside, path.join(workspace, "link.txt"));
      const linked = await readTool.run({ path: "link.txt" }, context(workspace));
      assert.equal(linked.ok, false);
      assert.equal(linked.error?.code, "PERMISSION");
    }

    const denied = createBashTool({ allowed: false });
    const deniedResult = await denied.run({ command: "echo hi" }, context(workspace));
    assert.equal(deniedResult.ok, false);
    assert.equal(deniedResult.error?.code, "PERMISSION");

    const bash = createBashTool({ allowed: true });
    const okResult = await bash.run({ command: "printf hi" }, context(workspace));
    assert.equal(okResult.ok, true);
    assert.match(okResult.content, /hi/);

    const failed = await bash.run({ command: "exit 3" }, context(workspace));
    assert.equal(failed.ok, false);
    assert.equal(failed.error?.code, "EXIT_NONZERO");
    assert.equal(failed.meta?.exitCode, 3);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("M0 config: loads YAML and rejects a key inside the workspace", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hl-config-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace, { recursive: true });
    const configPath = path.join(root, "config.yaml");
    await writeFile(
      configPath,
      [
        "provider:",
        "  kind: deepseek",
        "  model: deepseek-v4-flash",
        "  api_key: test-key",
        "workspace: ./ws",
        "max_steps: 8",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig({ path: configPath, cwd: root });
    assert.equal(config.model, "deepseek-v4-flash");
    // macOS 的 /var 是 /private/var 的符号链接，loadConfig 会返回真实路径
    assert.equal(config.workspace, await realpath(workspace));
    assert.equal(config.maxSteps, 8);

    const inside = path.join(workspace, ".hl");
    await mkdir(inside, { recursive: true });
    const insideConfig = path.join(inside, "config.yaml");
    await writeFile(
      insideConfig,
      ["provider:", "  kind: deepseek", "  api_key: test-key", "workspace: ."].join("\n"),
      "utf8",
    );
    await assert.rejects(
      () => loadConfig({ path: insideConfig, cwd: workspace }),
      /api_key must live outside the workspace/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("M0 config: project layer inherits global provider", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hl-layers-"));
  try {
    const globalPath = path.join(root, "global.yaml");
    const projectPath = path.join(root, "project.yaml");
    await writeFile(
      globalPath,
      ["provider:", "  kind: deepseek", "  model: global-model", "  api_key: global-key", "max_steps: 8"].join("\n"),
      "utf8",
    );
    await writeFile(
      projectPath,
      ["workspace: ./ws", "provider:", "  model: project-model", "max_steps: 12"].join("\n"),
      "utf8",
    );

    const config = await loadConfig({ cwd: root, globalPath, projectPath });
    assert.equal(config.model, "project-model");
    assert.equal(config.apiKey, "global-key");
    assert.equal(config.workspace, path.join(root, "ws"));
    assert.equal(config.maxSteps, 12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
