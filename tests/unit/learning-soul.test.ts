import { test } from "vitest";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LearningRuleStore,
  LEARNED_START,
  listSoulSnapshots,
  materializeLearnedRules,
  MAX_BLOCK_CHARS,
  MAX_SOUL_RULES,
  mergeLearnedRules,
  parseLearnedRules,
  rollbackLearnedSoul,
  soulSnapshotDir,
} from "@hl/host";

const PERSONA = "# 人格正文\n保持简洁。\n";
const RULE = {
  trigger: "在 Windows 工作区执行 Node 脚本",
  action: "先用 `where node` 确认解释器，再用完整路径运行 node。",
};

test("SOUL 受管区块：只改区块内，去重并按容量淘汰", () => {
  const merged = mergeLearnedRules(PERSONA, [
    { ...RULE, id: "rule-1", evidence: 1 },
    { ...RULE, id: "rule-2", evidence: 3 },
  ]);
  assert.equal(merged.malformed, false);
  assert.equal(merged.accepted.length, 1);
  assert.equal(merged.accepted[0]?.evidence, 3);
  assert.match(merged.soul, /^# 人格正文\n保持简洁。/);
  assert.match(merged.soul, /where node/);
  assert.ok(merged.soul.indexOf(LEARNED_START) > 0);
  assert.deepEqual(parseLearnedRules(merged.soul).rules[0]?.trigger, RULE.trigger);

  const many = Array.from({ length: 20 }, (_, index) => ({
    trigger: `场景${index}执行 node 脚本`,
    action: `先用 where node 确认解释器${index}，再运行 node app${index}.js。`,
    evidence: index + 1,
  }));
  const capped = mergeLearnedRules(PERSONA, many);
  assert.ok(parseLearnedRules(capped.soul).rules.length <= MAX_SOUL_RULES);
  const block = capped.soul.slice(capped.soul.indexOf(LEARNED_START));
  assert.ok(block.length <= MAX_BLOCK_CHARS + 2);

  const malformed = mergeLearnedRules(LEARNED_START + " only", [{ ...RULE, evidence: 1 }]);
  assert.equal(malformed.malformed, true);
  assert.equal(malformed.accepted.length, 0);
  assert.equal(malformed.soul, LEARNED_START + " only");
});

test("SOUL 物化与回滚：快照存在，回滚恢复原文并淘汰已物化规则", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-soul-"));
  try {
    const dir = soulSnapshotDir(root, "main");
    let soul = PERSONA;
    const rules = new LearningRuleStore(root);
    const upsert = await rules.upsert("main", [RULE], "turn-1");
    await rules.upsert("main", [RULE], "turn-2");
    const id = upsert.created[0]!.id;
    for (let index = 0; index < 3; index += 1) {
      await rules.recordOutcome("main", "success-" + index, [id], "success");
    }

    let reloads = 0;
    const audited: string[] = [];
    const result = await materializeLearnedRules({
      botId: "main",
      rules,
      soulDir: dir,
      readSoul: async () => soul,
      writeSoul: async (content) => {
        soul = content;
      },
      reload: async () => {
        reloads += 1;
      },
      audit: async (record) => {
        audited.push(record.action);
      },
    });
    assert.deepEqual(result.materialized, [id]);
    assert.match(soul, /自动学习规则/);
    assert.equal(reloads, 1);
    assert.deepEqual(audited, ["rule.materialize"]);

    const snapshots = await listSoulSnapshots(dir, 20);
    assert.equal(snapshots.length, 1);
    assert.equal(await readFile(snapshots[0]!, "utf8"), PERSONA);
    assert.equal((await rules.list("main"))[0]?.status, "materialized");

    const rolledBack = await rollbackLearnedSoul({
      botId: "main",
      soulDir: dir,
      writeSoul: async (content) => {
        soul = content;
      },
      reload: async () => {
        reloads += 1;
      },
      rules,
    });
    assert.ok(rolledBack);
    assert.equal(soul, PERSONA);
    assert.equal(rolledBack.retired, 1);
    assert.equal(reloads, 2);
    assert.equal((await rules.list("main"))[0]?.status, "retired");
    assert.equal((await listSoulSnapshots(dir, 20)).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
