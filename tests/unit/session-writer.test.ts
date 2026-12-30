import { test } from "vitest";
import assert from "node:assert/strict";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { emptySessionState } from "@hl/host";
import { updateSessionState } from "@hl/domain-bots";

class ScriptedWriter implements Provider {
  readonly id = "scripted-writer";
  prompt = "";
  private readonly response: string;

  constructor(response: string) {
    this.response = response;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.prompt = request.messages.map((message) => message.content).join("\n");
    yield { type: "text", delta: this.response };
    yield { type: "done", stopReason: "end" };
  }
}

test("session writer: parses fenced JSON and carries previous state context", async () => {
  const provider = new ScriptedWriter(
    [
      "```json",
      JSON.stringify({
        currentTopic: "整理长期记忆方案",
        openCommitments: [{ text: "周五前交评审稿", due: "2026-11-28" }],
        constraints: ["只用本地存储"],
        decisions: [],
        pendingQuestions: [],
        corrections: [{ key: "user.city", oldText: "北京", newText: "上海" }],
        nextAction: "先做第一步",
      }),
      "```",
    ].join("\n"),
  );
  const previous = emptySessionState("2026-11-26T00:00:00.000Z");
  previous.currentTopic = "旧话题";

  const next = await updateSessionState(
    provider,
    "fake",
    previous,
    [
      {
        role: "user",
        content: "以后都按本地优先做，先做第一步",
      },
    ],
  );

  assert.equal(next.currentTopic, "整理长期记忆方案");
  assert.deepEqual(next.openCommitments, [{ text: "周五前交评审稿", due: "2026-11-28" }]);
  assert.deepEqual(next.corrections, [
    { key: "user.city", oldText: "北京", newText: "上海" },
  ]);
  assert.notEqual(next.updatedAt, "2026-11-26T00:00:00.000Z");
  assert.match(provider.prompt, /structured session state/);
  assert.match(provider.prompt, /旧话题/);
  assert.match(provider.prompt, /以后都按本地优先做/);
});

test("session writer: 回报 Writer 调用的 usage 与时间", async () => {
  const provider: Provider = {
    id: "usage-writer",
    async *complete(): AsyncIterable<ProviderEvent> {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "测试",
          openCommitments: [],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "",
        }),
      };
      yield {
        type: "usage",
        usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 400 },
      };
      yield { type: "done", stopReason: "end" };
    },
  };
  const calls: Array<{ usage: unknown; at: number }> = [];
  await updateSessionState(
    provider,
    "fake",
    null,
    [{ role: "user", content: "hi" }],
    undefined,
    undefined,
    (usage, at) => calls.push({ usage, at }),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.usage, {
    inputTokens: 500,
    outputTokens: 20,
    cacheReadTokens: 400,
    promptCacheMissTokens: 100,
  });
  assert.ok((calls[0]?.at ?? 0) > 0);
});

test("session writer: rejects responses without a JSON object", async () => {
  const provider = new ScriptedWriter("not json at all");
  await assert.rejects(
    updateSessionState(provider, "fake", null, [{ role: "user", content: "hi" }]),
    /no JSON object/,
  );
});

test("json parser: 容忍代码围栏与前后说明文字，跳过干扰花括号", async () => {
  const { parseJsonObject, tryParseJsonObject } = await import("@hl/domain-intelligence");
  const parsed = parseJsonObject(
    '说明：这里有个干扰 {不是 JSON}，真正结果是：\n```json\n{"currentTopic":"测试","items":[1,2]}\n```\n以上。',
  );
  assert.deepEqual(parsed, { currentTopic: "测试", items: [1, 2] });
  assert.deepEqual(
    parseJsonObject('前缀 {"a":"含 } 的字符串"} 后缀'),
    { a: "含 } 的字符串" },
  );
  assert.deepEqual(tryParseJsonObject("完全不是 JSON"), null);
  assert.deepEqual(tryParseJsonObject('{"a":1}'), { a: 1 });
  assert.throws(() => parseJsonObject("not json at all"), /no JSON object/);
  assert.throws(() => parseJsonObject('{"a":'), /invalid JSON/);
});

test("session writer: 容忍带说明文字与干扰花括号的模型输出", async () => {
  const provider = new ScriptedWriter(
    '下面是整理后的状态（注意 {不是json}）：\n' +
      JSON.stringify({
        currentTopic: "继续排查",
        openCommitments: [],
        constraints: [],
        decisions: [],
        pendingQuestions: [],
        corrections: [],
        nextAction: "重试",
      }) +
      "\n完成。",
  );
  const next = await updateSessionState(provider, "fake", null, [
    { role: "user", content: "继续排查" },
  ]);
  assert.equal(next.currentTopic, "继续排查");
  assert.equal(next.nextAction, "重试");
});
