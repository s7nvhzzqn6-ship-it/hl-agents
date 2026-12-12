#!/usr/bin/env node
/**
 * 自改进流水线评测（离线、确定性，不调用真实模型）。
 *
 * 用法：pnpm eval:self-improve
 *
 * 用脚本化的复盘输出验证：失败轨迹 → pitfall + 试用规则 → SOUL 物化 / 回滚，
 * 以及 runbook 召回成功两次 → 自建技能 → 流程改进后继续升级。
 * 报告写到 tests/replay/self-improve-<timestamp>.json。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SkillAuthor } from "@hl/harness";
import {
  KnowledgeStore,
  LearningRuleStore,
  LearningStore,
  SkillLibrary,
  SkillPromotionStore,
  materializeLearnedRules,
  parseLearnedRules,
  promoteRunbookSkills,
  reflectTrace,
  rollbackLearnedSoul,
  soulSnapshotDir,
  syncPromotedSkills,
  type LearningRecallHit,
  type TurnTrace,
} from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const PERSONA = "# 人格正文\n保持简洁。\n";
const RULE = {
  trigger: "在 Windows 工作区执行 Node 脚本",
  action: "先用 `where node` 确认解释器，再用完整路径运行 node。",
};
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

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  const now = Date.now();
  return {
    version: 1,
    turnId: "eval-failed",
    botId: "main",
    status: "failed",
    source: "user",
    startedAt: now - 3_000,
    endedAt: now,
    durationMs: 3_000,
    steps: 4,
    toolCalls: 2,
    toolErrors: 1,
    steerCount: 0,
    signals: ["failed", "tool_error"],
    user: "运行 node 脚本失败",
    assistant: "依赖未安装",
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
    corrections: [],
    ...overrides,
  };
}

function providerWith(payload: Record<string, unknown>): FakeProvider {
  return new FakeProvider([
    [
      { type: "text", delta: JSON.stringify(payload) },
      { type: "done", stopReason: "end" },
    ],
  ]);
}

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-eval-self-improve-"));
  const report = {
    at: new Date().toISOString(),
    mode: "deterministic-pipeline",
    checks: {} as Record<string, unknown>,
  };
  try {
    const botsRoot = path.join(root, "bots");
    const soulPath = path.join(botsRoot, "main", "SOUL.md");
    await mkdir(path.dirname(soulPath), { recursive: true });
    await writeFile(soulPath, PERSONA, { mode: 0o600 });
    const knowledge = new KnowledgeStore(botsRoot);
    const learning = new LearningStore(botsRoot);
    const rules = new LearningRuleStore(botsRoot);
    const promotions = new SkillPromotionStore(botsRoot);
    const skills = new SkillLibrary({
      root: path.join(root, "skills"),
      localDirs: [],
      wslSupported: () => false,
    });
    const signal = new AbortController().signal;
    const reflectDeps = {
      botId: "main",
      model: "fake",
      knowledge,
      signal,
      toolOutput: async () => "Error: Cannot find module",
    };

    // 1. 两次相同失败 → pitfall + 同一条规则被强化
    const first = await reflectTrace({
      ...reflectDeps,
      provider: providerWith({
        selfAssessment: { outcome: "failure", issues: [] },
        lessons: [
          {
            kind: "pitfall",
            title: "Node 脚本找不到模块",
            confidence: "high",
            body: PITFALL_BODY,
          },
        ],
        rules: [RULE],
      }),
    }, trace());
    const firstRule = await rules.upsert("main", first.rules, "turn-1");
    await reflectTrace({
      ...reflectDeps,
      provider: providerWith({
        selfAssessment: { outcome: "failure", issues: [] },
        lessons: [],
        rules: [RULE],
      }),
    }, trace({ turnId: "turn-2" }));
    const secondRule = await rules.upsert("main", [RULE], "turn-2");
    const activeRule = firstRule.created[0];
    if (!activeRule || secondRule.reinforced[0]?.evidence !== 2) {
      throw new Error("trial rule was not reinforced");
    }

    for (let index = 0; index < 3; index += 1) {
      await rules.recordOutcome("main", "success-" + index, [activeRule.id], "success");
    }
    const materialized = await materializeLearnedRules({
      botId: "main",
      rules,
      soulDir: soulSnapshotDir(botsRoot, "main"),
      readSoul: () => readFile(soulPath, "utf8"),
      writeSoul: (content) => writeFile(soulPath, content, { mode: 0o600 }),
      reload: async () => undefined,
      audit: async () => undefined,
    });
    if (materialized.materialized.length !== 1) throw new Error("rule was not materialized into SOUL");
    const soulAfter = await readFile(soulPath, "utf8");
    if (parseLearnedRules(soulAfter).rules.length !== 1) throw new Error("SOUL managed block missing");

    const rolledBack = await rollbackLearnedSoul({
      botId: "main",
      soulDir: soulSnapshotDir(botsRoot, "main"),
      writeSoul: (content) => writeFile(soulPath, content, { mode: 0o600 }),
      reload: async () => undefined,
      rules,
    });
    if ((await readFile(soulPath, "utf8")) !== PERSONA) throw new Error("SOUL rollback failed");
    report.checks.ruleLifecycle = {
      pitfallWritten: first.written.length === 1,
      evidence: activeRule.evidence,
      materialized: materialized.materialized.length,
      rollbackRestored: Boolean(rolledBack),
    };

    // 2. runbook 召回成功两次 → 技能；正文改进并再次成功 → 改写技能
    const doc = await knowledge.write("main", {
      title: "在 Windows 运行 Node 脚本",
      type: "runbook",
      tags: ["auto", "learned", "runbook", "skill:eval-run-node"],
      body: RUNBOOK,
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    const hit: LearningRecallHit = {
      id: doc.id,
      title: doc.title,
      type: "runbook",
      score: 9,
    };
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
    const successTrace = trace({
      turnId: "eval-success",
      status: "done",
      toolErrors: 0,
      signals: ["complex"],
      toolCalls: 5,
      tools: [],
      lessons: [hit],
    });
    await learning.recordRecallOutcome("main", "recall-1", [hit], "success");
    await learning.recordRecallOutcome("main", "recall-2", [hit], "success");
    const promoted = await promoteRunbookSkills(deps, successTrace);
    if (promoted.created.length !== 1) throw new Error("runbook was not promoted to a skill");

    const improved = RUNBOOK.replace(
      "用 `node app.js` 执行目标脚本。",
      "用 `node --version` 记录版本，再用完整路径执行 `node app.js`。",
    );
    await knowledge.write("main", {
      id: doc.id,
      title: doc.title,
      type: "runbook",
      tags: doc.tags,
      body: improved,
      mode: "replace",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await learning.recordRecallOutcome("main", "recall-3", [hit], "success");
    const upgraded = await syncPromotedSkills(deps);
    if (upgraded.updated.length !== 1) throw new Error("authored skill was not upgraded");
    const body = (await skills.detail("eval-run-node")).body;
    if (!body.includes("完整路径执行")) throw new Error("upgraded body was not persisted");
    report.checks.skillLifecycle = {
      promoted: promoted.created,
      upgraded: upgraded.updated,
      authoredBy: skills.authoredByOf("eval-run-node"),
    };

    const outputDir = path.join(process.cwd(), "tests", "replay");
    await mkdir(outputDir, { recursive: true });
    const file = path.join(outputDir, "self-improve-" + Date.now() + ".json");
    await writeFile(file, JSON.stringify(report, null, 2), { mode: 0o600 });
    process.stdout.write("自改进评测通过\n" + JSON.stringify(report.checks, null, 2) + "\n报告：" + path.relative(process.cwd(), file) + "\n");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

await main();
