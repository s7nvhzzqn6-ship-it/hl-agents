import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { FactStore, startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { McpServerConfig } from "@hl/harness";
import type { TaskView } from "@hl/protocol";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 6,
    maxToolCalls: 6,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
  options: { allowBash?: boolean; mcpServers?: McpServerConfig[] } = {},
): Promise<RunningWebServer> {
  return await startWebServer({
    config: {
      ...config(workspace),
      ...(options.mcpServers ? { mcp: { servers: options.mcpServers } } : {}),
    },
    provider,
    allowBash: options.allowBash ?? false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    port: 0,
  });
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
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
    kind: "main",
    roleId: "principal",
    status: "active",
  });
  await writeBot(botsDir, "health", {
    schemaVersion: 1,
    id: "health",
    name: "健康助手",
    kind: "sub",
    parentId: "main",
    roleId: "specialist",
    purpose: "预约、体检与用药提醒",
    status: "active",
    specialist: {
      domain: "health",
      capabilities: ["预约挂号", "体检安排"],
      tools: [],
      memoryScope: {
        readKeys: ["user.health"],
        writeKeys: ["user.health"],
        privateNotes: true,
      },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    },
  });
  await writeBot(botsDir, "calendar", {
    schemaVersion: 1,
    id: "calendar",
    name: "日程助手",
    kind: "sub",
    parentId: "main",
    roleId: "specialist",
    purpose: "日程与会议安排",
    status: "active",
    specialist: {
      domain: "calendar",
      capabilities: ["日程安排", "会议冲突检查"],
      tools: [],
      memoryScope: {
        readKeys: ["user.calendar"],
        writeKeys: ["user.calendar"],
        privateNotes: true,
      },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    },
  });
}

function taskAssign(input: Record<string, unknown> = {}): ProviderEvent[] {
  return [
    {
      type: "tool_call",
      call: {
        id: "call_assign",
        name: "task_assign",
        arguments: JSON.stringify({
          assigneeId: "health",
          domain: "health",
          goal: "预约下周三上午的体检",
          acceptance: ["预约成功", "时间与院区确认"],
          materials: [
            { kind: "text", label: "用户偏好", content: "工作日上午，A 院区" },
          ],
          constraints: ["不要改约其他时间"],
          doNot: [],
          ...input,
        }),
      },
    },
    { type: "done", stopReason: "tool_use" },
  ];
}

function extractTaskId(request: CompletionRequest): string {
  for (const message of request.messages) {
    if (typeof message.content !== "string") continue;
    const match = /"taskId":\s*"(task-[^"]+)"/.exec(message.content);
    if (match?.[1]) return match[1];
  }
  throw new Error("taskId not found in request");
}

class TaskProvider implements Provider {
  readonly id = "task";
  readonly prompts: string[] = [];
  private readonly main: Array<(request: CompletionRequest) => ProviderEvent[]>;
  private readonly specialist: Array<(request: CompletionRequest) => ProviderEvent[]>;
  private readonly onSystem?: (system: string) => void;

  constructor(
    main: Array<(request: CompletionRequest) => ProviderEvent[]>,
    specialist: Array<(request: CompletionRequest) => ProviderEvent[]>,
    options: { onSystem?: (system: string) => void } = {},
  ) {
    this.main = [...main];
    this.specialist = [...specialist];
    this.onSystem = options.onSystem;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    const fullPrompt = request.messages.map((message) => message.content).join("\n");
    this.prompts.push(fullPrompt);
    this.onSystem?.(fullPrompt);
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const prompt = String(lastUser?.content ?? "");
    // 异步事件触发的内部 Turn 不消耗脚本化的用户 Turn。
    if (
      prompt.includes("[ASYNC_EVENT]") ||
      prompt.includes("后台任务结果已回填") ||
      prompt.includes("收到专助手的协作请求")
    ) {
      yield { type: "text", delta: "已收到异步事件" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const queue = system.includes("## 专助手职责") ? this.specialist : this.main;
    const script = queue.shift();
    if (!script) throw new Error("TaskProvider: no scripted turn left");
    for (const event of script(request)) yield event;
  }
}

async function waitForMainTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  count = 1,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as {
      turns: Array<{
        status: string;
        user: { content: string };
        assistant?: { content: string };
      }>;
      activeTurn: unknown;
    };
    const last = snapshot.turns[snapshot.turns.length - 1];
    if (snapshot.turns.length >= count && last && last.status !== "running") {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("main turn did not finish");
}

async function waitForTaskDetailStatus(
  server: RunningWebServer,
  headers: Record<string, string>,
  taskId: string,
  status: string,
): Promise<TaskView> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/tasks/" + taskId, { headers });
    assert.equal(response.status, 200);
    const task = (await response.json()) as TaskView;
    if (task.status === status) return task;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("task " + taskId + " did not reach " + status);
}

async function waitForMainReply(
  server: RunningWebServer,
  headers: Record<string, string>,
  pattern: RegExp,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as {
      turns: Array<{ assistant?: { content?: string } }>;
    };
    if (snapshot.turns.some((turn) => pattern.test(turn.assistant?.content ?? ""))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("main reply did not match " + pattern.toString());
}

async function waitForTaskStatus(
  server: RunningWebServer,
  headers: Record<string, string>,
  status: string,
): Promise<TaskView[]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/tasks", { headers });
    assert.equal(response.status, 200);
    const tasks = (await response.json()) as TaskView[];
    if (tasks.some((task) => task.status === status)) return tasks;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("task did not reach " + status);
}

async function startTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  input: string,
  clientTurnId: string,
): Promise<Response> {
  return await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ input, clientTurnId }),
  });
}

