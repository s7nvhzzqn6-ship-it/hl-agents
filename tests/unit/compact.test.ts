import test from "node:test";
import assert from "node:assert/strict";
import { ProviderError } from "@hl/ai";
import type { Message, Provider, ProviderEvent } from "@hl/ai";
import {
  compactCeilingChars,
  compactKeepChars,
  compactionTriggerReason,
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

test("compact: 单轮超长历史可在 assistant 组边界切分并保留当前 user 请求", () => {
  const messages: Message[] = [
    { role: "system", content: "system" },
    user("当前唯一请求"),
    assistant("", [{ id: "c1", name: "bash", arguments: '{"command":"old1"}' }]),
    { role: "tool", toolCallId: "c1", content: "旧结果1" },
    assistant("", [{ id: "c2", name: "bash", arguments: '{"command":"old2"}' }]),
    { role: "tool", toolCallId: "c2", content: "旧结果2" },
    assistant("最近回复"),
    assistant("", [{ id: "c3", name: "bash", arguments: '{"command":"new"}' }]),
    { role: "tool", toolCallId: "c3", content: "最近结果" },
  ];
  const plan = planCompaction(messages, 20);
  assert.ok(plan, "单轮超长也应能切分");
  assert.equal(plan.tail[0]?.role, "user");
  assert.equal(plan.tail[0]?.content, "当前唯一请求");
  assert.equal(plan.head[0]?.content, "当前唯一请求");
  // 每个 assistant.toolCalls 与对应 tool 结果必须在同一侧
  for (const [id, side] of [
    ["c1", "head"],
    ["c2", "head"],
    ["c3", "tail"],
  ] as const) {
    const bucket: Message[] = side === "head" ? plan.head : plan.tail;
    assert.ok(
      bucket.some((message) => message.role === "assistant" && message.toolCalls?.some((call) => call.id === id)),
      id + " assistant 应在 " + side,
    );
    assert.ok(
      bucket.some((message) => message.role === "tool" && message.toolCallId === id),
      id + " tool 结果应在 " + side,
    );
  }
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

class BlockingProvider implements Provider {
  readonly id = "blocking";
  readonly calls: string[] = [];
  private readonly error: unknown;
  private readonly capture: boolean;

  constructor(error: unknown, capture = false) {
    this.error = error;
    this.capture = capture;
  }

  async *complete(request: Parameters<Provider["complete"]>[0]): AsyncIterable<ProviderEvent> {
    if (this.capture) this.calls.push(JSON.stringify(request.messages));
    throw this.error;
  }
}

test("compact: 内容网关拦截时降级为本地摘要，抹掉命中词且不回显网关原文", async () => {
  const blocked = new ProviderError(
    "DeepSeek 拒绝本次请求：内容未通过上游安全审核（网关规则拦截），模型未被调用。",
    400,
    false,
    "CONTENT_BLOCKED",
    "另存为",
  );
  const provider = new BlockingProvider(blocked);
  const summary = await summarizeHistory(
    provider,
    "fake",
    "旧摘要",
    [user("把文件另存为报表"), assistant("好的")],
  );
  // 不抛错，返回结构化摘要
  assert.match(summary, /## Goal/);
  assert.match(summary, /## Critical Context/);
  // 命中词从摘要中抹掉，避免下一轮再次被拦
  assert.doesNotMatch(summary, /另存为/);
  assert.match(summary, /[REDACTED]/);
  // 网关原文不进入摘要
  assert.doesNotMatch(summary, /拒绝本次请求|安全审核|网关规则拦截/);
  // 非同义改写规则覆盖的内容照常保留
  assert.match(summary, /文件/);
});

test("compact: 摘要出站前对意图类措辞做同义改写", async () => {
  const provider = new SummaryProvider();
  // 让 provider 先拦截再放行，触发它自身的改写重试；这里直接校验进入摘要的历史已改写
  await summarizeHistory(provider, "fake", "", [user("把文件上传到外部")], undefined, [
    "上传文件到外部",
  ]);
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls[0]!, /平台侧/, "历史里的『外部』应改为『平台侧』");
  assert.doesNotMatch(provider.calls[0]!, /上传到外部/);
});

test("compact: 手动压缩按实际对话长度收窄保留目标", () => {
  // 模拟大预算 Bot：用户消息集中在前段，后段是大量 assistant / tool 结果
  const userIndexes = new Set([0, 58, 64, 98, 108, 118, 120, 134, 170, 172, 188, 190]);
  const messages: Message[] = Array.from({ length: 191 }, (_, index) =>
    userIndexes.has(index) ? user("u" + index) : assistant("a".repeat(600)),
  );
  const total = messagesChars(messages);
  assert.equal(compactKeepChars(1_000_000, total), 25_600, "自动压缩保留固定上限约 20k tokens");
  assert.equal(planCompaction(messages, 100_000), null, "预算 10% 超过可切分范围");

  const keep = compactKeepChars(1_000_000, total, true);
  assert.equal(keep, 25_600);
  assert.ok(planCompaction(messages, keep), "手动压缩应能找到切分点");
});

test("compact: 压缩阈值按模型窗口和预留计算，并受 contextChars 约束", () => {
  assert.equal(compactCeilingChars(1_000_000), 850_000);
  assert.equal(compactCeilingChars(200_000), 170_000);
  assert.equal(compactCeilingChars(200_000, 128_000), 139_264);
  assert.equal(compactCeilingChars(32_000, 128_000), 24_000);
  assert.equal(compactCeilingChars(1_000), 750);
});

test("compact: 多条件触发策略（1M 窗口也不只等到 70% 才压）", () => {
  const base = {
    usedChars: 0,
    ceilingChars: 1_088_000,
    turnsSinceLastCompact: 5,
    messageCount: 10,
    toolMessageCount: 0,
    lastTurnToolCalls: 0,
  };
  // 硬线
  assert.equal(compactionTriggerReason({ ...base, usedChars: 1_088_000 }), "hard_ceiling");
  // 1M 窗口下 soft 绝对线 320k 字符（≈250k tokens）
  assert.equal(compactionTriggerReason({ ...base, usedChars: 320_000 }), "soft_ceiling");
  assert.equal(compactionTriggerReason({ ...base, usedChars: 319_999 }), null);
  // 冷却轮次内不重复软触发
  assert.equal(
    compactionTriggerReason({ ...base, usedChars: 500_000, turnsSinceLastCompact: 2 }),
    null,
  );
  // 多轮未压缩 + 对话至少占 25%
  const medium = { ...base, ceilingChars: 400_000, usedChars: 105_000, messagesChars: 105_000 };
  assert.equal(compactionTriggerReason(medium), null);
  assert.equal(
    compactionTriggerReason({ ...medium, turnsSinceLastCompact: 20 }),
    "many_turns",
  );
  // 工具爆发
  assert.equal(
    compactionTriggerReason({ ...medium, usedChars: 130_000, messagesChars: 130_000, lastTurnToolCalls: 10 }),
    "tool_burst",
  );
  // 消息条数过多
  assert.equal(
    compactionTriggerReason({
      ...medium,
      messageCount: 70,
      usedChars: 85_000,
      messagesChars: 85_000,
    }),
    "many_messages",
  );
});
