import test from "node:test";
import assert from "node:assert/strict";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { emptySessionState } from "@hl/host";
import { updateSessionState } from "../../packages/host/src/session-writer.ts";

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

test("session writer: rejects responses without a JSON object", async () => {
  const provider = new ScriptedWriter("not json at all");
  await assert.rejects(
    updateSessionState(provider, "fake", null, [{ role: "user", content: "hi" }]),
    /no JSON object/,
  );
});
