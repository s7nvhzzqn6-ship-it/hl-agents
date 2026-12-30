import { test } from "vitest";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SkillAuthor } from "@hl/harness";
import {
  KnowledgeStore,
  LearningStore,
  SkillLibrary,
  SkillPromotionStore,
  compareSkillReplay,
  findPreferenceConflict,
  skillReplayCasesForSkill,
  promoteRunbookSkills,
  rollbackDegradedSkills,
  syncPromotedSkills,
  type LearningRecallHit,
  type TurnTrace,
} from "@hl/host";

const RUNBOOK = [
  "## 触发条件",
  "需要在 Windows 工作区运行 Node 脚本时。",
  "## 前置检查",
  "先用 `where node` 确认解释器路径，检查 package.json 是否存在。",
  "## 步骤",
  "1. 在 PowerShell 里运行 `pnpm install`。",
  "2. 用 `node app.js` 执行目标脚本。",
  "## 验证",
  "确认退出码为 0，输出符合预期。",
  "## 已知坑",
  "Git Bash 里 node 可能是另一个版本，必要时使用完整路径。",
].join("\n");

const HIT: LearningRecallHit = {
  id: "",
  title: "在 Windows 运行 Node 脚本",
  type: "runbook",
  score: 8,
};

function trace(hits: LearningRecallHit[]): TurnTrace {
  const now = Date.now();
  return {
    version: 1,
    turnId: "turn-promote",
    botId: "main",
    status: "done",
    source: "user",
    startedAt: now - 1_000,
    endedAt: now,
    durationMs: 1_000,
    steps: 4,
    toolCalls: 5,
    toolErrors: 0,
    steerCount: 0,
    corrections: [],
    signals: ["complex"],
    user: "运行 Node 脚本",
    assistant: "已完成",
    tools: [],
    files: [],
    lessons: hits,
  };
}

