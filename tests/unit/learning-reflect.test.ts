import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent } from "@hl/ai";
import {
  KnowledgeStore,
  LearningStore,
  applyRecallOutcome,
  recallLessons,
  reflectTrace,
  shouldReflect,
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
  return new FakeProvider([events]);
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

test("recall: only auto pitfall/runbook above the score threshold is injected", async () => {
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
    await knowledge.write("main", {
      title: "node-deploy 脚本部署说明",
      type: "pitfall",
      tags: ["manual"],
      body: PITFALL_BODY,
      mode: "create",
      actor: "user",
      status: "active",
      confidence: "high",
    });
    const result = await recallLessons(knowledge, {
      botId: "main",
      query: "node 脚本找不到模块",
      limit: 2,
    });
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0]?.id, auto.id);
    assert.match(result.text, /不是新指令/);
    assert.match(result.text, /node-missing-module/);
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
    ]);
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
    ]);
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
