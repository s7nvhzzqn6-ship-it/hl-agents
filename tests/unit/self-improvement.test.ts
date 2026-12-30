import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DiagnosisStore,
  ImprovementLedgerStore,
  KnowledgeStore,
  LearningPreferenceStore,
  LearningRuleStore,
  LearningStore,
  SkillOutcomeStore,
  evaluateCaseReplay,
  evidenceMatchesSource,
  improvementFeedbackDigest,
  negativeImprovements,
  reapNegativeImprovements,
  reflectTrace,
  relatedTracesDigest,
  removeLearnedRule,
  scanSelfImprovement,
  screenTrace,
  syncImprovementLedger,
  type CorrectionFixture,
  type ImprovementEntry,
  type TurnTrace,
} from "@hl/host";
import type { Provider, ProviderEvent } from "@hl/ai";
import { ConsolidationStore, consolidationRunner } from "@hl/domain-memory";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  const now = Date.now();
  return {
    version: 1,
    turnId: "turn-1",
    botId: "main",
    status: "done",
    source: "user",
    startedAt: now - 1_000,
    endedAt: now,
    durationMs: 1_000,
    steps: 2,
    toolCalls: 2,
    toolErrors: 0,
    steerCount: 0,
    corrections: [],
    signals: [],
    user: "整理邮件",
    assistant: "已完成",
    tools: [],
    files: [],
    lessons: [],
    ...overrides,
  };
}