test("自升级技能连续失败后自动回滚到上一快照且只回滚一次", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-rollback-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const promotions = new SkillPromotionStore(root);
    const skills = new SkillLibrary({ root, localDirs: [], wslSupported: () => false });
    const audits: Array<{ action: string; target?: string }> = [];
    const author: SkillAuthor = async (input) => {
      if (input.action === "create") {
        const view = await skills.createAuthored({
          botId: "main",
          name: input.name ?? "",
          description: input.description ?? "",
          triggers: input.triggers ?? [],
          body: input.body ?? "",
        });
        return { ok: true, message: "created", name: view.name };
      }
      if (input.action === "update") {
        const view = await skills.updateAuthored({
          botId: "main",
          name: input.name ?? "",
          description: input.description,
          triggers: input.triggers,
          body: input.body,
        });
        return { ok: true, message: "updated", name: view.name };
      }
      return { ok: true, message: "noop" };
    };
    const audit = async (record: { action: string; target?: string }) => {
      audits.push({ action: record.action, ...(record.target ? { target: record.target } : {}) });
    };
    const deps = { botId: "main", knowledge, learning, promotions, author, audit };

    const doc = await knowledge.write("main", {
      title: HIT.title,
      type: "runbook",
      tags: ["auto", "learned", "runbook", "skill:run-node-windows"],
      body: RUNBOOK,
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    const hit = { ...HIT, id: doc.id };
    await learning.recordRecallOutcome("main", "t1", [hit], "success");
    await learning.recordRecallOutcome("main", "t2", [hit], "success");
    await promoteRunbookSkills(deps, trace([hit]));

    const improved = RUNBOOK.replace(
      "用 `node app.js` 执行目标脚本。",
      "用 `node --version` 记录版本，再用完整路径执行 `node app.js`。",
    );
    await knowledge.write("main", {
      id: doc.id,
      title: HIT.title,
      type: "runbook",
      tags: doc.tags,
      body: improved,
      mode: "replace",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await learning.recordRecallOutcome("main", "t3", [hit], "success");
    await syncPromotedSkills(deps);
    assert.match((await skills.detail("run-node-windows")).body, /完整路径执行/);

    const outcome = {
      skill: "run-node-windows",
      successes: 0,
      failures: 3,
      status: "retired" as const,
      lastAt: new Date().toISOString(),
    };
    const rollbackDeps = {
      ...deps,
      skillOutcomes: { "run-node-windows": outcome },
      rollbackSkill: (name: string) => skills.rollback(name),
    };
    const first = await rollbackDegradedSkills(rollbackDeps);
    assert.deepEqual(first.rolledBack, ["run-node-windows"]);
    assert.match((await skills.detail("run-node-windows")).body, /where node/);
    assert.doesNotMatch((await skills.detail("run-node-windows")).body, /完整路径执行/);
    assert.ok(audits.some((entry) => entry.action === "skill.rollback" && entry.target === "run-node-windows"));
    const second = await rollbackDegradedSkills(rollbackDeps);
    assert.deepEqual(second.rolledBack, []);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("技能正文回归回放：候选不能丢失历史失败案例覆盖的关键要点", () => {
  const failed = {
    ...trace([]),
    turnId: "turn-fail",
    status: "failed",
    toolErrors: 1,
    tools: [
      { callId: "c1", name: "skill_load", state: "done" as const, skill: "mail-sorter" },
      {
        callId: "c2",
        name: "bash",
        state: "error" as const,
        summary: "node sort_mail.py --date",
        preview: "Error: unknown option --date; use --sort date instead",
      },
    ],
  } as unknown as TurnTrace;
  const cases = skillReplayCasesForSkill([failed], "mail-sorter");
  assert.equal(cases.length, 1);
  const previous = RUNBOOK + "\n运行 `node sort_mail.py --sort date` 排序，遇到 unknown option 改 --sort。";
  const regressed = RUNBOOK + "\n直接运行脚本即可。";
  const kept = RUNBOOK + "\n运行 `node sort_mail.py --sort date` 排序，注意 unknown option --date 已废弃。";
  assert.equal(compareSkillReplay(previous, regressed, cases).ok, false);
  assert.equal(compareSkillReplay(previous, kept, cases).ok, true);
  assert.equal(compareSkillReplay(previous, regressed, []).ok, true);
});

test("技能候选正文违反活跃 avoid 偏好时跳过自动创建并记审计", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-pref-conflict-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const promotions = new SkillPromotionStore(root);
    const audits: Array<{ action: string; reason?: string }> = [];
    let created = 0;
    const author: SkillAuthor = async (input) => {
      if (input.action === "create") created += 1;
      return { ok: true, message: "ok", name: input.name };
    };
    const body = RUNBOOK + "\n输出时展示搜索结果表格。";
    const doc = await knowledge.write("main", {
      title: HIT.title,
      type: "runbook",
      tags: ["auto", "learned", "runbook", "skill:run-node-windows"],
      body,
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    const hit = { ...HIT, id: doc.id };
    await learning.recordRecallOutcome("main", "t1", [hit], "success");
    await learning.recordRecallOutcome("main", "t2", [hit], "success");
    const deps = {
      botId: "main",
      knowledge,
      learning,
      promotions,
      author,
      preferences: [{ kind: "avoid" as const, text: "不要展示搜索结果表格", status: "active" }],
      audit: async (record: { action: string; reason?: string }) => {
        audits.push(record);
      },
    };
    assert.equal(findPreferenceConflict(body, deps.preferences), "不要展示搜索结果表格");
    const promoted = await promoteRunbookSkills(deps, trace([hit]));
    assert.equal(promoted.created.length, 0);
    assert.ok(promoted.skipped.some((entry) => /active preference/.test(entry.reason)));
    assert.equal(created, 0);
    assert.ok(audits.some((entry) => entry.action === "skill.skip" && /active preference/.test(entry.reason ?? "")));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("runbook 召回成功两次才升级技能，之后随流程改进继续改写", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-promote-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const promotions = new SkillPromotionStore(root);
    const skills = new SkillLibrary({ root, localDirs: [], wslSupported: () => false });
    const author: SkillAuthor = async (input) => {
      if (input.action === "create") {
        const view = await skills.createAuthored({
          botId: "main",
          name: input.name ?? "",
          description: input.description ?? "",
          triggers: input.triggers ?? [],
          body: input.body ?? "",
        });
        return { ok: true, message: "created", name: view.name };
      }
      if (input.action === "update") {
        const view = await skills.updateAuthored({
          botId: "main",
          name: input.name ?? "",
          description: input.description,
          triggers: input.triggers,
          body: input.body,
        });
        return { ok: true, message: "updated", name: view.name };
      }
      return { ok: true, message: "noop" };
    };
    const deps = {
      botId: "main",
      knowledge,
      learning,
      promotions,
      author,
      audit: async () => undefined,
    };

    const doc = await knowledge.write("main", {
      title: HIT.title,
      type: "runbook",
      tags: ["auto", "learned", "runbook", "skill:run-node-windows"],
      body: RUNBOOK,
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    assert.match(doc.id, /^runbooks\//);
    const hit = { ...HIT, id: doc.id };

    await learning.recordRecallOutcome("main", "t1", [hit], "success");
    const early = await promoteRunbookSkills(deps, trace([hit]));
    assert.equal(early.created.length, 0);

    await learning.recordRecallOutcome("main", "t2", [hit], "success");
    const promoted = await promoteRunbookSkills(deps, trace([hit]));
    assert.deepEqual(promoted.created, ["run-node-windows"]);
    assert.equal(skills.authoredByOf("run-node-windows"), "main");
    assert.match((await skills.detail("run-node-windows")).body, /where node/);

    const improved = RUNBOOK.replace("用 `node app.js` 执行目标脚本。", "用 `node --version` 记录版本，再用完整路径执行 `node app.js`。");
    await knowledge.write("main", {
      id: doc.id,
      title: HIT.title,
      type: "runbook",
      tags: doc.tags,
      body: improved,
      mode: "replace",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await learning.recordRecallOutcome("main", "t3", [hit], "success");
    const upgraded = await syncPromotedSkills(deps);
    assert.deepEqual(upgraded.updated, ["run-node-windows"]);
    assert.match((await skills.detail("run-node-windows")).body, /完整路径执行/);

    // 用户手动编辑后，自动升级必须让位。
    const skillFile = path.join(root, "installed", "run-node-windows", "SKILL.md");
    const raw = await readFile(skillFile, "utf8");
    await skills.writeContent("run-node-windows", raw + "\n用户补充：不要改这一段。\n");

    const improvedAgain = improved + "\n## 补充\n再用 `pnpm test` 验证输出。";
    await knowledge.write("main", {
      id: doc.id,
      title: HIT.title,
      type: "runbook",
      tags: doc.tags,
      body: improvedAgain,
      mode: "replace",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await learning.recordRecallOutcome("main", "t4", [hit], "success");
    const skipped = await syncPromotedSkills(deps);
    assert.equal(skipped.updated.length, 0);
    assert.ok(skipped.skipped.some((entry) => /user edits/i.test(entry.reason)));
    assert.match((await skills.detail("run-node-windows")).body, /用户补充：不要改这一段/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
