import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { ScheduledTasksView } from "@hl/contracts";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(workspace: string, dataDir: string, provider: Provider): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider,
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    port: 0,
  });
}

async function authCookie(_server: RunningWebServer): Promise<string> {
  return "";
}

async function writeBot(
  botsDir: string,
  id: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const dir = path.join(botsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "bot.json"), JSON.stringify(definition, null, 2), "utf8");
}

async function seedBots(botsDir: string): Promise<void> {
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
  await writeBot(botsDir, "health", {
    schemaVersion: 1,
    id: "health",
    name: "健康助手",
    purpose: "健康提醒",
    status: "active",
  });
}

class ScheduleProvider implements Provider {
  readonly id = "schedule";

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request?.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    // 定时任务对所有 Bot 都直接 startTurn，由目标 Bot 自己对话完成。
    const reply = system.includes("## 工作助手职责")
      ? "工作 Bot 定时执行完毕"
      : "主 Bot 定时执行完毕";
    yield { type: "text", delta: reply };
    yield { type: "done", stopReason: "end" };
  }
}

async function call(
  server: RunningWebServer,
  cookie: string,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(server.url + route, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = response.status === 204 ? null : await response.json();
  return { status: response.status, json };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function futureTime(minutesAhead = 1): string {
  const date = new Date(Date.now() + minutesAhead * 60_000);
  return pad(date.getHours()) + ":" + pad(date.getMinutes());
}

async function view(server: RunningWebServer, cookie: string): Promise<ScheduledTasksView> {
  const response = await call(server, cookie, "/api/scheduled-tasks");
  assert.equal(response.status, 200);
  return response.json as ScheduledTasksView;
}

async function waitRun(
  server: RunningWebServer,
  cookie: string,
  taskId: string,
  count = 1,
): Promise<ScheduledTasksView["runs"][number]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await view(server, cookie);
    const runs = current.runs.filter((run) => run.taskId === taskId);
    if (runs.length >= count && runs[0] && runs[0].status !== "running") return runs[0];
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("scheduled run did not finish: " + taskId);
}

test("scheduled: CRUD, bot options, run-now and tick execution", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-sched-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(path.join(dataDir, "bots-registry"));
    server = await start(workspace, dataDir, new ScheduleProvider());
    const cookie = await authCookie(server);
    // 清掉出场自动绑定的巡视/记忆维护，避免模拟到点 tick 时触发无关种子任务。
    for (const seed of (await view(server, cookie)).tasks) {
      if (seed.name === "巡视" || seed.name === "记忆维护") {
        await call(server, cookie, "/api/scheduled-tasks/" + seed.id, "DELETE");
      }
    }

    const bots = (await call(server, cookie, "/api/scheduled-tasks/bots")).json as Array<{
      id: string;
    }>;
    assert.deepEqual(bots.map((bot) => bot.id).sort(), ["health", "main"]);

    const time = futureTime();
    const created = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "主任务",
      prompt: "看看今日股票",
      botId: "main",
      repeat: "daily",
      time,
    });
    assert.equal(created.status, 201);
    const id = created.json.id as string;
    assert.ok(id.startsWith("sched-"));
    assert.equal((await view(server, cookie)).tasks.some((task) => task.id === id), true);

    const disabled = await call(server, cookie, "/api/scheduled-tasks/" + id, "PATCH", {
      enabled: false,
    });
    assert.equal(disabled.json.enabled, false);
    const enabled = await call(server, cookie, "/api/scheduled-tasks/" + id, "PATCH", {
      enabled: true,
    });
    assert.equal(enabled.json.enabled, true);

    const mainRun = await call(server, cookie, "/api/scheduled-tasks/" + id + "/run", "POST");
    assert.equal(mainRun.status, 200);
    assert.equal((await waitRun(server, cookie, id)).status, "succeeded");
    assert.match((await waitRun(server, cookie, id)).summary ?? "", /主 Bot 定时执行完毕/);
    // 后台定时任务不再在主对话里出现，而是以通知形式进入收件箱。
    const inbox = (await call(server, cookie, "/api/inbox")).json as {
      entries: Array<{ title: string; detail?: string; sourceType?: string; taskName?: string }>;
    };
    const notice = inbox.entries.find(
      (entry) => entry.taskName === "主任务" && entry.detail?.includes("主 Bot 定时执行完毕"),
    );
    assert.ok(notice, "scheduled result should be delivered to the inbox");
    assert.equal(notice?.sourceType, "scheduled");
    const conversation = await call(server, cookie, "/api/bots/main/conversation");
    const scheduledTurn = (
      conversation.json.turns as Array<{
        user: { content: string };
        silent?: boolean;
      }>
    ).find((turn) => turn.user.content.includes("看看今日股票"));
    assert.ok(!scheduledTurn || scheduledTurn.silent === true, "scheduled turn must stay hidden from chat");

    const worker = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "工作 Bot 任务",
      prompt: "提醒我喝水",
      botId: "health",
      repeat: "daily",
      time,
    });
    assert.equal(worker.status, 201);
    const workerId = worker.json.id as string;
    await call(server, cookie, "/api/scheduled-tasks/" + workerId + "/run", "POST");
    const workerRun = await waitRun(server, cookie, workerId);
    assert.equal(workerRun.status, "succeeded");
    assert.equal(workerRun.summary, "工作 Bot 定时执行完毕");
    const inboxAfterWorker = (await call(server, cookie, "/api/inbox")).json as {
      entries: Array<{ sourceName?: string; detail?: string; taskName?: string }>;
    };
    assert.ok(
      inboxAfterWorker.entries.some(
        (entry) =>
          entry.taskName === "工作 Bot 任务" && entry.detail?.includes("工作 Bot 定时执行完毕"),
      ),
      "子 Bot 定时任务结果也应进收件箱",
    );
    const healthConversation = (await call(server, cookie, "/api/bots/health/conversation"))
      .json as { turns: Array<{ user: { content: string }; silent?: boolean }> };
    assert.ok(
      !healthConversation.turns.some(
        (turn) => !turn.silent && turn.user.content.includes("提醒我喝水"),
      ),
      "scheduled prompt should not appear in visible chat",
    );

    const mainOnly = (await call(server, cookie, "/api/scheduled-tasks?botId=main")).json as ScheduledTasksView;
    assert.equal(mainOnly.tasks.some((task) => task.id === id), true);
    assert.equal(mainOnly.tasks.some((task) => task.id === workerId), false);
    assert.equal(mainOnly.runs.some((run) => run.taskId === workerId), false);
    const healthOnly = (await call(server, cookie, "/api/scheduled-tasks?botId=health")).json as ScheduledTasksView;
    assert.deepEqual(
      healthOnly.tasks
        .filter((task) => task.name !== "巡视" && task.name !== "记忆维护")
        .map((task) => task.id),
      [workerId],
    );
    assert.equal(healthOnly.runs.some((run) => run.taskId === id), false);

    // 到点触发：用注入的 now 避免等待真实 15s tick
    const tickTime = futureTime(2);
    const tickTask = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "tick 任务",
      prompt: "到点执行",
      botId: "main",
      repeat: "daily",
      time: tickTime,
    });
    const tickId = tickTask.json.id as string;
    const before = (await view(server, cookie)).tasks.find((task) => task.id === tickId)!;
    const [hour, minute] = tickTime.split(":").map(Number);
    const due = new Date(new Date(before.nextRunAt).setHours(hour!, minute!, 0, 0)).getTime();
    // 模拟宿主休眠 10 分钟后醒来：应补跑一次，并标记延迟。
    const lateBy = 10 * 60_000 + 1_000;
    await (server as RunningWebServer).manager.runSchedulerTick(due + lateBy);
    const after = (await view(server, cookie)).tasks.find((task) => task.id === tickId)!;
    assert.ok(after.nextRunAt > before.nextRunAt, "触发后计划应推进");
    const caughtUp = await waitRun(server, cookie, tickId);
    assert.equal(caughtUp.status, "succeeded");
    assert.equal(caughtUp.delayedByMs, lateBy);
    await (server as RunningWebServer).manager.runSchedulerTick(due + lateBy);
    const runsAfterSecondTick = (await view(server, cookie)).runs.filter(
      (run) => run.taskId === tickId,
    );
    assert.equal(runsAfterSecondTick.length, 1, "同一时刻不应重复触发");

    // 超过 24 小时补跑窗口：只记 missed，不再补执行。
    const missedTime = futureTime(3);
    const missedTask = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "长时间离线任务",
      prompt: "不应补执行",
      botId: "main",
      repeat: "daily",
      time: missedTime,
    });
    const missedId = missedTask.json.id as string;
    const missedBefore = (await view(server, cookie)).tasks.find((task) => task.id === missedId)!;
    await (server as RunningWebServer).manager.runSchedulerTick(
      missedBefore.nextRunAt + 25 * 60 * 60 * 1000,
    );
    const missedRun = await waitRun(server, cookie, missedId);
    assert.equal(missedRun.status, "missed");
    assert.equal(missedRun.error, "MISSED_WINDOW");

    const invalid = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "坏任务",
      prompt: "x",
      botId: "main",
      repeat: "daily",
      time: "25:00",
    });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.json.error.code, "SCHEDULE_INVALID");

    await server.close();
    server = await start(workspace, dataDir, new ScheduleProvider());
    const restarted = await view(server, await authCookie(server));
    assert.equal(
      restarted.tasks.filter((task) => task.name !== "巡视" && task.name !== "记忆维护").length,
      4,
    );
    assert.equal(
      restarted.runs.filter((run) => run.taskId === missedId && run.status === "missed").length,
      1,
      "补跑窗口外的错过记录应跨重启保留",
    );
    assert.ok(restarted.runs.every((run) => run.status !== "running"));
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("scheduled: cron 预览与创建", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-sched-cron-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(path.join(dataDir, "bots-registry"));
    server = await start(workspace, dataDir, new ScheduleProvider());
    const cookie = await authCookie(server);

    const preview = await call(server, cookie, "/api/scheduled-tasks/preview", "POST", {
      repeat: "cron",
      cron: "0 9 * * 1-5",
    });
    assert.equal(preview.status, 200);
    const times = preview.json.nextRunAt as number[];
    assert.equal(times.length, 3);
    assert.ok(times.every((time) => time > Date.now()));
    assert.ok(times.every((time) => new Date(time).getHours() === 9));

    const created = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "Cron 任务",
      prompt: "工作日早上检查",
      botId: "main",
      repeat: "cron",
      cron: "0 9 * * 1-5",
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.repeat, "cron");
    assert.ok(created.json.nextRunAt > Date.now());

    const invalid = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "坏 Cron",
      prompt: "x",
      botId: "main",
      repeat: "cron",
      cron: "bad expression",
    });
    assert.equal(invalid.status, 422);
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("scheduled: webhook trigger 鉴权、去重与执行", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-sched-webhook-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(path.join(dataDir, "bots-registry"));
    server = await start(workspace, dataDir, new ScheduleProvider());
    const cookie = await authCookie(server);
    const created = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "Webhook 任务",
      prompt: "处理事件 {{event.payload}}",
      botId: "main",
      repeat: "daily",
      time: "09:00",
      trigger: { type: "webhook", description: "测试" },
    });
    assert.equal(created.status, 201);
    const id = created.json.id as string;
    const token = created.json.webhookToken as string;
    assert.ok(token);

    const malformed = await fetch(server.url + "/api/triggers/webhook/%ZZ", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(malformed.status, 400);

    const unauthorized = await fetch(
      server.url + "/api/triggers/webhook/" + id,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    );
    assert.equal(unauthorized.status, 401);

    const post = (eventId: string): Promise<Response> =>
      fetch(server!.url + "/api/triggers/webhook/" + id, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-HL-Trigger-Token": token,
          "X-HL-Event-Id": eventId,
        },
        body: JSON.stringify({ subject: "新邮件" }),
      });
    const first = await post("event-1");
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { accepted: boolean }).accepted, true);
    const replay = await post("event-1");
    assert.equal(((await replay.json()) as { accepted: boolean }).accepted, false);

    const run = await waitRun(server, cookie, id);
    assert.equal(run.trigger?.kind, "webhook");
    const inbox = (await call(server, cookie, "/api/inbox")).json as {
      entries: Array<{ title: string; detail?: string; sourceType?: string }>;
    };
    assert.ok(
      inbox.entries.some(
        (entry) => entry.title.includes("Webhook 任务") && entry.detail?.includes("主 Bot 定时执行完毕"),
      ),
      "webhook 后台任务结果应进收件箱而不是主对话",
    );

    const rotated = await call(server, cookie, "/api/scheduled-tasks/" + id + "/webhook-token", "POST");
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.webhookToken, token);
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("scheduled: 拒绝非法输入、未知任务与非 GET 列表请求", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-sched-edge-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new ScheduleProvider());
    const cookie = await authCookie(server);
    const base = {
      name: "提醒任务",
      prompt: "提醒我喝水",
      botId: "main",
      repeat: "daily",
      time: "09:00",
    };
    const invalid: Array<Record<string, unknown>> = [
      {},
      { ...base, name: "" },
      { ...base, name: "x".repeat(41) },
      { ...base, prompt: "p".repeat(2_001) },
      { ...base, botId: ".." },
      { ...base, repeat: "monthly" },
      { ...base, time: "25:00" },
      { ...base, repeat: "weekly" },
      { ...base, repeat: "weekly", weekday: 7 },
    ];
    for (const body of invalid) {
      const response = await call(server, cookie, "/api/scheduled-tasks", "POST", body);
      assert.equal(response.status, 422, JSON.stringify(body));
      assert.equal(response.json.error.code, "SCHEDULE_INVALID", JSON.stringify(body));
    }

    assert.equal(
      (await call(server, cookie, "/api/scheduled-tasks/missing", "PATCH", { name: "x" })).status,
      404,
    );
    assert.equal((await call(server, cookie, "/api/scheduled-tasks/missing", "DELETE")).status, 404);
    assert.equal(
      (await call(server, cookie, "/api/scheduled-tasks/missing/run", "POST")).status,
      404,
    );
    assert.equal((await call(server, cookie, "/api/scheduled-tasks", "PUT")).status, 405);
    assert.equal((await call(server, cookie, "/api/scheduled-tasks/bots", "POST")).status, 405);

    const bots = await call(server, cookie, "/api/scheduled-tasks/bots");
    assert.equal(bots.status, 200);
    assert.ok(Array.isArray(bots.json));
    const list = await call(server, cookie, "/api/scheduled-tasks");
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.json.tasks.filter(
        (task: { name: string }) => task.name !== "巡视" && task.name !== "记忆维护",
      ),
      [],
    );
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
