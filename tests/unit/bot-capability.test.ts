import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotRegistry, effectiveCapabilityPack } from "@hl/domain-bots";

test("bot capability: 典型求助/边界/自主级别/主动性规范化并持久化", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bot-capability-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const registry = new BotRegistry(root);
  const bot = await registry.upsert({
    id: "study",
    name: "学习教练",
    purpose: "陪我学习",
    capability: {
      examples: ["帮我制定复习计划", " 帮我制定复习计划 ", "解释错题", "a".repeat(200), "练口语", "整理笔记", "第六条应被丢弃"],
      notFor: ["代写作业", "  "],
      autonomy: "cautious",
      proactive: { lookAround: false, followUps: true },
    },
  });
  assert.equal(bot.capability?.examples?.length, 5);
  assert.equal(bot.capability?.examples?.[0], "帮我制定复习计划");
  assert.equal(bot.capability?.examples?.[2]?.length, 80);
  assert.equal(bot.capability?.examples?.[4], "整理笔记");
  assert.deepEqual(bot.capability?.notFor, ["代写作业"]);
  assert.equal(bot.capability?.autonomy, "cautious");
  assert.deepEqual(bot.capability?.proactive, { lookAround: false, followUps: true });

  // 改名不丢能力包；setCapability 只改传入字段，保留其余
  await registry.upsert({ id: "study", name: "学习助手" });
  const renamed = await registry.get("study");
  assert.equal(renamed?.name, "学习助手");
  assert.equal(renamed?.capability?.autonomy, "cautious");
  assert.equal(renamed?.capability?.examples?.length, 5);

  await registry.setCapability("study", { examples: ["讲解错题"] });
  const reloaded = await new BotRegistry(root).get("study");
  assert.deepEqual(reloaded?.capability?.examples, ["讲解错题"]);
  assert.deepEqual(reloaded?.capability?.notFor, ["代写作业"]);
  assert.equal(reloaded?.capability?.autonomy, "cautious");
  assert.equal(reloaded?.capability?.proactive?.lookAround, false);

  // 旧 Bot 没有能力包时回退默认值
  const legacy = await registry.upsert({ id: "legacy", name: "旧助理" });
  assert.equal(legacy.capability, undefined);
  assert.deepEqual(effectiveCapabilityPack(legacy.capability), {
    examples: [],
    notFor: [],
    autonomy: "standard",
    proactive: { lookAround: true, followUps: true },
    profileAccess: "basic",
  });
});
