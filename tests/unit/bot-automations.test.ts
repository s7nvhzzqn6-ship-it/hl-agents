import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotRegistry } from "@hl/domain-bots";
import { ScheduledTaskStore } from "@hl/domain-automation";
import {
  BOT_AUTOMATION_SEEDS,
  automationStaggerMinute,
  scheduledApi,
} from "../../packages/domain-automation/src/scheduled-api.ts";

test("bot automations: 出场时绑定巡视与每晚 3 点记忆维护，重复绑定保持幂等", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bot-automations-"));
  try {
    const registry = new BotRegistry(path.join(root, "bots"));
    await registry.upsert({ id: "demo", name: "演示" });
    const scheduledTasks = new ScheduledTaskStore(root);
    const ctx = { registry, scheduledTasks } as unknown as Parameters<typeof scheduledApi.bindBotAutomations>[0];
    const bind = scheduledApi.bindBotAutomations as unknown as (
      this: typeof ctx,
      botId: string,
    ) => Promise<void>;
    await bind.call(ctx, "demo");
    await bind.call(ctx, "demo");
    const tasks = (await scheduledTasks.list()).filter((task) => task.botId === "demo");
    assert.deepEqual(tasks.map((task) => task.name).sort(), ["巡视", "记忆维护"].sort());
    const patrol = tasks.find((task) => task.name === "巡视")!;
    const memory = tasks.find((task) => task.name === "记忆维护")!;
    const minute = automationStaggerMinute("demo");
    assert.equal(patrol.cron, `${minute} 8,12,16,20 * * 1-5`);
    assert.equal(patrol.silent, true);
    assert.equal(memory.cron, `${minute} 3 * * *`);
    assert.match(memory.prompt ?? "", /daily_record/);
    assert.match(memory.prompt ?? "", /knowledge_write/);
    assert.equal(BOT_AUTOMATION_SEEDS.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});
