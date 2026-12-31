import { test } from "vitest";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  analyzeSubagentSteps,
  draftSkillFromCapabilityGaps,
  LearningStore,
  listTraces,
} from "@hl/host";
import type { TurnView } from "@hl/contracts";

function turn(overrides: Partial<TurnView> = {}): TurnView {
  const now = Date.now();
  return {
    id: "turn-test",
    botId: "main",
    clientTurnId: "client-1",
    status: "done",
    startedAt: now - 1_000,
    endedAt: now,
    steps: 3,
    user: {
      id: "msg-user",
      role: "user",
      content: "跑一下脚本",
      createdAt: now - 1_000,
    },
    assistant: {
      id: "msg-assistant",
      role: "assistant",
      content: "已完成",
      createdAt: now,
    },
    tools: [],
    ...overrides,
  };
}

test("learning store: redacts secrets, records signals and skips internal turns", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-"));
  try {
    const store = new LearningStore(root);
    const trace = await store.recordTurn(
      "main",
      turn({
        steps: 9,
        errorCode: "MAX_STEPS",
        user: {
          id: "msg-user",
          role: "user",
          content: "key 是 sk-abcdefghijklmnopqrstuvwxyz012345",
          createdAt: Date.now() - 1_000,
        },
        assistant: {
          id: "msg-assistant",
          role: "assistant",
          content: "token: sk-abcdefghijklmnopqrstuvwxyz012345",
          createdAt: Date.now(),
        },
        tools: [
          {
            callId: "call-1",
            name: "bash",
            state: "error",
            summary: "node app.js",
            errorCode: "EXIT_1",
            preview: "failed with sk-abcdefghijklmnopqrstuvwxyz012345",
          },
        ],
        userMessages: [
          { id: "steer-1", role: "user", content: "改成 npm", createdAt: Date.now() },
        ],
      }),
    );
    assert.ok(trace);
    assert.equal(trace.steps, 9);
    assert.equal(trace.toolErrors, 1);
    assert.equal(trace.steerCount, 1);
    assert.deepEqual(
      [...trace.signals].sort(),
      ["budget_steps", "tool_error", "user_steer"].sort(),
    );
    assert.ok(!trace.user.includes("sk-abcdef"));
    assert.ok(!trace.assistant.includes("sk-abcdef"));
    assert.ok(!trace.tools[0]?.preview?.includes("sk-abcdef"));

    const internal = await store.recordTurn(
      "main",
      turn({ id: "turn-internal", internal: true }),
    );
    assert.equal(internal, null);

    await store.feedback("main", {
      turnId: "turn-test",
      type: "replayed",
      text: "重新做，token sk-abcdefghijklmnopqrstuvwxyz012345",
    });
    const feedback = await readFile(store.feedbackPath("main"), "utf8");
    assert.match(feedback, /"type":"replayed"/);
    assert.ok(!feedback.includes("sk-abcdef"));

    const traces = await listTraces(store, "main");
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.turnId, "turn-test");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: prune keeps traces still pending in the reflect queue", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-prune-pending-"));
  try {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const store = new LearningStore(root, {
      maxTraces: 1,
      retentionDays: 30,
      now: () => new Date(now),
    });
    for (let index = 1; index <= 3; index += 1) {
      const id = "turn-" + index;
      await store.recordTurn("main", turn({ id }));
      const at = new Date(now - 10_000 + index * 1_000);
      await utimes(store.tracePath("main", id), at, at);
    }
    // turn-1 虽是最旧的轨迹，但复盘队列还在等它，不能被剪掉。
    await store.prune("main", ["turn-1"]);
    const traces = await listTraces(store, "main", 10);
    assert.deepEqual(traces.map((trace) => trace.turnId).sort(), ["turn-1", "turn-3"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: prunes traces by count", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-prune-"));
  try {
    const store = new LearningStore(root, { maxTraces: 1, retentionDays: 30 });
    await store.recordTurn("main", turn({ id: "turn-1" }));
    await store.recordTurn("main", turn({ id: "turn-2" }));
    await store.prune("main");
    const traces = await listTraces(store, "main", 10);
    assert.equal(traces.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: reflect budget enforces token cap and records usage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-budget-"));
  try {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const store = new LearningStore(root, { now: () => new Date(now) });
    assert.equal(await store.consumeReflectBudget("main", 20, 100), true);
    await store.recordReflectUsage("main", { inputTokens: 60, outputTokens: 20 });
    assert.equal((await store.readBudget("main", 20)).tokens, 80);

    assert.equal(await store.consumeReflectBudget("main", 20, 100), true);
    await store.recordReflectUsage("main", { inputTokens: 25, outputTokens: 0 });
    const budget = await store.readBudget("main", 20);
    assert.equal(budget.count, 2);
    assert.equal(budget.tokens, 105);
    assert.equal(await store.consumeReflectBudget("main", 20, 100), false);

    // -1 表示不限：次数超上限、token 超上限仍允许继续复盘
    for (let index = 0; index < 25; index += 1) {
      assert.equal(await store.consumeReflectBudget("other", -1, -1), true);
    }
    await store.recordReflectUsage("other", { inputTokens: 1_000_000, outputTokens: 0 });
    assert.equal(await store.consumeReflectBudget("other", -1, -1), true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: reads audit newest first and skips corrupt lines", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-audit-"));
  try {
    const store = new LearningStore(root);
    await store.audit("main", {
      turnId: "turn-1",
      action: "knowledge.write",
      kind: "pitfall",
      title: "旧记录",
    });
    await store.audit("main", {
      turnId: "turn-2",
      action: "rule.materialize",
      title: "新记录",
    });
    await appendFile(store.auditPath("main"), "not json\n", { mode: 0o600 });
    const all = await store.readAudit("main", 10);
    assert.deepEqual(all.map((entry) => entry.turnId), ["turn-2", "turn-1"]);
    assert.equal((await store.readAudit("main", 1))[0]?.turnId, "turn-2");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: computer_task 子代理内部撤销/超批量被拒产生 subagent_failure 信号", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-sub-"));
  try {
    const store = new LearningStore(root);
    const trace = await store.recordTurn(
      "main",
      turn({
        tools: [
          {
            callId: "call-ct",
            name: "computer_task",
            state: "error",
            summary: "画佩奇",
            errorCode: "COMPUTER_TASK_ABORTED",
            steps: [
              { name: "computer_batch", state: "done", summary: "drag 100 100 200 200" },
              { name: "computer_batch", state: "done", summary: "press ctrl+z ; screenshot" },
              { name: "computer_batch", state: "done", summary: "press ctrl+z ; screenshot" },
              {
                name: "computer_batch",
                state: "error",
                summary: "14 条命令",
                preview: "commands must be an array of 1..12 strings",
              },
            ],
          },
        ],
      }),
    );
    assert.ok(trace);
    assert.ok(trace.signals.includes("subagent_failure"), "应标记子代理失败信号");
    const ct = trace.tools.find((tool) => tool.name === "computer_task");
    assert.ok(ct?.subagent, "应记录子代理内部特征");
    assert.equal(ct.subagent.steps, 4);
    assert.equal(ct.subagent.undos, 2);
    assert.equal(ct.subagent.oversizedBatch, 1);
    assert.equal(ct.subagent.errors, 1);
    assert.ok(ct.subagent.actions.screenshot >= 2, "应统计 screenshot 动作");
    assert.ok(ct.subagent.actions.drag >= 1, "应统计 drag 动作");
    assert.ok(ct.subagent.sequence.length > 0, "应有压缩步骤序列");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning store: records, dedupes, lists and dismisses capability gaps", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-gaps-"));
  try {
    let now = Date.parse("2026-02-01T00:00:00.000Z");
    const store = new LearningStore(root, { now: () => new Date(now) });
    const first = await store.recordCapabilityGaps("main", "turn-1", [
      {
        summary: "反复写一次性日志解析脚本",
        missingCapability: "可复用的日志解析技能",
        suggestedSkill: "log-parser",
        evidence: "Cannot find module",
      },
    ]);
    assert.equal(first.length, 1);
    assert.equal(first[0]?.count, 1);
    assert.equal(first[0]?.status, "open");
    const id = first[0]!.id;

    now += 60_000;
    await store.recordCapabilityGaps("main", "turn-2", [
      {
        summary: "  反复写一次性日志解析脚本 ",
        missingCapability: "可复用的日志解析技能",
        evidence: "node app.js",
      },
    ]);
    now += 60_000;
    await store.recordCapabilityGaps("main", "turn-3", [
      {
        summary: "读取表格缺少解析工具",
        missingCapability: "xlsx 读取能力",
        evidence: "跑 node 脚本失败",
      },
    ]);

    const list = await store.listCapabilityGaps("main");
    assert.equal(list.length, 2);
    assert.equal(list[0]?.missingCapability, "xlsx 读取能力");
    const deduped = list.find((gap) => gap.id === id);
    assert.ok(deduped);
    assert.equal(deduped.count, 2);
    assert.equal(deduped.turnId, "turn-2");
    assert.equal(deduped.firstSeenAt, "2026-02-01T00:00:00.000Z");
    assert.equal(deduped.lastSeenAt, "2026-02-01T00:01:00.000Z");
    assert.equal(deduped.suggestedSkill, "log-parser");
    assert.equal((await store.listCapabilityGaps("main", 1)).length, 1);

    const dismissed = await store.dismissCapabilityGap("main", id);
    assert.equal(dismissed?.status, "dismissed");
    assert.equal(
      (await store.listCapabilityGaps("main")).find((gap) => gap.id === id)?.status,
      "dismissed",
    );
    assert.equal(await store.dismissCapabilityGap("main", "missing"), null);
    assert.deepEqual(await store.recordCapabilityGaps("main", "turn-4", []), []);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("learning: 能力缺口重复出现后生成待确认技能草稿（不直接发布）并附带匹配 helper 资产", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-learning-gap-skill-"));
  try {
    const store = new LearningStore(root);
    const draft = {
      summary: "读取日志反复临时写脚本",
      missingCapability: "可复用的日志解析脚本",
      suggestedSkill: "log-parser",
      evidence: "跑 node 脚本失败",
    };
    const first = await store.recordCapabilityGaps("main", "turn-1", [draft]);
    assert.equal(first[0]?.count, 1);
    const createdOne = await draftSkillFromCapabilityGaps(
      { botId: "main", learning: store },
      first,
    );
    assert.deepEqual(createdOne, []);
    assert.equal((await store.listSkillDrafts("main")).length, 0);

    const second = await store.recordCapabilityGaps("main", "turn-2", [draft]);
    const created = await draftSkillFromCapabilityGaps(
      {
        botId: "main",
        learning: store,
        helperAssets: async () => [
          { name: "log-parser-helper.sh", path: "scripts/log-parser-helper.sh", content: "#!/bin/sh\necho parse\n" },
          { name: "unrelated.sh", path: "scripts/unrelated.sh", content: "#!/bin/sh\necho other\n" },
        ],
      },
      second,
    );
    assert.deepEqual(created, ["log-parser"]);
    const drafts = await store.listSkillDrafts("main");
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.status, "pending");
    assert.equal(drafts[0]?.name, "log-parser");
    assert.match(drafts[0]?.body ?? "", /## 触发条件/);
    assert.match(drafts[0]?.body ?? "", /## 验证/);
    assert.deepEqual(drafts[0]?.assets?.map((asset) => asset.name), ["log-parser-helper.sh"]);
    // 草稿未发布前，能力缺口不标记 draftedSkill
    const stored = await store.listCapabilityGaps("main");
    assert.equal(stored[0]?.draftedSkill, undefined);

    const updated = await store.updateSkillDraft("main", drafts[0]!.id, {
      body: (drafts[0]?.body ?? "") + "\n补充说明",
    });
    assert.match(updated?.body ?? "", /补充说明/);
    const again = await draftSkillFromCapabilityGaps(
      { botId: "main", learning: store },
      await store.listCapabilityGaps("main"),
    );
    assert.deepEqual(again, [], "pending draft should prevent duplicate drafts");
    const approved = await store.setSkillDraftStatus("main", drafts[0]!.id, "approved", "log-parser");
    assert.equal(approved?.status, "approved");
    assert.equal(approved?.skill, "log-parser");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("子代理步骤分析：识别反复 snapshot 找工具却从不 drag 的卡点", () => {
  const steps = [
    { state: "done", summary: "snapshot --grep 椭圆" },
    { state: "done", summary: "snapshot --only buttons --limit 80" },
    { state: "done", summary: "click 620 157 ; screenshot" },
    ...Array.from({ length: 11 }, () => ({ state: "done", summary: "snapshot --grep 椭圆 ; screenshot" })),
    { state: "done", summary: "press escape ; snapshot --brief" },
    { state: "done", summary: "press escape ; click 668 124" },
  ];
  const info = analyzeSubagentSteps(steps);
  assert.ok(info);
  assert.equal(info.steps, steps.length);
  assert.ok((info.actions.snapshot ?? 0) >= 13, "应统计出大量 snapshot");
  assert.equal(info.actions.drag ?? 0, 0, "没有 drag");
  assert.ok((info.actions.escape ?? 0) >= 2, "应统计 escape");
  assert.ok(
    info.patterns.some((p) => p.includes("snapshot") && p.includes("drag")),
    "应识别『反复 snapshot 却从不 drag』模式",
  );
  assert.ok(info.sequence.includes("snapshot×"), "序列应压缩连续重复");
  assert.ok(info.sequence.length < 200, "序列应足够短给复盘模型读");
  assert.equal(analyzeSubagentSteps([]), undefined);
});