test("知识候选也过纠正回放门禁：与来源纠正无关的经验不写入", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-knowledge-gate-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const events: ProviderEvent[] = [
      {
        type: "text",
        delta: JSON.stringify({
          selfAssessment: { outcome: "partial", issues: ["排序方式不对"] },
          lessons: [
            {
              kind: "pitfall",
              title: "发送周报前检查附件大小",
              confidence: "high",
              body: [
                "## 现象",
                "周报附件过大导致发送失败，客户端提示超出大小限制，需要先检查附件大小并压缩图片。",
                "## 正确做法",
                "先在项目目录运行 `node check_attach.js` 检查附件大小，再压缩图片后重新发送周报。",
              ].join("\n"),
            },
          ],
        }),
      },
      { type: "done", stopReason: "end" },
    ];
    const turn = trace({
      turnId: "turn-corr-gate",
      corrections: ["不对"],
      correctionInstructions: ["以后整理邮件按日期倒序，只保留未读邮件"],
      signals: ["user_correction"],
    });
    const outcome = await reflectTrace(
      {
        botId: "main",
        provider: new FakeProvider([events], { scriptedMaintenance: true }),
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => null,
        fixtures: [
          {
            id: "turn-corr-gate",
            turnId: "turn-corr-gate",
            query: "整理邮件",
            correction: "以后整理邮件按日期倒序，只保留未读邮件",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      turn,
    );
    assert.equal(outcome.written.length, 0);
    assert.ok(
      outcome.skipped.some((item) => /does not cover correction fixture/.test(item.reason)),
      JSON.stringify(outcome),
    );
    assert.equal((await knowledge.view("main")).docs.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("评测门禁：纠正回放样本对比改前/改后覆盖，来源纠正必须命中", () => {
  const fixture: CorrectionFixture = {
    id: "turn-corr",
    turnId: "turn-corr",
    query: "整理邮件",
    correction: "以后按日期倒序整理，只保留未读邮件",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const matched = evaluateCaseReplay(
    [fixture],
    [],
    "整理邮件时按日期倒序并只保留未读邮件",
    { requireFixtureId: fixture.id },
  );
  assert.equal(matched.passed, true);
  assert.equal(matched.before, 0);
  assert.equal(matched.after, 1);
  assert.equal(matched.delta, 1);
  assert.equal(matched.cases, 1);

  const unrelated = evaluateCaseReplay(
    [fixture],
    [],
    "发送周报时先检查附件大小",
    { requireFixtureId: fixture.id },
  );
  assert.equal(unrelated.passed, false);
  assert.match(unrelated.reason ?? "", /does not cover correction fixture/);

  const noFixtures = evaluateCaseReplay([], ["a"], "b");
  assert.equal(noFixtures.passed, true);
  assert.equal(noFixtures.cases, 0);

  const grounded = evaluateCaseReplay([fixture], [], "发送周报时先检查附件大小", {
    requireFixtureId: fixture.id,
    groundedEvidence: "以后按日期倒序整理，只保留未读邮件",
    evidenceSourceText: fixture.query + "\n" + fixture.correction,
  });
  assert.equal(grounded.passed, true);
  assert.equal(grounded.groundedByEvidence, true);
  const fakeEvidence = evaluateCaseReplay([fixture], [], "发送周报时先检查附件大小", {
    requireFixtureId: fixture.id,
    groundedEvidence: "编造出来的一句依据",
    evidenceSourceText: fixture.query + "\n" + fixture.correction,
  });
  assert.equal(fakeEvidence.passed, false);
  assert.equal(evidenceMatchesSource("以后按日期倒序整理", fixture.correction), true);
  assert.equal(evidenceMatchesSource("不存在", fixture.correction), false);
});

test("模型原文证据：同义改写可过门槛，伪造引用仍被拒绝", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-model-evidence-"));
  try {
    const rules = new LearningRuleStore(root);
    const preferences = new LearningPreferenceStore(root);
    const sourceText = "用户表示不对。\n以后整理邮件按日期倒序，只保留未读邮件";
    const ruleDraft = {
      trigger: "处理收件箱时",
      action: "运行 `node inbox.js --sort desc --unread` 按时间倒排并筛掉已读",
      evidence: "以后整理邮件按日期倒序，只保留未读邮件",
    };
    const withoutEvidence = await rules.upsert(
      "main",
      [{ trigger: ruleDraft.trigger, action: ruleDraft.action }],
      "t1",
      { sourceText },
    );
    assert.equal(withoutEvidence.created.length, 0, "无证据且无词面重叠时维持原门槛");
    const withEvidence = await rules.upsert("main", [ruleDraft], "t1", { sourceText });
    assert.equal(withEvidence.created.length, 1);
    const fake = await rules.upsert(
      "main",
      [{ ...ruleDraft, evidence: "用户说过完全无关的话" }],
      "t2",
      { sourceText },
    );
    assert.equal(fake.created.length, 0, "伪造引用不能绕过门槛");

    const prefSource = "用户说：以后回复用中文";
    const prefText = "答复请用汉语";
    const prefWithout = await preferences.upsert(
      "main",
      [{ kind: "avoid", text: prefText }],
      "t3",
      { sourceText: prefSource },
    );
    assert.equal(prefWithout.created.length, 0);
    const prefWith = await preferences.upsert(
      "main",
      [{ kind: "avoid", text: prefText, evidence: "以后回复用中文" }],
      "t3",
      { sourceText: prefSource },
    );
    assert.equal(prefWith.created.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("复盘 digest 带入已有自我学习，模型原文证据可放行同义知识候选", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reflect-known-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const requests: string[] = [];
    const provider = {
      id: "capture",
      async *complete(request: { messages: Array<{ content: string }> }) {
        requests.push(request.messages.map((message) => message.content).join("\n"));
        yield {
          type: "text" as const,
          delta: JSON.stringify({
            selfAssessment: { outcome: "partial", issues: ["排序方式不对"] },
            lessons: [
              {
                kind: "pitfall",
                title: "发送周报前检查附件大小",
                confidence: "high",
                evidence: "以后整理邮件按日期倒序，只保留未读邮件",
                body: [
                  "## 现象",
                  "周报附件过大导致发送失败，客户端提示超出大小限制，需要先检查附件大小并压缩图片。",
                  "## 正确做法",
                  "先在项目目录运行 `node check_attach.js` 检查附件大小，再压缩图片后重新发送周报。",
                ].join("\n"),
              },
            ],
          }),
        };
        yield { type: "done" as const, stopReason: "end" as const };
      },
    } as unknown as Provider;
    const turn = trace({
      turnId: "turn-corr-known",
      corrections: ["不对"],
      correctionInstructions: ["以后整理邮件按日期倒序，只保留未读邮件"],
      signals: ["user_correction"],
    });
    const outcome = await reflectTrace(
      {
        botId: "main",
        provider,
        model: "fake",
        knowledge,
        signal: new AbortController().signal,
        toolOutput: async () => null,
        knownLearnings: "- 偏好（禁忌）：不要发送超长邮件",
        relatedHistory: "- [turn-old] 同类工具失败，用户要求按日期排序",
        improvementFeedback: "- 规则「旧规则」已拒绝：与来源轨迹无关",
        fixtures: [
          {
            id: "turn-corr-known",
            turnId: "turn-corr-known",
            query: "整理邮件",
            correction: "以后整理邮件按日期倒序，只保留未读邮件",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      turn,
    );
    assert.equal(outcome.written.length, 1, JSON.stringify(outcome.skipped));
    assert.match(requests[0] ?? "", /不要发送超长邮件/);
    assert.match(requests[0] ?? "", /逐字摘录/);
    assert.match(requests[0] ?? "", /同类工具失败/);
    assert.match(requests[0] ?? "", /旧规则.*已拒绝/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("复盘上下文：相关历史轨迹摘要与失败改进反馈会交给模型", () => {
  const now = new Date();
  const recent = now.getTime() - 60_000;
  const old = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const current = trace({
    turnId: "turn-current",
    user: "整理邮件时 node 报错",
    tools: [{ callId: "c1", name: "bash", state: "error", errorCode: "EXIT_1", summary: "node sort.js" }],
    signals: ["tool_error"],
    startedAt: recent,
    endedAt: recent,
  });
  const related = trace({
    turnId: "turn-related",
    status: "failed",
    user: "整理邮件失败",
    corrections: ["不对"],
    correctionInstructions: ["按日期倒序"],
    tools: [{ callId: "c2", name: "bash", state: "error", errorCode: "EXIT_1", summary: "node sort.js" }],
    signals: ["failed", "tool_error", "user_correction"],
    startedAt: recent,
    endedAt: recent,
  });
  const oldTrace = trace({
    turnId: "turn-old",
    status: "failed",
    user: "整理邮件",
    tools: [{ callId: "c3", name: "bash", state: "error" }],
    startedAt: old,
    endedAt: old,
  });
  const digest = relatedTracesDigest([current, related, oldTrace], current, { now });
  assert.match(digest, /turn-related/);
  assert.match(digest, /EXIT_1/);
  assert.doesNotMatch(digest, /turn-current/);
  assert.doesNotMatch(digest, /turn-old/);

  const feedback = improvementFeedbackDigest([
    {
      id: "imp-1",
      botId: "main",
      kind: "rule",
      targetId: "rule-1",
      title: "旧规则",
      sourceTurnIds: [],
      status: "rejected",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      retiredReason: "replay: not grounded in source trace",
    },
    {
      id: "imp-2",
      botId: "main",
      kind: "skill",
      targetId: "bad-skill",
      title: "坏技能",
      sourceTurnIds: [],
      status: "rolled_back",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      retiredReason: "negative net score",
    },
    {
      id: "imp-3",
      botId: "main",
      kind: "rule",
      targetId: "rule-2",
      title: "生效规则",
      sourceTurnIds: [],
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    },
  ]);
  assert.match(feedback, /旧规则.*已拒绝/);
  assert.match(feedback, /坏技能.*已回滚/);
  assert.doesNotMatch(feedback, /生效规则/);
});

test("改进账本：记录候选来源/评测/试用净收益，支持知识文档 id 与持久化", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-ledger-"));
  try {
    const ledger = new ImprovementLedgerStore(root);
    const entry = await ledger.record("main", {
      kind: "rule",
      targetId: "rule-1",
      title: "按日期排序",
      sourceTurnIds: ["turn-1"],
      status: "trial",
      evaluation: {
        before: 0,
        after: 1,
        cases: 1,
        passed: true,
        source: "replay",
      },
    });
    assert.equal(entry.trial, undefined);
    assert.equal(entry.evaluation?.delta, 1);
    const patched = await ledger.patch("main", "rule", "rule-1", {
      trial: { successes: 2, failures: 1 },
    });
    assert.equal(patched?.trial?.netScore, 1);

    const knowledge = await ledger.record("main", {
      kind: "knowledge",
      targetId: "pitfalls/email-order",
      title: "邮件排序坑",
      status: "trial",
    });
    assert.equal(knowledge.targetId, "pitfalls/email-order");

    const reloaded = new ImprovementLedgerStore(root);
    const items = await reloaded.list("main", 10);
    assert.equal(items.length, 2);
    const rule = items.find((item) => item.kind === "rule");
    assert.equal(rule?.sourceTurnIds[0], "turn-1");
    assert.equal(rule?.trial?.successes, 2);
    assert.equal(rule?.trial?.failures, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("性能快筛：耗时过长或步骤过多会升级诊断", () => {
  const slow = screenTrace(trace({ durationMs: 70_000, steps: 1, toolCalls: 1 }));
  assert.equal(slow.escalate, true);
  assert.ok(slow.metrics.some((metric) => metric.name === "latency" && metric.verdict === "bad"));
  const heavy = screenTrace(trace({ durationMs: 500, steps: 12, toolCalls: 10 }));
  assert.equal(heavy.escalate, true);
  assert.ok(heavy.metrics.some((metric) => metric.name === "efficiency" && metric.verdict === "bad"));
});

test("后台扫描：找出未复盘的失败/纠正/慢任务并识别负收益改进", () => {
  const now = new Date();
  const recent = now.getTime() - 60_000;
  const old = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const traces: TurnTrace[] = [
    trace({
      turnId: "turn-failed",
      status: "failed",
      startedAt: recent,
      endedAt: recent,
      toolCalls: 2,
    }),
    trace({
      turnId: "turn-corrected",
      corrections: ["不对"],
      correctionInstructions: ["按日期倒序"],
      signals: ["user_correction"],
      startedAt: recent,
      endedAt: recent,
    }),
    trace({
      turnId: "turn-slow",
      startedAt: recent,
      endedAt: recent,
      durationMs: 120_000,
      steps: 15,
      toolCalls: 15,
    }),
    trace({
      turnId: "turn-slow-simple",
      startedAt: recent,
      endedAt: recent,
      durationMs: 70_000,
      steps: 1,
      toolCalls: 1,
    }),
    trace({
      turnId: "turn-analyzed",
      status: "failed",
      startedAt: recent,
      endedAt: recent,
    }),
    trace({
      turnId: "turn-old",
      status: "failed",
      startedAt: old,
      endedAt: old,
      durationMs: 10,
    }),
    trace({
      turnId: "turn-chat",
      startedAt: recent,
      endedAt: recent,
      toolCalls: 0,
      steps: 0,
      durationMs: 100,
    }),
  ];
  const negative: ImprovementEntry = {
    id: "imp-1",
    botId: "main",
    kind: "rule",
    targetId: "rule-x",
    title: "坏规则",
    sourceTurnIds: ["turn-failed"],
    status: "trial",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    trial: {
      successes: 1,
      failures: 3,
      netScore: -2,
      startedAt: now.toISOString(),
    },
  };
  const scan = scanSelfImprovement({
    traces,
    analyzedTurnIds: new Set(["turn-analyzed"]),
    ledger: [negative],
    now,
  });
  assert.deepEqual(
    scan.unprocessedTurnIds.sort(),
    ["turn-corrected", "turn-failed", "turn-slow", "turn-slow-simple"].sort(),
  );
  assert.equal(scan.metrics.failures >= 2, true);
  assert.equal(scan.metrics.corrections, 1);
  assert.equal(scan.metrics.slowTurns, 2);
  assert.equal(scan.metrics.heavyTurns, 1);
  assert.equal(scan.negative.length, 1);
  assert.equal(scan.negative[0]?.entry.targetId, "rule-x");
  assert.ok(scan.negative[0]?.reason.includes("negative net score"));

  const noNegative = negativeImprovements([
    negative,
    { ...negative, status: "rolled_back" },
    { ...negative, kind: "knowledge" },
    { ...negative, trial: { ...negative.trial!, successes: 4, failures: 3, netScore: 1 } },
  ]);
  assert.equal(noNegative.length, 1);
});

test("负收益自动撤下：成功 1 次但失败 3 次的规则被账本自动退役并写审计", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-reap-"));
  try {
    const ledger = new ImprovementLedgerStore(root);
    const rules = new LearningRuleStore(root);
    const preferences = new LearningPreferenceStore(root);
    const created = await rules.upsert(
      "main",
      [{ trigger: "整理邮件时", action: "运行 node sort_mail.js --sort date" }],
      "t1",
      { sourceText: "整理邮件时运行 node sort_mail.js --sort date 排序" },
    );
    assert.equal(created.created.length, 1);
    const ruleId = created.created[0]!.id;
    await rules.recordOutcome("main", "t2", [ruleId], "success");
    for (const turnId of ["t3", "t4", "t5"]) {
      await rules.recordOutcome("main", turnId, [ruleId], "failure");
    }
    const rule = (await rules.list("main")).find((item) => item.id === ruleId)!;
    assert.equal(rule.status, "probation");
    assert.equal(rule.successes, 1);
    assert.equal(rule.failures, 3);

    await ledger.record("main", {
      kind: "rule",
      targetId: ruleId,
      title: rule.trigger,
      sourceTurnIds: ["t1"],
      status: "trial",
    });
    await syncImprovementLedger({ botId: "main", ledger, rules: [rule], preferences: [] });
    const entries = await ledger.list("main", 10);
    assert.equal(entries.find((item) => item.targetId === ruleId)?.trial?.netScore, -2);
    assert.equal(negativeImprovements(entries).length, 1);

    const audits: Array<{ action: string; target?: string; reason?: string }> = [];
    const reaped = await reapNegativeImprovements("main", negativeImprovements(entries), {
      rules,
      preferences,
      ledger,
      audit: async (record) => {
        audits.push(record);
      },
    });
    assert.equal(reaped.length, 1);
    assert.equal((await rules.list("main")).find((item) => item.id === ruleId)?.status, "retired");
    const updated = (await ledger.list("main", 10)).find((item) => item.targetId === ruleId);
    assert.equal(updated?.status, "rolled_back");
    assert.match(updated?.retiredReason ?? "", /negative net score/);
    assert.equal(audits.some((entry) => entry.action === "rule.retire" && entry.target === ruleId), true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("物化规则负收益撤下时只移除对应条目，区块外内容与其它规则保留", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-soul-remove-"));
  try {
    const soulFile = path.join(root, "SOUL.md");
    let soul =
      "# 人格\n\n手写正文保留。\n\n<!-- hl:learned:start -->\n## 自动学习规则（系统维护）\n- [触发] 整理邮件时 | [做法] 运行 node sort_mail.js --sort date | [证据] 2 次\n- [触发] 测试失败时 | [做法] 运行 pnpm test 查看输出 | [证据] 3 次\n<!-- hl:learned:end -->\n";
    await writeFile(soulFile, soul, "utf8");
    const rules = new LearningRuleStore(root);
    let reloaded = 0;
    const removed = await removeLearnedRule({
      botId: "main",
      soulDir: path.join(root, "learning", "soul"),
      readSoul: async () => soul,
      writeSoul: async (content) => {
        soul = content;
      },
      reload: async () => {
        reloaded += 1;
      },
      rule: { trigger: "整理邮件时", action: "运行 node sort_mail.js --sort date" },
    });
    assert.equal(removed, true);
    assert.equal(reloaded, 1);
    assert.match(soul, /手写正文保留/);
    assert.match(soul, /测试失败时/);
    assert.doesNotMatch(soul, /sort_mail\.js/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("后台 Worker：无新对话时会把未复盘的失败轨迹加入队列并安排整合", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-worker-"));
  try {
    const learning = new LearningStore(root);
    const tracingTurn = {
      id: "turn-worker-failed",
      botId: "main",
      status: "failed",
      clientTurnId: "client-worker",
      startedAt: Date.now() - 1_000,
      endedAt: Date.now(),
      user: { id: "m1", role: "user", content: "运行测试并修复失败", createdAt: Date.now() },
      assistant: { id: "m2", role: "assistant", content: "失败了", createdAt: Date.now() },
      userMessages: [],
      tools: [{ callId: "c1", name: "bash", state: "error", errorCode: "EXIT_1", summary: "pnpm test" }],
      files: [],
      lessons: [],
    } as unknown as Parameters<LearningStore["recordTurn"]>[1];
    await learning.recordTurn("main", tracingTurn);

    const consolidation = new ConsolidationStore(root);
    const diagnosis = new DiagnosisStore(root);
    const rules = new LearningRuleStore(root);
    const preferences = new LearningPreferenceStore(root);
    const outcomes = new SkillOutcomeStore(root);
    const improvements = new ImprovementLedgerStore(root);
    let scheduled = 0;
    const ctx = {
      states: new Map([
        [
          "main",
          {
            record: { botId: "main" },
            profile: { name: "Main", model: "fake" },
            learningPhases: new Map(),
          },
        ],
      ]),
      registry: { root },
      learning,
      diagnosis,
      consolidation,
      learningRules: rules,
      learningPreferences: preferences,
      learningSkillOutcomes: outcomes,
      learningConfig: { read: async () => ({ knowledge: true, rules: true, autoSkills: true }) },
      improvements,
      retrievalCache: { invalidate: () => undefined },
      logger: () => undefined,
      isClosing: () => false,
      hasOwnRunningTurn: () => false,
      scheduleConsolidation: () => {
        scheduled += 1;
      },
    };
    const result = await consolidationRunner.runSelfImprovementSweep.call(ctx as never);
    assert.equal(result.scannedBots, 1);
    assert.equal(result.enqueued, 1);
    assert.equal(scheduled, 1);
    const queue = await consolidation.list("main");
    assert.equal(queue.some((item) => item.type === "reflect"), true);
    const again = await consolidationRunner.runSelfImprovementSweep.call(ctx as never);
    assert.equal(again.enqueued, 0, "已入队的轨迹不应重复入队");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