test("tasks: coordinator assigns, specialist reports and user sees one reply", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign(),
        () => [
          { type: "text", delta: "已安排：下周三上午 A 院区，体检前一晚 22 点后禁食。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => {
          const taskId = extractTaskId(request);
          return [
            {
              type: "tool_call",
              call: {
                id: "call_report",
                name: "task_report",
                arguments: JSON.stringify({
                  taskId,
                  status: "succeeded",
                  summary: "已预约 A 院区周三上午 9 点",
                  deliverables: [
                    { kind: "text", label: "预约信息", content: "A 院区 周三 09:00" },
                  ],
                  caveats: ["体检前一晚 22 点后禁食"],
                }),
              },
            },
            { type: "done", stopReason: "tool_use" },
          ];
        },
        () => [
          { type: "text", delta: "任务已完成，预约凭证已提交。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const response = await startTurn(server, headers, "帮我约下周三上午的体检", "ct-task-1");
    assert.equal(response.status, 202);

    const snapshot = await waitForMainTurn(server, headers);
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /禁食/);

    const tasksResponse = await fetch(server.url + "/api/tasks", { headers });
    assert.equal(tasksResponse.status, 200);
    const tasks = (await tasksResponse.json()) as TaskView[];
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    assert.equal(task.assigneeId, "health");
    assert.equal(task.domain, "health");
    assert.equal(task.status, "succeeded");
    assert.equal(
      tasks.some((item) => item.assigneeId === "calendar"),
      false,
      "health task must not be routed to the calendar specialist",
    );
    assert.equal(task.result?.summary, "已预约 A 院区周三上午 9 点");
    assert.deepEqual(task.result?.caveats, ["体检前一晚 22 点后禁食"]);
    assert.equal(task.attempts.length, 1);
    assert.equal(task.attempts[0]?.status, "done");

    const detail = (await (
      await fetch(server.url + "/api/tasks/" + task.taskId, { headers })
    ).json()) as TaskView;
    assert.equal(detail.taskId, task.taskId);
    assert.equal(detail.result?.summary, task.result?.summary);

    // 专助手不出现在用户 Bot 列表，也不能被直接对话
    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      kind: string;
    }>;
    assert.deepEqual(bots.map((bot) => bot.id), ["main"]);

    const mainTools = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.ok(mainTools.availableTools.some((tool) => tool.name === "task_assign"));
    const healthTools = (await (
      await fetch(server.url + "/api/bots/health/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    const healthNames = healthTools.availableTools.map((tool) => tool.name);
    assert.ok(healthNames.includes("task_report"));
    assert.ok(!healthNames.includes("bot_delegate"));

    const direct = await fetch(server.url + "/api/bots/health/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "你好", clientTurnId: "ct-direct" }),
    });
    assert.equal(direct.status, 403);
    const directBody = (await direct.json()) as { error?: { code?: string } };
    assert.equal(directBody.error?.code, "BOT_NOT_USER_FACING");

    // 专助手 Turn 是 internal；任务回填与主 Bot 回复是异步的，等它落盘再断言。
    let health: { turns: Array<{ internal?: boolean; user: { content: string } }> } | null = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      health = (await (
        await fetch(server.url + "/api/bots/health/conversation", { headers })
      ).json()) as { turns: Array<{ internal?: boolean; user: { content: string } }> };
      if (health.turns.length >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(health, "health conversation should be readable");
    assert.equal(health.turns.length, 1);
    assert.equal(health.turns[0]?.internal, true);
    assert.match(health.turns[0]?.user.content ?? "", /TaskBrief JSON/);

    const inbox = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      entries: Array<{ botId: string }>;
    };
    assert.equal(inbox.entries.length, 1);
    assert.equal(inbox.entries[0]?.botId, "main");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: needs_user resumes the same task with a new attempt", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign(),
        () => [
          { type: "text", delta: "需要你选择 A 院区还是 B 院区。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_resume",
              name: "task_resume",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                userDecision: "选 A 院区",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已按 A 院区预约。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_wait",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "needs_user",
                summary: "两个院区都能约，需要用户选择",
                userDecisionsNeeded: ["选 A 院区还是 B 院区"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "等待用户选择院区。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_done",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "已按用户选择预约 A 院区",
                caveats: ["体检前一晚 22 点后禁食"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已按 A 院区完成预约。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "帮我约下周三上午的体检", "ct-resume-1")).status, 202);
    const first = await waitForMainTurn(server, headers, 1);
    assert.match(
      first.turns[0]?.assistant?.content ?? "",
      /A 院区还是 B 院区/,
      "main must relay the decision to the user instead of guessing",
    );

    const waiting = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0]?.status, "needs_user");
    assert.equal(waiting[0]?.result?.status, "needs_user");
    assert.deepEqual(waiting[0]?.result?.userDecisionsNeeded, ["选 A 院区还是 B 院区"]);
    const taskId = waiting[0]!.taskId;

    assert.equal((await startTurn(server, headers, "选 A 院区，周三上午", "ct-resume-2")).status, 202);
    await waitForMainReply(server, headers, /已按 A 院区预约/);

    const resumed = await waitForTaskDetailStatus(server, headers, taskId, "succeeded");
    assert.equal(resumed.taskId, taskId);
    assert.equal(resumed.status, "succeeded");
    assert.equal(resumed.attempts.length, 2);
    assert.equal(resumed.attempts[0]?.status, "done");
    assert.equal(resumed.attempts[1]?.status, "done");
    assert.equal(resumed.result?.summary, "已按用户选择预约 A 院区");
    assert.deepEqual(resumed.result?.caveats, ["体检前一晚 22 点后禁食"]);
    assert.ok(
      resumed.brief.materials.some(
        (item) => item.label === "用户决定" && item.content === "选 A 院区",
      ),
      "user decision should be appended to the brief",
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: task_followup appends a note and resumes the same task", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "安排体检时间" }),
        () => [
          { type: "text", delta: "需要你确认上午还是下午。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_followup",
              name: "task_followup",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                userNote: "选上午",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已按上午安排。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_followup_wait",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "needs_user",
                summary: "需要用户确认时段",
                userDecisionsNeeded: ["上午还是下午"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "等待用户确认时段。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_followup_done",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "已安排上午",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已按上午完成安排。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "安排体检时间", "ct-followup-1")).status, 202);
    await waitForMainTurn(server, headers, 1);
    const first = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    const taskId = first[0]!.taskId;
    assert.equal(first[0]?.status, "needs_user");

    assert.equal((await startTurn(server, headers, "选上午", "ct-followup-2")).status, 202);
    await waitForMainTurn(server, headers, 2);
    const resumed = await waitForTaskDetailStatus(server, headers, taskId, "succeeded");
    assert.equal(resumed.status, "succeeded");
    assert.equal(resumed.attempts.length, 2);
    assert.ok(
      resumed.brief.materials.some(
        (item) => item.label === "用户决定" && item.content === "选上午",
      ),
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: switching domain cancels the old task and records followUpOf", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "预约体检" }),
        () => [
          { type: "text", delta: "健康助手需要你选择体检院区。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_switch",
              name: "task_switch",
              arguments: JSON.stringify({
                fromTaskId: extractTaskId(request),
                assigneeId: "calendar",
                domain: "calendar",
                goal: "把体检安排进日程",
                acceptance: ["日程已创建"],
                materials: [
                  { kind: "text", label: "用户说明", content: "改由日程助手处理" },
                ],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已交给日程助手，周三 9 点已有安排。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_health_wait",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "needs_user",
                summary: "需要用户选择院区",
                userDecisionsNeeded: ["选哪个院区"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "等待用户选择院区。" },
          { type: "done", stopReason: "end" },
        ],
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_calendar_done",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "日程已创建",
                caveats: ["周三 9 点与周会冲突"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "日程已创建，存在一次时间冲突。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "帮我预约体检", "ct-switch-1")).status, 202);
    await waitForMainTurn(server, headers, 1);
    const before = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    assert.equal(before.length, 1);
    assert.equal(before[0]?.status, "needs_user");
    const oldTaskId = before[0]!.taskId;

    assert.equal(
      (await startTurn(server, headers, "这事改由日程助手安排", "ct-switch-2")).status,
      202,
    );
    await waitForMainReply(server, headers, /日程/);

    const after = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    assert.equal(after.length, 2);
    const oldTask = after.find((item) => item.taskId === oldTaskId);
    const nextTask = after.find((item) => item.taskId !== oldTaskId);
    assert.equal(oldTask?.status, "cancelled");
    assert.equal(nextTask?.assigneeId, "calendar");
    assert.equal(nextTask?.domain, "calendar");
    assert.equal(nextTask?.status, "succeeded");
    assert.equal(nextTask?.brief.followUpOf, oldTaskId);
    assert.deepEqual(nextTask?.result?.caveats, ["周三 9 点与周会冲突"]);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: specialist reads only scoped facts and drops out-of-scope proposals", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const seed = new FactStore(botsDir);
    await seed.record("health", {
      key: "user.health.allergy",
      body: "青霉素过敏",
      source: "user_explicit",
      evidenceIds: ["seed"],
    });
    await seed.record("health", {
      key: "user.calendar.meeting",
      body: "周三有周会",
      source: "user_explicit",
      evidenceIds: ["seed"],
    });
    await seed.record("main", {
      key: "user.health.allergy",
      body: "磺胺过敏",
      source: "user_explicit",
      evidenceIds: ["seed"],
    });

    const systems: string[] = [];
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "核对用药禁忌" }),
        () => [
          { type: "text", delta: "已完成核对。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_scope_report",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "已核对用药禁忌",
                factsToRemember: [
                  {
                    key: "user.health.allergy",
                    value: "青霉素过敏",
                    evidence: "用户明确说过",
                    confidence: "high",
                  },
                  {
                    key: "user.health.blood_type",
                    value: "A 型",
                    evidence: "用户明确说过",
                    confidence: "high",
                  },
                  {
                    key: "user.calendar.meeting",
                    value: "周三有周会",
                    evidence: "越权尝试",
                    confidence: "medium",
                  },
                ],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "核对完成。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      { onSystem: (system) => systems.push(system) },
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "核对用药禁忌", "ct-scope-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const specialistSystem = systems.find((system) => system.includes("## 专助手职责"));
    assert.ok(specialistSystem, "specialist system prompt should be captured");
    assert.match(specialistSystem ?? "", /user\.health\.allergy/);
    // 主助手的共享事实覆盖同键私有值，仍只在 readKeys 范围内可见
    assert.match(specialistSystem ?? "", /磺胺过敏/);
    assert.doesNotMatch(specialistSystem ?? "", /青霉素过敏/);
    assert.doesNotMatch(specialistSystem ?? "", /user\.calendar\.meeting/);
    assert.doesNotMatch(specialistSystem ?? "", /周三有周会/);

    const tasks = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    assert.equal(tasks.length, 1);
    assert.deepEqual(
      tasks[0]?.result?.factsToRemember?.map((fact) => fact.key),
      ["user.health.allergy", "user.health.blood_type"],
    );
    assert.ok(
      tasks[0]?.result?.caveats.some((item) => item.includes("memoryScope.writeKeys")),
      "out-of-scope fact should be dropped with a caveat",
    );

    const queuedResponse = await fetch(server.url + "/api/fact-proposals", { headers });
    assert.equal(queuedResponse.status, 200);
    const queued = (await queuedResponse.json()) as {
      proposals: Array<{ id: string; key: string; status: string }>;
      pendingCount: number;
    };
    assert.equal(queued.pendingCount, 2);
    assert.equal(queued.proposals.length, 2);
    assert.ok(queued.proposals.every((proposal) => proposal.status === "pending"));
    const allergy = queued.proposals.find((proposal) => proposal.key === "user.health.allergy");
    const blood = queued.proposals.find((proposal) => proposal.key === "user.health.blood_type");
    assert.ok(allergy && blood);

    // 与主助手已有事实冲突：默认拒绝覆盖，显式 replace 后才接受
    const conflict = await fetch(
      server.url + "/api/fact-proposals/" + allergy.id + "/accept",
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    assert.equal(conflict.status, 409);
    assert.equal(
      ((await conflict.json()) as { error?: { code?: string } }).error?.code,
      "FACT_CONFLICT",
    );

    const accepted = await fetch(
      server.url + "/api/fact-proposals/" + allergy.id + "/accept",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ replace: true, note: "用户复核后采用新值" }),
      },
    );
    assert.equal(accepted.status, 200);
    const acceptedBody = (await accepted.json()) as {
      status: string;
      factId?: string;
      reviewNote?: string;
    };
    assert.equal(acceptedBody.status, "accepted");
    assert.ok(acceptedBody.factId);

    const rejected = await fetch(
      server.url + "/api/fact-proposals/" + blood.id + "/reject",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ note: "证据不足" }),
      },
    );
    assert.equal(rejected.status, 200);
    assert.equal(((await rejected.json()) as { status: string }).status, "rejected");

    const mainFacts = (await (
      await fetch(server.url + "/api/bots/main/memory/facts", { headers })
    ).json()) as { facts: Array<{ key: string; body: string; status: string }> };
    const activeAllergy = mainFacts.facts.find(
      (fact) => fact.key === "user.health.allergy" && fact.status === "active",
    );
    assert.equal(activeAllergy?.body, "青霉素过敏");
    assert.equal(
      mainFacts.facts.some(
        (fact) => fact.key === "user.health.blood_type" && fact.status === "active",
      ),
      false,
      "rejected proposal must not be written as a fact",
    );

    const afterReview = (await (
      await fetch(server.url + "/api/fact-proposals?status=pending", { headers })
    ).json()) as { proposals: unknown[]; pendingCount: number };
    assert.equal(afterReview.pendingCount, 0);
    assert.equal(afterReview.proposals.length, 0);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: specialist reads accepted shared facts within its scope", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const seed = new FactStore(botsDir);
    await seed.record("health", {
      key: "user.health.allergy",
      body: "青霉素过敏",
      source: "user_explicit",
      evidenceIds: ["seed-health"],
    });
    await seed.record("main", {
      key: "user.health.allergy",
      body: "磺胺过敏",
      source: "inferred",
      evidenceIds: ["task-shared"],
    });
    await seed.record("main", {
      key: "user.health.insurance",
      body: "市医保",
      source: "inferred",
      evidenceIds: ["task-shared"],
    });
    await seed.record("main", {
      key: "user.calendar.meeting",
      body: "周三有周会",
      source: "user_explicit",
      evidenceIds: ["seed-main"],
    });

    const systems: string[] = [];
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "核对用药与医保" }),
        () => [
          { type: "text", delta: "已完成核对。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_shared_report",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "已核对用药与医保",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "核对完成。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      { onSystem: (system) => systems.push(system) },
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "核对用药与医保", "ct-shared-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const specialistSystem = systems.find((system) => system.includes("## 专助手职责"));
    assert.ok(specialistSystem, "specialist system prompt should be captured");
    // 共享事实覆盖同键私有事实，且只注入 readKeys 范围内的键
    assert.match(specialistSystem ?? "", /user\.health\.allergy/);
    assert.match(specialistSystem ?? "", /磺胺过敏/);
    assert.doesNotMatch(specialistSystem ?? "", /青霉素过敏/);
    assert.match(specialistSystem ?? "", /user\.health\.insurance/);
    assert.match(specialistSystem ?? "", /市医保/);
    assert.doesNotMatch(specialistSystem ?? "", /user\.calendar\.meeting/);
    assert.doesNotMatch(specialistSystem ?? "", /周三有周会/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: specialist writes private notes but credentials are rejected", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "整理就诊手顺" }),
        () => [
          { type: "text", delta: "已完成。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_note_ok",
              name: "note_write",
              arguments: JSON.stringify({ name: "playbook.md", content: "先确认院区" }),
            },
          },
          {
            type: "tool_call",
            call: {
              id: "call_note_secret",
              name: "note_write",
              arguments: JSON.stringify({ name: "secret.md", content: "密码：hunter2" }),
            },
          },
          {
            type: "tool_call",
            call: {
              id: "call_note_report",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "手顺已整理",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "手顺已整理。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "整理就诊手顺", "ct-note-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    assert.equal(
      await readFile(path.join(botsDir, "health", "notes", "playbook.md"), "utf8"),
      "先确认院区",
    );
    await assert.rejects(
      () => readFile(path.join(botsDir, "health", "notes", "secret.md"), "utf8"),
      /ENOENT/,
      "secret note must not be written",
    );

    const healthTools = (await (
      await fetch(server.url + "/api/bots/health/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.ok(healthTools.availableTools.some((tool) => tool.name === "note_write"));
    const mainTools = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.equal(mainTools.availableTools.some((tool) => tool.name === "note_write"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault: API stores references and never returns the secret", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new TaskProvider([], []));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "hunter2",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    const item = (await created.json()) as {
      id: string;
      ref: string;
      label: string;
      secret?: string;
    };
    assert.match(item.ref, /^vault:\/\//);
    assert.equal(item.label, "医院账号");
    assert.equal("secret" in item, false);

    const listed = (await (
      await fetch(server.url + "/api/vault", { headers })
    ).json()) as { items: Array<{ ref: string }> };
    assert.equal(listed.items.length, 1);
    assert.equal(JSON.stringify(listed).includes("hunter2"), false);

    const files = await readdir(path.join(dataDir, "vault", "items"));
    for (const file of files) {
      const raw = await readFile(path.join(dataDir, "vault", "items", file), "utf8");
      assert.equal(raw.includes("hunter2"), false);
    }

    const removed = await fetch(server.url + "/api/vault/" + item.id, {
      method: "DELETE",
      headers,
    });
    assert.equal(removed.status, 200);
    const empty = (await (
      await fetch(server.url + "/api/vault", { headers })
    ).json()) as { items: unknown[] };
    assert.equal(empty.items.length, 0);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: tool resolves within task materials and redacts the secret", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () =>
          taskAssign({
            goal: "使用医院账号完成登录",
            materials: [
              { kind: "record_ref", label: "医院账号", ref: vaultRef },
            ],
          }),
        () => [
          { type: "text", delta: "已完成登录。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_vault_bash",
              name: "bash",
              arguments: JSON.stringify({
                command: "printf '%s' \"$HL_TOKEN\"",
                vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
              }),
            },
          },
          {
            type: "tool_call",
            call: {
              id: "call_vault_report",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "已使用医院账号完成登录",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "登录完成。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal((await startTurn(server, headers, "登录医院账号", "ct-vault-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const tasks = await waitForTaskStatus(server, headers, "succeeded");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.status, "succeeded");

    const health = (await (
      await fetch(server.url + "/api/bots/health/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; preview?: string }>;
      }>;
    };
    let settledHealth = health;
    for (let attempt = 0; attempt < 100 && settledHealth.turns.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settledHealth = (await (
        await fetch(server.url + "/api/bots/health/conversation", { headers })
      ).json()) as typeof health;
    }
    const bashTool = settledHealth.turns[0]?.tools.find((tool) => tool.name === "bash");
    assert.ok(bashTool);
    assert.match(bashTool.preview ?? "", /\[REDACTED\]/);
    assert.doesNotMatch(bashTool.preview ?? "", /s3cr3t-token/);

    const taskFile = await readFile(
      path.join(dataDir, "tasks", tasks[0]!.taskId + ".json"),
      "utf8",
    );
    assert.equal(taskFile.includes("s3cr3t-token"), false);
    const healthLog = await readFile(
      path.join(dataDir, "bots", "health", "conversation.json"),
      "utf8",
    );
    assert.equal(healthLog.includes("s3cr3t-token"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: main bot cannot use a credential owned by a specialist", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_forbidden_bash",
              name: "bash",
              arguments: JSON.stringify({
                command: "printf '%s' \"$HL_TOKEN\"",
                vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "无法使用该凭证。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal((await startTurn(server, headers, "试着使用医院账号", "ct-vault-2")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const bashTool = main.turns[0]?.tools.find((tool) => tool.name === "bash");
    assert.equal(bashTool?.state, "error");
    assert.equal(bashTool?.errorCode, "VAULT_FORBIDDEN");
    assert.doesNotMatch(bashTool?.preview ?? "", /s3cr3t-token/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: HTTP tool denies a credential owned by a specialist", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_http_forbidden",
              name: "http_request",
              arguments: JSON.stringify({
                url: "https://api.example.com/me",
                vaultRefs: [
                  {
                    ref: vaultRef,
                    header: "Authorization",
                    prefix: "Bearer ",
                  },
                ],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "无法使用该凭证发起请求。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal((await startTurn(server, headers, "请求医院接口", "ct-http-vault")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const httpTool = main.turns[0]?.tools.find((tool) => tool.name === "http_request");
    assert.equal(httpTool?.state, "error");
    assert.equal(httpTool?.errorCode, "VAULT_FORBIDDEN");
    assert.doesNotMatch(httpTool?.preview ?? "", /s3cr3t-token/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("mcp: main bot calls an MCP tool with vault refs", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  const fixture = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "fixtures",
    "mcp-echo-server.mjs",
  );
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_mcp_echo",
              name: "mcp.echo.echo",
              arguments: JSON.stringify({
                text: "hi",
                vaultRefs: [{ ref: vaultRef, arg: "apiKey" }],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "MCP 调用完成。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider, {
      mcpServers: [
        {
          name: "echo",
          command: process.execPath,
          args: [fixture],
          timeoutMs: 5_000,
        },
      ],
    });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Echo 凭证", secret: "s3cr3t-token" }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    const settings = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.ok(settings.availableTools.some((tool) => tool.name === "mcp.echo.echo"));

    assert.equal((await startTurn(server, headers, "调用 echo 工具", "ct-mcp-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; preview?: string }>;
      }>;
    };
    const mcpTool = main.turns[0]?.tools.find((tool) => tool.name === "mcp.echo.echo");
    assert.equal(mcpTool?.state, "done");
    assert.match(mcpTool?.preview ?? "", /\[REDACTED\]/);
    assert.match(mcpTool?.preview ?? "", /"text":"hi"/);
    assert.doesNotMatch(mcpTool?.preview ?? "", /s3cr3t-token/);

    const mainLog = await readFile(
      path.join(dataDir, "bots", "main", "conversation.json"),
      "utf8",
    );
    assert.equal(mainLog.includes("s3cr3t-token"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: host allowlist blocks non-allowlisted HTTP hosts and bash", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_allow_http",
              name: "http_request",
              arguments: JSON.stringify({
                url: "https://evil.example.com/me",
                vaultRefs: [
                  { ref: vaultRef, header: "Authorization", prefix: "Bearer " },
                ],
              }),
            },
          },
          {
            type: "tool_call",
            call: {
              id: "call_allow_bash",
              name: "bash",
              arguments: JSON.stringify({
                command: "printf ok",
                vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "凭证被域名限制拦下了。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院 API",
        secret: "s3cr3t-token",
        allowedHosts: ["hospital.example", "*.hospital.example"],
      }),
    });
    assert.equal(created.status, 201);
    const item = (await created.json()) as { ref: string; allowedHosts?: string[] };
    vaultRef = item.ref;
    assert.deepEqual(item.allowedHosts, ["hospital.example", "*.hospital.example"]);

    assert.equal((await startTurn(server, headers, "调用医院接口", "ct-allow-1")).status, 202);
    await waitForMainTurn(server, headers, 1);

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const tools = main.turns[0]?.tools ?? [];
    const httpTool = tools.find((tool) => tool.name === "http_request");
    const bashTool = tools.find((tool) => tool.name === "bash");
    assert.equal(httpTool?.state, "error");
    assert.equal(httpTool?.errorCode, "VAULT_HOST_FORBIDDEN");
    assert.equal(bashTool?.state, "error");
    assert.equal(bashTool?.errorCode, "VAULT_HOST_FORBIDDEN");
    assert.doesNotMatch(
      JSON.stringify(main.turns[0]?.tools ?? []),
      /s3cr3t-token/,
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("tasks: missing task_report is synthesized with a caveat", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const provider = new TaskProvider(
      [
        () => taskAssign({ goal: "整理体检注意事项" }),
        () => [
          { type: "text", delta: "已整理，稍后发你。" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [
        () => [
          { type: "text", delta: "已整理体检注意事项。" },
          { type: "done", stopReason: "end" },
        ],
      ],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "整理体检注意事项", "ct-task-2")).status, 202);
    await waitForMainTurn(server, headers);

    const tasks = (await (
      await fetch(server.url + "/api/tasks", { headers })
    ).json()) as TaskView[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.status, "succeeded");
    assert.equal(tasks[0]?.result?.summary, "已整理体检注意事项。");
    assert.ok(
      tasks[0]?.result?.caveats.some((item) => item.includes("未按契约回报")),
      "synthesized result should carry a caveat",
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

class AsyncDispatchProvider implements Provider {
  readonly id = "async-dispatch";
  readonly prompts: string[] = [];
  private mainStep = 0;
  private specialistStep = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.prompts.push(request.messages.map((message) => message.content).join("\n"));
    const system = String(request.messages.find((message) => message.role === "system")?.content ?? "");
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const prompt = String(lastUser?.content ?? "");
    if (
      prompt.includes("[ASYNC_EVENT]") ||
      prompt.includes("后台任务结果已回填") ||
      prompt.includes("收到专助手的协作请求")
    ) {
      yield { type: "text", delta: "已收到异步事件" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("## 专助手职责")) {
      if (this.specialistStep++ === 0) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const taskId = extractTaskId(request);
        yield {
          type: "tool_call",
          call: {
            id: "call-report",
            name: "task_report",
            arguments: JSON.stringify({
              taskId,
              status: "succeeded",
              summary: "异步结果已产出",
              deliverables: [{ kind: "text", label: "结论", content: "ok" }],
              caveats: ["需要空腹"],
              userDecisionsNeeded: ["确认院区"],
            }),
          },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "专助手完成" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (this.mainStep++ === 0) {
      for (const event of taskAssign()) yield event;
      return;
    }
    yield { type: "text", delta: "我先处理别的" };
    yield { type: "done", stopReason: "end" };
  }
}

test("tasks: dispatch is asynchronous and does not block the main conversation", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-async-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(path.join(dataDir, "bots-registry"));
    const provider = new AsyncDispatchProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "帮我预约体检", "ct-async-1")).status, 202);
    const snapshot = await waitForMainTurn(server, headers, 1);
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /我先处理别的/);

    const running = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as TaskView[];
    assert.ok(running.length >= 1);
    assert.notEqual(running[0]?.status, "succeeded", "worker should still be running");

    const tasks = await waitForTaskStatus(server, headers, "succeeded");
    assert.equal(tasks[0]?.result?.summary, "异步结果已产出");
    // 主 Bot 不自动开新 Turn；下一次用户对话会带上异步结果。
    assert.equal((await startTurn(server, headers, "结果收到了吗", "ct-async-2")).status, 202);
    let note = "";
    for (let attempt = 0; attempt < 200; attempt += 1) {
      note = provider.prompts.find((prompt) => prompt.includes("[后台任务结果]")) ?? "";
      if (note) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(note, "compact result note should be injected into the main bot");
    assert.match(note!, /异步结果已产出/);
    assert.match(note!, /需要空腹/);
    assert.match(note!, /确认院区/);

    const mainSettings = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    const mainTools = mainSettings.availableTools.map((tool) => tool.name);
    assert.equal(mainTools.includes("bot_delegate"), false);
    for (const name of ["task_specialists", "task_list", "task_detail", "task_assign"]) {
      assert.ok(mainTools.includes(name), name + " should be available to the router");
    }
    const healthSettings = (await (
      await fetch(server.url + "/api/bots/health/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    const healthTools = healthSettings.availableTools.map((tool) => tool.name);
    assert.ok(healthTools.includes("ask_coordinator"));
    assert.ok(healthTools.includes("task_report"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

class CoordinationProvider implements Provider {
  readonly id = "coordination";
  readonly prompts: string[] = [];
  private mainStep = 0;
  private specialistStep = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.prompts.push(request.messages.map((message) => message.content).join("\n"));
    const system = String(request.messages.find((message) => message.role === "system")?.content ?? "");
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const prompt = String(lastUser?.content ?? "");
    if (
      prompt.includes("[后台任务结果]") ||
      prompt.includes("后台任务结果已回填")
    ) {
      yield { type: "text", delta: "已转告结果" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (
      prompt.includes("[协作请求]") ||
      prompt.includes("收到专助手的协作请求") ||
      prompt.includes("[ASYNC_EVENT]")
    ) {
      yield { type: "text", delta: "已收到协作请求" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("## 专助手职责")) {
      if (this.specialistStep++ === 0) {
        yield {
          type: "tool_call",
          call: {
            id: "call-coord",
            name: "ask_coordinator",
            arguments: JSON.stringify({
              neededDomain: "calendar",
              reason: "需要检查日程冲突",
              goal: "确认周三是否有空",
              materials: [],
              constraints: [],
              doNot: [],
            }),
          },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      const taskId = extractTaskId(request);
      yield {
        type: "tool_call",
        call: {
          id: "call-report",
          name: "task_report",
          arguments: JSON.stringify({
            taskId,
            status: "succeeded",
            summary: "周三可以安排",
            caveats: ["避开周会"],
          }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    if (this.mainStep++ === 0) {
      for (const event of taskAssign()) yield event;
      return;
    }
    yield { type: "text", delta: "已安排健康助手" };
    yield { type: "done", stopReason: "end" };
  }
}

test("tasks: specialist can ask the coordinator for another specialist", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-coordination-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(path.join(dataDir, "bots-registry"));
    const provider = new CoordinationProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal((await startTurn(server, headers, "帮我安排体检", "ct-coord-1")).status, 202);
    let tasks: TaskView[] = [];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as TaskView[];
      if (tasks.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(tasks.length, 2, "coordination should create a second task");
    for (let attempt = 0; attempt < 200; attempt += 1) {
      tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as TaskView[];
      if (tasks.filter((task) => task.status === "succeeded").length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(tasks.filter((task) => task.status === "succeeded").length, 2);
    assert.ok(tasks.some((task) => task.assigneeId === "health"));
    assert.ok(tasks.some((task) => task.assigneeId === "calendar"));

    // 异步事件进入会话；下一轮用户对话会带上它们。任务状态先落库，回填略晚，
    // 因此多轮对话直到两个事件都出现在模型输入里。
    let note = "";
    let resultNote = "";
    for (let round = 0; round < 10; round += 1) {
      await startTurn(server, headers, "协作进展如何 " + round, "ct-coord-follow-" + round);
      for (let attempt = 0; attempt < 40; attempt += 1) {
        note = provider.prompts.find((prompt) => prompt.includes("[协作请求]")) ?? "";
        resultNote = provider.prompts.find((prompt) => prompt.includes("[后台任务结果]")) ?? "";
        if (note && resultNote) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (note && resultNote) break;
    }
    assert.ok(note, "coordination request should be injected into the main bot");
    assert.match(note, /需要领域：calendar/);
    assert.match(note, /确认周三是否有空/);
    assert.ok(resultNote, "second specialist result should be delivered back to the main bot");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("worker bot: 可对话、可接主 Bot 任务，并由自己汇总回报", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-worker-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    await writeBot(botsDir, "dev", {
      schemaVersion: 1,
      id: "dev",
      name: "开发",
      kind: "main",
      roleId: "principal",
      purpose: "编码与调试",
      status: "active",
    });

    const provider = new TaskProvider(
      [
        () => taskAssign({ assigneeId: "开发", domain: "dev", goal: "写一个 greet 函数" }),
        (request) => [
          {
            type: "tool_call",
            call: {
              id: "call_worker_report",
              name: "task_report",
              arguments: JSON.stringify({
                taskId: extractTaskId(request),
                status: "succeeded",
                summary: "greet 函数已完成",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    // 工作 Bot 对用户可见，且具备回报任务的工具
    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      alias?: string;
    }>;
    assert.ok(bots.some((bot) => bot.id === "dev" && bot.alias === "worker"));
    const devSettings = (await (
      await fetch(server.url + "/api/bots/dev/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    const names = devSettings.availableTools.map((tool) => tool.name);
    assert.ok(names.includes("task_report"));
    assert.ok(names.includes("ask_coordinator"));
    assert.ok(names.includes("code_task") === false);

    assert.equal((await startTurn(server, headers, "派个活", "ct-worker-1")).status, 202);
    await waitForMainTurn(server, headers, 1);
    const tasks = await waitForTaskStatus(server, headers, "succeeded");
    assert.equal(tasks[0]?.assigneeId, "dev");

    // 工作 Bot 收到的任务提示词允许它和用户沟通（专助手则被禁止）
    const workerPrompt = provider.prompts.find((prompt) =>
      prompt.includes("## 主助手派发的任务"),
    );
    assert.ok(workerPrompt, "worker should receive the task brief");
    assert.match(workerPrompt, /## 工作助手职责/);
    assert.match(workerPrompt, /你可以直接和用户沟通/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("bot_delegate: 中文名能定位目标 Bot", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-name-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    const worker = (id: string, name: string, alias?: string) =>
      writeBot(botsDir, id, {
        schemaVersion: 1,
        id,
        name,
        ...(alias ? { alias } : {}),
        kind: "main",
        roleId: "principal",
        purpose: "工作 Bot",
        status: "active",
      });
    await worker("dev", "开发");
    await worker("bot", "测试", "tester");

    const provider = new TaskProvider(
      [
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_delegate_zh",
              name: "bot_delegate",
              arguments: JSON.stringify({ to: "测试", task: "跑一下测试" }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "收到任务" },
          { type: "done", stopReason: "end" },
        ],
        () => [
          { type: "text", delta: "继续" },
          { type: "done", stopReason: "end" },
        ],
      ],
      [],
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const started = await fetch(server.url + "/api/bots/dev/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "派活", clientTurnId: "ct-delegate-name" }),
    });
    assert.equal(started.status, 202);

    let targetTurns = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/bot/conversation", { headers })
      ).json()) as { turns: unknown[] };
      targetTurns = snap.turns.length;
      if (targetTurns > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(targetTurns > 0, "中文名「测试」应能定位到 bot");

    const delegated = provider.prompts.some((prompt) =>
      prompt.includes("跑一下测试"),
    );
    assert.ok(delegated, "任务内容应出现在目标 Bot 的输入里");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
