import test from "node:test";
import assert from "node:assert/strict";
import { parseRunLog } from "../../packages/client/src/ui/code-agent/run-log.ts";
import {
  buildConfig,
  commandLine,
  draftFrom,
  emptyDraft,
  parsePairs,
  splitList,
} from "../../packages/client/src/ui/mcp/draft.ts";

test("ui run-log: 合并流式片段、挂载工具结果并过滤协议噪音", () => {
  const raw = [
    JSON.stringify({
      update: { sessionUpdate: "task_brief", text: "## 目标\n修复登录" },
    }),
    JSON.stringify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你" } }),
    JSON.stringify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好" } }),
    JSON.stringify({ sessionUpdate: "tool_call", toolCallId: "t1", title: "运行测试" }),
    JSON.stringify({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "text", text: "5 passed" }],
    }),
    JSON.stringify({ sessionUpdate: "usage_update", used: 1200, size: 200_000 }),
    JSON.stringify({ sessionUpdate: "available_commands_update" }),
    "plain noise",
  ].join("\n");

  const entries = parseRunLog(raw);
  assert.equal(entries[0]?.kind, "goal");
  assert.match(entries[0]?.text ?? "", /修复登录/);
  assert.equal(entries[1]?.kind, "message");
  assert.equal(entries[1]?.text, "你好", "连续 message chunk 应合并");
  assert.equal(entries[2]?.kind, "tool");
  assert.equal(entries[2]?.detail, "5 passed");
  assert.equal(entries[2]?.status, "done");
  assert.equal(entries[3]?.kind, "usage");
  assert.match(entries[3]?.text ?? "", /1,200/);
  assert.equal(entries[4]?.kind, "raw");
  assert.equal(entries[4]?.text, "plain noise");
});

test("ui run-log: 找不到工具卡片的输出单独成条，失败状态保留", () => {
  const raw = [
    JSON.stringify({
      sessionUpdate: "tool_call_update",
      toolCallId: "missing",
      status: "failed",
      content: [{ type: "text", text: "boom" }],
    }),
    JSON.stringify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想" } }),
    JSON.stringify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "一下" } }),
  ].join("\n");
  const entries = parseRunLog(raw);
  assert.equal(entries[0]?.kind, "result");
  assert.match(entries[0]?.text ?? "", /boom/);
  assert.equal(entries[1]?.kind, "thought");
  assert.equal(entries[1]?.text, "想一下");
});

test("ui mcp draft: stdio 配置只带非空字段并解析列表", () => {
  const draft = {
    ...emptyDraft(),
    name: "local-echo",
    command: "node",
    args: "server.mjs\n--flag",
    env: "TOKEN=abc\nIGNORED\nEMPTY=",
    cwd: " /tmp/demo ",
    timeoutMs: "15000",
    allowTools: "read, write\nsearch",
    denyTools: "bash，delete",
    allowDestructive: false,
    allowPrivate: true,
  };
  const config = buildConfig(draft);
  assert.equal(config.name, "local-echo");
  assert.equal(config.transport, "stdio");
  assert.equal(config.command, "node");
  assert.deepEqual(config.args, ["server.mjs", "--flag"]);
  assert.deepEqual(config.env, { TOKEN: "abc" });
  assert.equal(config.cwd, "/tmp/demo");
  assert.equal(config.timeoutMs, 15_000);
  assert.deepEqual(config.allowTools, ["read", "write", "search"]);
  assert.deepEqual(config.denyTools, ["bash", "delete"]);
  assert.equal(config.allowDestructive, false);
  assert.equal(config.allowPrivate, true);
  assert.equal("url" in config, false);
});

test("ui mcp draft: http 配置、空值省略与 draftFrom 映射", () => {
  const draft = {
    ...emptyDraft(),
    name: "remote",
    transport: "http" as const,
    url: " https://example.com/mcp ",
    headers: "Authorization: Bearer x\nbad-line",
    timeoutMs: "abc",
  };
  const config = buildConfig(draft);
  assert.equal(config.transport, "http");
  assert.equal(config.url, "https://example.com/mcp");
  assert.deepEqual(config.headers, { Authorization: "Bearer x" });
  assert.equal("command" in config, false);
  assert.equal("timeoutMs" in config, false, "非法 timeout 不应写入");

  const server = draftFrom({
    name: "echo",
    transport: "stdio",
    command: "npx",
    args: ["-y", "echo"],
    cwd: "/tmp",
    timeoutMs: 30_000,
    allowTools: ["read"],
    denyTools: [],
    allowDestructive: true,
    allowPrivate: false,
    enabled: true,
    trusted: true,
    source: "web",
    state: "connected",
    toolCount: 0,
    tools: [],
  } as never);
  assert.equal(server.name, "echo");
  assert.equal(server.args, "-y\necho");
  assert.equal(server.timeoutMs, "30000");
  assert.equal(server.allowTools, "read");
  assert.equal(server.allowDestructive, true);
  assert.equal(commandLine({ transport: "http", url: "https://x/mcp" } as never), "https://x/mcp");
  assert.equal(commandLine({ transport: "stdio", command: "node", args: ["a.js"] } as never), "node a.js");
});

test("ui mcp draft: 键值/列表解析拒绝空键半行", () => {
  assert.equal(parsePairs("=x\nKEY=\nOK=1", "=")?.KEY, undefined);
  assert.deepEqual(parsePairs("=x\nKEY=\nOK=1", "="), { OK: "1" });
  assert.deepEqual(splitList("a, b\nc，d"), ["a", "b", "c", "d"]);
});
