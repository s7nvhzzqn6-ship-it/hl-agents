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
import { formatHexDump, parsePcap } from "../../packages/client/src/ui/app/pcap.ts";
import { botIdFromArtifactUrl, collectArtifacts } from "../../packages/client/src/ui/app/artifacts.ts";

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

test("ui pcap: 解析经典 pcap 包记录并生成十六进制视图", () => {
  const bytes = new Uint8Array(24 + 16 + 4 + 16 + 2);
  const view = new DataView(bytes.buffer);
  [0xd4, 0xc3, 0xb2, 0xa1].forEach((value, index) => {
    bytes[index] = value;
  });
  view.setUint16(4, 2, true);
  view.setUint16(6, 4, true);
  view.setUint32(16, 65_535, true);
  view.setUint32(20, 1, true);

  let offset = 24;
  view.setUint32(offset, 1000, true);
  view.setUint32(offset + 4, 500_000, true);
  view.setUint32(offset + 8, 4, true);
  view.setUint32(offset + 12, 4, true);
  bytes.set([0x45, 0x00, 0x00, 0x1c], offset + 16);
  offset += 16 + 4;

  view.setUint32(offset, 1001, true);
  view.setUint32(offset + 8, 2, true);
  view.setUint32(offset + 12, 2, true);
  bytes.set([0xff, 0xfe], offset + 16);

  const info = parsePcap(bytes);
  assert.equal(info.format, "pcap");
  assert.equal(info.version, "2.4");
  assert.equal(info.linkType, 1);
  assert.equal(info.packets.length, 2);
  assert.equal(info.packets[0]?.capturedLength, 4);
  assert.equal(info.packets[1]?.offset, 24 + 16 + 4 + 16);
  assert.match(formatHexDump(bytes, info.packets[0]!.offset, 4), /45 00 00 1c/);
  assert.match(formatHexDump(bytes, info.packets[0]!.offset, 4), /\|E\.\.\.\|/);
  // 分栏面板里用 8 列，保证十六进制与 ASCII 在同一行且不被裁掉
  assert.ok(formatHexDump(bytes, info.packets[0]!.offset, 4, 8).split("\n")[0]!.length <= 45);
  assert.equal(parsePcap(new Uint8Array([0x0a, 0x0d, 0x0d, 0x0a, 0, 0, 0, 0])).format, "pcapng");
});

test("ui artifacts: 委托产物按 URL 中的 Bot 找工作区", () => {
  const file = {
    name: "signaling-sample.pcap",
    path: "signaling-sample.pcap",
    url: "/api/bots/bot/workspace/file?path=signaling-sample.pcap",
  };
  assert.equal(botIdFromArtifactUrl(file, "main"), "bot");
  assert.equal(botIdFromArtifactUrl({ url: "" }, "main"), "main");

  const snapshot = {
    turns: [
      {
        id: "t1",
        botId: "main",
        startedAt: 1,
        files: [file],
      },
    ],
  } as never;
  const [artifact] = collectArtifacts(snapshot, null);
  assert.equal(artifact?.botId, "bot");
  assert.equal(artifact?.path, "signaling-sample.pcap");
});
