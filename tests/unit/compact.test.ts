import test from "node:test";
import assert from "node:assert/strict";
import type { Message, Provider, ProviderEvent } from "@hl/ai";
import {
  compactKeepChars,
  formatForSummary,
  messageChars,
  messagesChars,
  planCompaction,
  summarizeHistory,
} from "@hl/host";

function user(content: string): Message {
  return { role: "user", content };
}

function assistant(content: string, toolCalls?: Message["toolCalls"]): Message {
  return { role: "assistant", content, ...(toolCalls ? { toolCalls } : {}) };
}

test("compact: 字符统计包含工具调用参数", () => {
  const plain = assistant("hello");
  const withCall = assistant("hello", [
    { id: "call-1", name: "read", arguments: '{"path":"a.txt"}' },
  ]);
  assert.ok(messageChars(withCall) > messageChars(plain));
  assert.equal(messagesChars([user("hi"), plain]), messageChars(user("hi")) + messageChars(plain));
  assert.equal(messagesChars([]), 0);
});

test("compact: 只在 user 边界切分，不拆开工具调用与结果", () => {
  const messages: Message[] = [
    { role: "system", content: "system" },
    user("第一轮"),
    assistant("", [{ id: "call-1", name: "read", arguments: "{}" }]),
    { role: "tool", content: "tool result", toolCallId: "call-1" },
    assistant("第一轮回答"),
    user("第二轮"),
    assistant("第二轮回答"),
  ];
  const plan = planCompaction(messages, 1);
  assert.ok(plan);
  assert.equal(plan.tail[0]?.role, "user");
  assert.equal(plan.tail[0]?.content, "第二轮");
  assert.equal(plan.head[0]?.role, "user");
  assert.ok(
    plan.head.some((message) => message.role === "assistant" && message.toolCalls?.length === 1),
    "工具调用应留在 head",
  );
  assert.ok(plan.head.some((message) => message.role === "tool"), "工具结果不能被拆到 tail");

  for (const message of plan.head) assert.notEqual(message.role, "system");
});

test("compact: 无法切分时返回 null", () => {
  assert.equal(planCompaction([], 100), null);
  assert.equal(planCompaction([{ role: "system", content: "only system" }], 100), null);
  assert.equal(planCompaction([user("只有一轮"), assistant("回答")], 100_000), null);
  assert.equal(planCompaction([user("唯一一轮")], 0), null);
});

test("compact: 摘要输入保留角色与工具信息并截断超长内容", () => {
  const long = "x".repeat(2_000);
  const text = formatForSummary([
    user("需求"),
    assistant(long, [{ id: "call-1", name: "bash", arguments: "npm test" }]),
    { role: "tool", content: long, toolCallId: "call-1" },
  ]);
  assert.match(text, /User: 需求/);
  assert.match(text, /Assistant: x+/);
  assert.match(text, /Tool call: bash npm test/);
  assert.match(text, /Tool result: x+/);
  assert.ok(text.length < 2_000, "单条超长内容应被截断");
});

class SummaryProvider implements Provider {
  readonly id = "summary";
  readonly calls: string[] = [];

  async *complete(request: Parameters<Provider["complete"]>[0]): AsyncIterable<ProviderEvent> {
    this.calls.push(JSON.stringify(request.messages));
    yield { type: "text", delta: "## Goal\n完成测试" };
    yield { type: "done", stopReason: "end" };
  }
}

test("compact: summarizeHistory 合并历史并跳过空历史", async () => {
  const provider = new SummaryProvider();
  const summary = await summarizeHistory(provider, "fake", "", [user("继续做测试"), assistant("好的")]);
  assert.match(summary, /## Goal/);
  assert.equal(provider.calls.length, 1);

  const existing = await summarizeHistory(provider, "fake", "旧摘要", []);
  assert.equal(existing, "旧摘要");
  assert.equal(provider.calls.length, 1, "空历史不应调用 provider");
});

test("compact: 手动压缩按实际对话长度收窄保留目标", () => {
  // 模拟大预算 Bot：用户消息集中在前段，后段是大量 assistant / tool 结果
  const userIndexes = new Set([0, 58, 64, 98, 108, 118, 120, 134, 170, 172, 188, 190]);
  const messages: Message[] = Array.from({ length: 191 }, (_, index) =>
    userIndexes.has(index) ? user("u" + index) : assistant("a".repeat(600)),
  );
  const total = messagesChars(messages);
  assert.equal(compactKeepChars(1_000_000, total), 100_000, "自动压缩仍按预算比例");
  assert.equal(planCompaction(messages, 100_000), null, "预算 10% 超过可切分范围");

  const keep = compactKeepChars(1_000_000, total, true);
  assert.ok(keep < 40_000);
  assert.ok(planCompaction(messages, keep), "手动压缩应能找到切分点");
});
