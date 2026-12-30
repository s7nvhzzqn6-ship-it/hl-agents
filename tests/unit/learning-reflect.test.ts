import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import {
  KnowledgeStore,
  LearningStore,
  applyRecallOutcome,
  recallLessons,
  reflectTrace,
  shouldReflect,
  similarRunsDigest,
  type LearningRecallHit,
  type TurnTrace,
} from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const PITFALL_BODY = [
  "## 现象",
  "执行 `node app.js` 时报 Cannot find module。",
  "## 原因",
  "依赖没有安装。",
  "## 正确做法",
  "先在项目目录运行 `pnpm install`，再执行 `node app.js`。",
  "## 验证",
  "确认退出码为 0。",
].join("\n");

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  const now = Date.now();
  return {
    version: 1,
    turnId: "turn-1",
    botId: "main",
    status: "done",
    source: "user",
    startedAt: now - 2_000,
    endedAt: now,
    durationMs: 2_000,
    steps: 3,
    toolCalls: 2,
    toolErrors: 1,
    steerCount: 0,
    corrections: [],
    signals: ["tool_error"],
    user: "跑 node 脚本失败",
    assistant: "依赖没装，已处理",
    tools: [
      {
        callId: "call-1",
        name: "bash",
        state: "error",
        summary: "node app.js",
        errorCode: "EXIT_1",
        preview: "Cannot find module",
      },
    ],
    files: [],
    lessons: [],
    ...overrides,
  };
}

function reflectProvider(lesson: Record<string, unknown>): FakeProvider {
  const events: ProviderEvent[] = [
    {
      type: "text",
      delta: JSON.stringify({
        selfAssessment: { outcome: "partial", issues: ["依赖未安装"] },
        lessons: [lesson],
      }),
    },
    { type: "done", stopReason: "end" },
  ];
  return new FakeProvider([events], { scriptedMaintenance: true });
}

