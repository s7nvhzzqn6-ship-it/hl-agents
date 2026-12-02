import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FileTriggerWatcher,
  hashWebhookToken,
  nextRunAfter,
  ScheduledTaskStore,
} from "@hl/host";

const REFERENCE = new Date(2026, 0, 2, 13, 30, 0, 0); // 周五

test("scheduled: nextRunAfter handles daily, weekly, once and end date", () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(
    nextRunAfter({ repeat: "daily", time: "13:31" }, REFERENCE),
    REFERENCE.getTime() + 60_000,
  );
  assert.equal(
    nextRunAfter({ repeat: "daily", time: "13:30" }, REFERENCE),
    REFERENCE.getTime() + day,
  );
  const weeklySameDay = nextRunAfter(
    { repeat: "weekly", time: "13:31", weekday: REFERENCE.getDay() },
    REFERENCE,
  );
  assert.equal(weeklySameDay, REFERENCE.getTime() + 60_000);
  const weeklyPast = nextRunAfter(
    { repeat: "weekly", time: "13:29", weekday: REFERENCE.getDay() },
    REFERENCE,
  );
  assert.equal(weeklyPast, new Date(2026, 0, 9, 13, 29, 0, 0).getTime());
  assert.equal(nextRunAfter({ repeat: "once", time: "13:29" }, REFERENCE), null);
  assert.equal(
    nextRunAfter({ repeat: "daily", time: "13:31", endDate: "2026-01-01" }, REFERENCE),
    null,
  );
  assert.equal(
    nextRunAfter({ repeat: "daily", time: "13:31", endDate: "2026-01-02" }, REFERENCE),
    REFERENCE.getTime() + 60_000,
  );
});

test("scheduled: nextRunAfter handles cron expressions", () => {
  assert.equal(
    nextRunAfter({ repeat: "cron", cron: "0 14 * * *" }, REFERENCE),
    new Date(2026, 0, 2, 14, 0, 0, 0).getTime(),
  );
  assert.equal(
    nextRunAfter({ repeat: "cron", cron: "*/15 * * * *" }, REFERENCE),
    REFERENCE.getTime() + 15 * 60_000,
  );
  assert.equal(
    nextRunAfter({ repeat: "cron", cron: "0 9 * * 1-5" }, REFERENCE),
    new Date(2026, 0, 5, 9, 0, 0, 0).getTime(),
  );
  assert.equal(nextRunAfter({ repeat: "cron", cron: "not a cron" }, REFERENCE), null);
  assert.equal(nextRunAfter({ repeat: "cron" }, REFERENCE), null);
  assert.equal(
    nextRunAfter({ repeat: "cron", cron: "0 14 * * *", endDate: "2026-01-01" }, REFERENCE),
    null,
  );
});

