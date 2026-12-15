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
import { automationTools } from "../../packages/host/src/manager/tools/automation-tools.ts";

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

test("scheduled: 启动时保留窗口内的错过，窗口外记为 missed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-catch-up-"));
  try {
    const now = Date.now();
    const makeTask = (id: string, nextRunAt: number) => ({
      id,
      botId: "main",
      name: "补跑任务 " + id,
      prompt: "执行",
      repeat: "daily",
      time: "09:00",
      enabled: true,
      nextRunAt,
      createdAt: now - 7 * 24 * 60 * 60 * 1000,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000,
      runs: [],
    });
    await writeFile(
      path.join(root, "scheduled-tasks.json"),
      JSON.stringify({
        schemaVersion: 2,
        tasks: [
          makeTask("recent", now - 2 * 60 * 60 * 1000),
          makeTask("stale", now - 30 * 60 * 60 * 1000),
        ],
      }),
      "utf8",
    );
    const store = new ScheduledTaskStore(root);
    const tasks = await store.list();
    const recent = tasks.find((task) => task.id === "recent")!;
    // 窗口内保持原计划时间，交给 tick 补跑一次。
    assert.equal(recent.nextRunAt, now - 2 * 60 * 60 * 1000);
    assert.equal(recent.runs.length, 0);

    const stale = tasks.find((task) => task.id === "stale")!;
    assert.ok(stale.nextRunAt > Date.now(), "窗口外应直接排到下一次未来触发");
    assert.equal(stale.runs[0]?.status, "missed");
    assert.equal(stale.runs[0]?.error, "MISSED_WINDOW");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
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
    await assert.rejects(store.create({ ...input, silent: "yes" }, now), /silent must be a boolean/);
    const silentCreated = await store.create({ ...input, name: "静默巡检", silent: true }, now);
    assert.equal(silentCreated.silent, true, "silent 应被持久化并在视图中返回");
    assert.equal(created.silent, undefined, "未设置的任务不应带 silent");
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

test("automation tools: 创建时强制归属当前 Bot，且拒绝跨 Bot 操作", async () => {
  const calls: Array<{ method: string; input: unknown }> = [];
  const ownedTask = {
    id: "sched-own",
    name: "own",
    repeat: "daily" as const,
    enabled: true,
    nextRunAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  const ownedWorkflow = {
    id: "wf-own",
    name: "wf",
    steps: [],
    enabled: true,
    draft: false,
    createdAt: 0,
    updatedAt: 0,
  };
  const ctx = {
    scheduledTasksView: async () => ({ tasks: [ownedTask] }),
    createScheduledTask: async (raw: unknown) => {
      calls.push({ method: "createScheduledTask", input: raw });
      return ownedTask;
    },
    updateScheduledTask: async () => ownedTask,
    setScheduledTaskEnabled: async () => ownedTask,
    deleteScheduledTask: async () => undefined,
    workflowsView: async () => ({ workflows: [ownedWorkflow] }),
    createWorkflow: async (raw: unknown) => {
      calls.push({ method: "createWorkflow", input: raw });
      return ownedWorkflow;
    },
    updateWorkflow: async () => ownedWorkflow,
    setWorkflowEnabled: async () => ownedWorkflow,
    deleteWorkflow: async () => undefined,
    runWorkflow: async () => "run-1",
  };
  const tools = automationTools.buildAutomationTools.call(ctx, "bot-1");
  assert.equal(
    tools.filter((tool) => tool.name.startsWith("schedule_") || tool.name.startsWith("workflow_"))
      .length,
    11,
  );

  const toolCtx = {
    turnId: "t",
    runId: "r",
    workspace: os.tmpdir(),
    signal: new AbortController().signal,
    log: () => undefined,
    budget: { maxSteps: 1, maxToolCalls: 1 },
    callId: "c",
  };
  const byName = (name: string) => tools.find((tool) => tool.name === name)!;
  const created = await byName("schedule_create").run(
    {
      name: "日报",
      prompt: "汇总",
      repeat: "daily",
      time: "09:00",
      botId: "other-bot",
    },
    toolCtx,
  );
  assert.equal(created.ok, true);
  assert.deepEqual(calls[0]?.input, {
    name: "日报",
    prompt: "汇总",
    repeat: "daily",
    time: "09:00",
    botId: "bot-1",
  });

  const wfCreated = await byName("workflow_create").run(
    {
      name: "流程",
      steps: [
        { id: "a", type: "agent", prompt: "做事" },
        { id: "b", type: "agent", botId: "other-bot", prompt: "委派" },
      ],
    },
    toolCtx,
  );
  assert.equal(wfCreated.ok, true);
  const wfInput = calls[1]?.input as { steps: Array<{ botId?: string }>; botId: string };
  assert.equal(wfInput.botId, "bot-1");
  assert.equal(wfInput.steps[0]?.botId, "bot-1", "agent 步骤默认继承当前 Bot");
  assert.equal(wfInput.steps[1]?.botId, "other-bot", "显式 botId 保留以支持委派");

  const denied = await byName("schedule_delete").run({ id: "sched-other" }, toolCtx);
  assert.equal(denied.ok, false);
  assert.match(denied.content, /not owned by this bot/);

  const wfDenied = await byName("workflow_run").run({ id: "wf-other" }, toolCtx);
  assert.equal(wfDenied.ok, false);
  assert.match(wfDenied.content, /not owned by this bot/);
});