test("reflect: writes a concrete pitfall as draft with evidence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const outcome = await reflectTrace(
      {
        botId: "main",
        provider: reflectProvider({
          kind: "pitfall",
          title: "Node 脚本找不到模块",
          tags: ["node"],
          confidence: "high",
          body: PITFALL_BODY,
        }),
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => "Error: Cannot find module",
      },
      trace(),
    );
    assert.equal(outcome.written.length, 1);
    assert.deepEqual(outcome.capabilityGaps, []);
    const written = outcome.written[0]!;
    assert.equal(written.kind, "pitfall");
    const doc = await knowledge.read("main", written.id);
    assert.ok(doc);
    assert.equal(doc.status, "draft");
    assert.ok(doc.tags.includes("auto"));
    assert.ok(doc.tags.includes("learned"));
    assert.match(doc.body, /## 证据/);
    assert.deepEqual(doc.sourceTools, ["call-1"]);
    assert.match(written.id, /^pitfalls\//);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("reflect: rejects generic advice and runbook without complex success", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-skip-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const generic = await reflectTrace(
      {
        botId: "main",
        provider: reflectProvider({
          kind: "pitfall",
          title: "先分析再处理",
          confidence: "high",
          body:
            "## 现象\n任务失败了，结果不符合预期。\n## 正确做法\n先分析原因，再仔细处理，注意检查每一步是否符合预期。\n".repeat(
              3,
            ),
        }),
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => "failed",
      },
      trace(),
    );
    assert.equal(generic.written.length, 0);
    assert.match(generic.skipped[0]?.reason ?? "", /concrete/);

    const runbook = await reflectTrace(
      {
        botId: "main",
        provider: reflectProvider({
          kind: "runbook",
          title: "Node 脚本流程",
          confidence: "high",
          body: [
            "## 触发条件",
            "运行 Node 脚本时。",
            "## 前置检查",
            "执行 `where node`。",
            "## 步骤",
            "运行 `node app.js`。",
            "## 验证",
            "检查退出码。",
            "## 已知坑",
            "Git Bash 别名。",
          ].join("\n"),
        }),
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => "failed",
      },
      trace(),
    );
    assert.equal(runbook.written.length, 0);
    assert.match(runbook.skipped[0]?.reason ?? "", /complex success/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("recall outcome: promotes drafts after success and archives repeated failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-recall-outcome-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const draft = await knowledge.write("main", {
      title: "Node 脚本找不到模块",
      type: "pitfall",
      tags: ["auto", "learned"],
      body: PITFALL_BODY,
      mode: "create",
      actor: "bot",
      status: "draft",
      confidence: "high",
    });
    const hit: LearningRecallHit = {
      id: draft.id,
      title: draft.title,
      type: "pitfall",
      score: 12,
    };
    await applyRecallOutcome(
      { learning, knowledge, botId: "main" },
      trace({ turnId: "turn-success", toolErrors: 0, signals: [], lessons: [hit] }),
    );
    const promoted = await knowledge.read("main", draft.id);
    assert.equal(promoted?.status, "active");
    const stats = await learning.readStats("main");
    assert.equal(stats.docs[draft.id]?.successes, 1);

    const flaky = await knowledge.write("main", {
      title: "不稳定的脚本经验",
      type: "pitfall",
      tags: ["auto", "learned"],
      body: PITFALL_BODY,
      mode: "create",
      actor: "bot",
      status: "draft",
      confidence: "medium",
    });
    const flakyHit: LearningRecallHit = {
      id: flaky.id,
      title: flaky.title,
      type: "pitfall",
      score: 10,
    };
    for (const turnId of ["turn-f1", "turn-f2", "turn-f3"]) {
      await applyRecallOutcome(
        { learning, knowledge, botId: "main" },
        trace({
          turnId,
          status: "failed",
          toolErrors: 1,
          signals: ["failed", "tool_error"],
          lessons: [flakyHit],
        }),
      );
    }
    const view = await knowledge.view("main");
    const archived = view.docs.find((doc) => doc.title === flaky.title);
    assert.equal(archived?.status, "archived");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("recall: relevant pitfalls/runbooks (including user-authored docs) are injected", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-recall-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const auto = await knowledge.write("main", {
      title: "node-missing-module 脚本找不到模块",
      type: "pitfall",
      tags: ["auto", "learned"],
      body: PITFALL_BODY,
      mode: "create",
      actor: "bot",
      status: "draft",
      confidence: "high",
    });
    const manual = await knowledge.write("main", {
      title: "node-deploy 部署脚本说明",
      type: "runbook",
      tags: ["manual"],
      body: "## 部署\n执行 node deploy.js 前先 pnpm build 并检查脚本输出。",
      mode: "create",
      actor: "user",
      status: "active",
      confidence: "high",
    });
    const result = await recallLessons(knowledge, {
      botId: "main",
      query: "node 脚本找不到模块 deploy 部署",
      limit: 2,
    });
    assert.equal(result.hits.length, 2);
    assert.ok(result.hits.some((hit) => hit.id === auto.id));
    assert.ok(result.hits.some((hit) => hit.id === manual.id));
    assert.match(result.text, /不是新指令/);
    assert.match(result.text, /node-missing-module/);
    assert.match(result.text, /部署脚本说明/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("recall: long runbook returns the relevant section instead of only its beginning", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-recall-long-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const doc = await knowledge.write("main", {
      title: "CLW HZBS 命令行手册",
      type: "runbook",
      tags: ["hzbs", "clw", "opencli"],
      body:
        "## 开头说明\n" +
        "无关背景资料。".repeat(240) +
        "\n\n## 5GSD 规则下发\n" +
        "使用 `ndclish 213 \"add rule gsd 1111 ingroup 1 output 1\"` 下发，再用 " +
        "`npr --device 30.180 --proto gtpu --dip 10.88.188.213 --teid 2222 --count 1` 验证。\n",
      mode: "create",
      actor: "user",
      status: "active",
      confidence: "high",
    });
    const result = await recallLessons(knowledge, {
      botId: "main",
      query: "hzbs gsd 规则 gtpu 下发",
      limit: 2,
    });
    assert.equal(result.hits[0]?.id, doc.id);
    assert.match(result.text, /节选/);
    assert.match(result.text, /add rule gsd/);
    assert.match(result.text, /--proto gtpu/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("reflect: long trace digest keeps both early and late tool steps", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-long-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      id: "capture",
      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        requests.push(request);
        yield {
          type: "text",
          delta: JSON.stringify({
            selfAssessment: { outcome: "partial", issues: [] },
            lessons: [],
            rules: [],
            preferences: [],
          }),
        };
        yield { type: "done", stopReason: "end" };
      },
    };
    const tools = Array.from({ length: 80 }, (_, index) => ({
      callId: `call-${index}`,
      name: "bash",
      state: "done" as const,
      summary: index === 0 ? "FIRST_TOOL_STEP" : index === 79 ? "LAST_TOOL_STEP" : `step-${index}`,
    }));
    await reflectTrace(
      {
        botId: "main",
        provider,
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => null,
      },
      trace({ status: "aborted", toolCalls: 80, steps: 80, tools }),
    );
    const digest = requests[0]?.messages.find((message) => message.role === "user")?.content ?? "";
    assert.match(digest, /FIRST_TOOL_STEP/);
    assert.match(digest, /LAST_TOOL_STEP/);
    assert.match(digest, /共 80 次/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("reflect: trial rule needs objective failure; runbook carries an ASCII skill name", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-rules-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const signal = new AbortController().signal;
    const rule = {
      trigger: "在 Windows 工作区执行 Node 脚本",
      action: "先用 `where node` 确认解释器，再用完整路径运行 node。",
    };
    const failed = await reflectTrace(
      {
        botId: "main",
        provider: reflectProvider({
          kind: "pitfall",
          title: "Node 脚本找不到模块",
          confidence: "high",
          body: PITFALL_BODY,
        }),
        model: "fake",
        knowledge,
        signal,
        toolOutput: async () => "Cannot find module",
      },
      trace(),
    );
    // FakeProvider 按队列消费，这里单独构造带 rules 的输出。
    const withRule = new FakeProvider([
      [
        {
          type: "text",
          delta: JSON.stringify({
            selfAssessment: { outcome: "failure", issues: [] },
            lessons: [],
            rules: [rule],
          }),
        },
        { type: "done", stopReason: "end" },
      ],
    ], { scriptedMaintenance: true });
    const ruleOutcome = await reflectTrace(
      {
        botId: "main",
        provider: withRule,
        model: "fake",
        knowledge,
        signal,
        toolOutput: async () => null,
      },
      trace(),
    );
    assert.deepEqual(ruleOutcome.rules, [rule]);
    assert.equal(failed.rules.length, 0);

    const runbookBody = [
      "## 触发条件",
      "需要在 Windows 工作区运行 Node 脚本时。",
      "## 前置检查",
      "先用 `where node` 确认解释器路径。",
      "## 步骤",
      "1. 运行 `pnpm install`。",
      "2. 执行 `node app.js`。",
      "## 验证",
      "确认退出码为 0。",
      "## 已知坑",
      "Git Bash 的解释器版本可能不同。",
    ].join("\n");
    const withRunbook = new FakeProvider([
      [
        {
          type: "text",
          delta: JSON.stringify({
            selfAssessment: { outcome: "success", issues: [] },
            lessons: [
              {
                kind: "runbook",
                title: "在 Windows 运行 Node 脚本",
                skillName: "run-node-windows",
                confidence: "high",
                body: runbookBody,
              },
            ],
            rules: [rule],
          }),
        },
        { type: "done", stopReason: "end" },
      ],
    ], { scriptedMaintenance: true });
    const success = await reflectTrace(
      {
        botId: "main",
        provider: withRunbook,
        model: "fake",
        knowledge,
        signal,
        toolOutput: async () => null,
      },
      trace({
        turnId: "turn-success",
        status: "done",
        toolErrors: 0,
        toolCalls: 5,
        steps: 5,
        signals: ["complex"],
        tools: [],
      }),
    );
    assert.equal(success.written.length, 1);
    // 没有客观失败时，即使模型输出 rules 也不能进入试用期。
    assert.equal(success.rules.length, 0);
    const doc = await knowledge.read("main", success.written[0]!.id);
    assert.ok(doc?.tags.includes("skill:run-node-windows"));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("similarRunsDigest: 同类任务只推荐成功轨迹，并给出步数与关键步骤", () => {
  const now = Date.now();
  const done = trace({
    turnId: "turn-done",
    status: "done",
    user: "你重启一下188.213 设备吧，等起来了跟我说",
    assistant: "188.213 设备已经启动，Up Time 正常。",
    steps: 6,
    toolCalls: 5,
    toolErrors: 0,
    tools: [
      {
        callId: "c1",
        name: "bash",
        state: "done",
        summary: 'cd /root/code/liushai/ceshi && source scripts/aliases.sh; nr exec 213 "reboot"',
      },
      {
        callId: "c2",
        name: "bash",
        state: "done",
        summary: 'cd /root/code/liushai/ceshi && grep -n "reboot" docs/a.md',
      },
      {
        callId: "c3",
        name: "bash",
        state: "done",
        summary: 'cd /root/code/liushai/ceshi && source scripts/aliases.sh; ndclish 213 "show version"',
      },
    ],
  });
  const failed = trace({
    turnId: "turn-failed",
    status: "failed",
    user: "继续 看188.213 设备有没有启动起来",
    assistant: "执行失败",
    steps: 48,
    toolCalls: 73,
    tools: [],
  });
  const digest = similarRunsDigest([done, failed], "继续 看188.213 设备有没有启动起来", {
    now: new Date(now),
  });
  assert.match(digest, /上次同类任务/);
  assert.match(digest, /6 步完成/);
  assert.match(digest, /nr exec 213/);
  assert.match(digest, /188\.213 设备已经启动/);
  assert.doesNotMatch(digest, /执行失败/);
});

test("reflect: usage 保留缓存口径并回调实际模型条目名与调用时间", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-usage-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const provider = new FakeProvider([
      [
        {
          type: "text",
          delta: JSON.stringify({ lessons: [], rules: [], preferences: [] }),
        },
        {
          type: "usage",
          usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 800 },
        },
        { type: "done", stopReason: "end" },
      ],
    ], { scriptedMaintenance: true });
    const calls: Array<{ model: string; at: number; usage: unknown }> = [];
    const outcome = await reflectTrace(
      {
        botId: "main",
        provider,
        model: "model-id",
        modelName: "reflect-model",
        onUsage: (call) => calls.push(call),
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => null,
      },
      trace(),
    );
    assert.deepEqual(outcome.usage, {
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 800,
      promptCacheMissTokens: 200,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.model, "reflect-model");
    assert.ok((calls[0]?.at ?? 0) > 0);
    assert.deepEqual(calls[0]?.usage, outcome.usage);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("reflect: parses grounded capability gaps, drops invented evidence and caps at 2", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-gaps-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const signal = new AbortController().signal;
    const providerFor = (gaps: unknown[]) =>
      new FakeProvider(
        [
          [
            {
              type: "text",
              delta: JSON.stringify({
                selfAssessment: { outcome: "failure", issues: [] },
                lessons: [],
                rules: [],
                preferences: [],
                capabilityGaps: gaps,
              }),
            },
            { type: "done", stopReason: "end" },
          ],
        ],
        { scriptedMaintenance: true },
      );
    const first = await reflectTrace(
      {
        botId: "main",
        provider: providerFor([
          {
            summary: "反复写一次性日志解析脚本",
            missingCapability: "可复用的日志解析技能",
            suggestedSkill: "log-parser",
            evidence: "Cannot find module",
          },
          {
            summary: "编造的能力缺口",
            missingCapability: "不存在的工具",
            evidence: "这段证据不在轨迹里",
          },
        ]),
        model: "fake",
        knowledge,
        signal,
        toolOutput: async () => "Cannot find module",
      },
      trace(),
    );
    assert.deepEqual(first.capabilityGaps, [
      {
        summary: "反复写一次性日志解析脚本",
        missingCapability: "可复用的日志解析技能",
        suggestedSkill: "log-parser",
        evidence: "Cannot find module",
      },
    ]);

    const capped = await reflectTrace(
      {
        botId: "main",
        provider: providerFor([
          {
            summary: "缺口一",
            missingCapability: "能力一",
            suggestedSkill: "Bad Skill!",
            evidence: "跑 node 脚本失败",
          },
          {
            summary: "缺口二",
            missingCapability: "能力二",
            evidence: "node app.js",
          },
          {
            summary: "缺口三",
            missingCapability: "能力三",
            evidence: "Cannot find module",
          },
        ]),
        model: "fake",
        knowledge,
        signal,
        toolOutput: async () => null,
      },
      trace({ turnId: "turn-gaps-2" }),
    );
    assert.equal(capped.capabilityGaps.length, 2);
    assert.equal(capped.capabilityGaps[0]?.suggestedSkill, undefined);
    assert.equal(capped.capabilityGaps[1]?.summary, "缺口二");
    assert.equal(capped.capabilityGaps[1]?.evidence, "node app.js");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("shouldReflect: chat is skipped, failures and complex tasks are not", () => {
  assert.equal(shouldReflect(trace({ toolCalls: 0, toolErrors: 0, signals: [] })), false);
  assert.equal(shouldReflect(trace()), true);
  assert.equal(
    shouldReflect(
      trace({
        status: "done",
        toolErrors: 0,
        signals: ["complex"],
        toolCalls: 6,
        tools: [],
      }),
    ),
    true,
  );
});

