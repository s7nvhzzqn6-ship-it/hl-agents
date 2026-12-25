import test from "node:test";
import assert from "node:assert/strict";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { extractFactProposals, hasRememberCue } from "../../packages/host/src/fact-extractor.ts";
import type { FactRecord } from "@hl/domain-memory";

class ScriptedFacts implements Provider {
  readonly id = "scripted-facts";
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

const fact = (key: string, body: string): FactRecord => ({
  id: "fact-" + key,
  key,
  body,
  status: "active",
  volatility: "evolving",
  source: "user_explicit",
  evidenceIds: ["m1"],
  observedAt: "2026-11-27T00:00:00.000Z",
  createdAt: "2026-11-27T00:00:00.000Z",
  updatedAt: "2026-11-27T00:00:00.000Z",
});

test("fact cue: only explicit remember language triggers extraction", () => {
  assert.equal(hasRememberCue("记住我现在做产品了"), true);
  assert.equal(hasRememberCue("帮我记一下周五交稿"), true);
  assert.equal(hasRememberCue("please remember that I use vim"), true);
  assert.equal(hasRememberCue("周五交稿"), false);
  assert.equal(hasRememberCue("你还记得上次说的吗"), false);
});

test("fact extractor: filters invalid proposals and reuses existing keys", async () => {
  const provider = new ScriptedFacts(
    "\`\`\`json\n" +
      JSON.stringify({
        facts: [
          { key: "user.job", body: "做产品", volatility: "evolving" },
          { key: "User.Job", body: "wrong namespace case" },
          { key: "user.job", body: "产品经理", volatility: "evolving" },
          { key: "user.city", body: "  " },
          { key: "user.preferred_language", body: "中文" },
        ],
      }) +
      "\n\`\`\`",
  );
  const proposals = await extractFactProposals(provider, "fake", {
    userText: "记住我现在是产品经理，喜欢用中文",
    activeFacts: [fact("user.job", "做后端")],
  });
  assert.deepEqual(
    proposals.map((entry) => entry.key),
    ["user.job", "user.preferred_language"],
  );
  assert.equal(proposals[0]?.body, "产品经理");
  assert.equal(proposals[0]?.volatility, "evolving");
  assert.equal(proposals[1]?.volatility, "persistent");
  assert.match(provider.prompt, /user\.job = 做后端/);
});

test("fact extractor: 回报提取调用的 usage 与时间", async () => {
  const provider: Provider = {
    id: "usage-facts",
    async *complete(): AsyncIterable<ProviderEvent> {
      yield { type: "text", delta: '{"facts":[]}' };
      yield {
        type: "usage",
        usage: { inputTokens: 300, outputTokens: 10, cacheReadTokens: 200 },
      };
      yield { type: "done", stopReason: "end" };
    },
  };
  const calls: Array<{ usage: unknown; at: number }> = [];
  await extractFactProposals(
    provider,
    "fake",
    { userText: "记住我喜欢中文", activeFacts: [] },
    undefined,
    (usage, at) => calls.push({ usage, at }),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.usage, {
    inputTokens: 300,
    outputTokens: 10,
    cacheReadTokens: 200,
    promptCacheMissTokens: 100,
  });
  assert.ok((calls[0]?.at ?? 0) > 0);
});

test("fact extractor: empty or malformed result is not an error", async () => {
  const empty = await extractFactProposals(
    new ScriptedFacts('{"facts":[]}'),
    "fake",
    { userText: "记住今天下雨", activeFacts: [] },
  );
  assert.deepEqual(empty, []);

  const noFacts = await extractFactProposals(
    new ScriptedFacts('{"other":1}'),
    "fake",
    { userText: "记住今天下雨", activeFacts: [] },
  );
  assert.deepEqual(noFacts, []);
});