test("scheduled: event triggers validate and keep webhook token hashed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-trigger-store-"));
  try {
    const store = new ScheduledTaskStore(root);
    const now = new Date(2026, 0, 2, 9, 0, 0, 0).getTime();
    const base = { name: "事件任务", prompt: "处理新事件", botId: "main", repeat: "daily" as const, time: "09:30" };
    const webhook = await store.create(
      { ...base, trigger: { type: "webhook", description: "自动化" } },
      now,
    );
    assert.equal(webhook.nextRunAt, 0);
    assert.ok(webhook.webhookToken);
    const stored = await store.get(webhook.id);
    assert.equal(stored?.webhookToken, undefined);
    assert.equal(stored?.webhookTokenHash, hashWebhookToken(webhook.webhookToken!));

    const file = await store.create(
      { ...base, trigger: { type: "file", paths: [path.join(root, "in")], debounceMs: 500 } },
      now,
    );
    assert.equal(file.nextRunAt, 0);
    assert.deepEqual(file.trigger, {
      type: "file",
      paths: [path.join(root, "in")],
      debounceMs: 500,
    });

    await assert.rejects(
      store.create({ ...base, trigger: { type: "file", paths: ["relative/path"] } }, now),
      /absolute paths/,
    );
    await assert.rejects(
      store.create({ ...base, trigger: { type: "file", paths: [path.join(root, "in")], events: ["boom"] } }, now),
      /events must be/,
    );
    await assert.rejects(
      store.create({ ...base, trigger: { type: "cron" } }, now),
      /trigger type must be/,
    );

    const rotated = await store.rotateWebhookToken(webhook.id, now);
    assert.notEqual(rotated.webhookToken, webhook.webhookToken);
    const cleared = await store.update(webhook.id, { trigger: null }, now);
    assert.equal(cleared.trigger, undefined);
    assert.ok(cleared.nextRunAt > now);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scheduled: store validates, persists, caps runs and recovers on restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-scheduled-"));
  try {
    const store = new ScheduledTaskStore(root);
    const now = new Date(2026, 0, 2, 9, 0, 0, 0).getTime();
    const input = { name: "每日任务", prompt: "看看今日股票", botId: "main", repeat: "daily" as const, time: "13:44" };
    const created = await store.create(input, now);
    assert.equal(created.name, "每日任务");
    assert.equal(created.enabled, true);
    assert.equal(created.nextRunAt, nextRunAfter(input, now));

    await assert.rejects(store.create({ ...input, time: "25:00" }, now), /HH:mm/);
    await assert.rejects(store.create({ ...input, prompt: "x".repeat(2001) }, now), /2000/);
    await assert.rejects(
      store.create({ ...input, repeat: "weekly" }, now),
      /weekday/,
    );

    const cronCreated = await store.create(
      {
        name: "Cron 任务",
        prompt: "每小时检查",
        botId: "main",
        repeat: "cron",
        cron: "0 10 * * *",
      },
      now,
    );
    assert.equal(cronCreated.repeat, "cron");
    assert.ok(cronCreated.nextRunAt > now);
    await assert.rejects(
      store.create({ ...input, repeat: "cron" }, now),
      /cron must be a non-empty expression/,
    );

    const patched = await store.update(created.id, { name: "改名" }, now);
    assert.equal(patched.name, "改名");
    assert.equal(patched.nextRunAt, created.nextRunAt, "只改名称不应重排计划");

    for (let index = 0; index < 105; index += 1) {
      await store.addRun(created.id, {
        id: "run-" + index,
        taskId: created.id,
        taskName: "改名",
        botId: "main",
        scheduledAt: now + index,
        startedAt: now + index,
        status: "succeeded",
      });
    }
    assert.equal((await store.get(created.id))?.runs.length, 100, "运行记录应裁到 100 条");
    const view = await store.view();
    assert.equal(view.runs.length, 100);
    assert.equal(view.runs[0]?.id, "run-104", "运行记录按开始时间倒序");

    const advanced = await store.advance(created.id, created.nextRunAt, created.nextRunAt + 86_400_000, now);
    assert.equal(advanced?.lastRunAt, created.nextRunAt);
    assert.equal(advanced?.nextRunAt, created.nextRunAt + 86_400_000);

    // 重启：残留 running 变 interrupted；过期的 nextRunAt 重算到未来
    const fresh = new ScheduledTaskStore(root);
    await fresh.addRun(created.id, {
      id: "run-live",
      taskId: created.id,
      taskName: "改名",
      botId: "main",
      scheduledAt: now,
      startedAt: now,
      status: "running",
    });
    const restarted = new ScheduledTaskStore(root);
    const tasks = await restarted.list();
    const run = tasks[0]!.runs.find((entry) => entry.id === "run-live");
    assert.equal(run?.status, "interrupted");
    assert.equal(run?.error, "HOST_RESTARTED");
    const recomputed = new ScheduledTaskStore(root);
    const after = (await recomputed.list())[0]!;
    assert.equal(after.enabled, true);
    assert.ok(after.nextRunAt > Date.now(), "重启后过期的 nextRunAt 应重算到未来");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scheduled: file trigger watcher debounces and reports changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-file-watch-"));
  try {
    const store = new ScheduledTaskStore(root);
    const created = await store.create({
      name: "文件任务",
      prompt: "处理文件",
      botId: "main",
      repeat: "daily",
      time: "09:00",
      trigger: { type: "file", paths: [root], debounceMs: 100 },
    });
    const events: Array<{ taskId: string; path: string }> = [];
    const watcher = new FileTriggerWatcher({
      roots: [root],
      onTrigger: (taskId, event) => events.push({ taskId, path: event.path }),
    });
    watcher.sync(await store.list());
    await writeFile(path.join(root, "report.txt"), "first", "utf8");
    await writeFile(path.join(root, "report.txt"), "second", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 400));
    watcher.close();
    assert.ok(events.length > 0);
    assert.ok(events.every((event) => event.taskId === created.id));
    assert.ok(events.some((event) => event.path.endsWith("report.txt")));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});
