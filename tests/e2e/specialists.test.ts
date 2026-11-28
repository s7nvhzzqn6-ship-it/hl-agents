import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { SpecialistCreatePreview, SpecialistDetailView, SpecialistView } from "@hl/protocol";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 8,
    maxToolCalls: 8,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(workspace: string, provider: Provider): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider,
    allowBash: false,
    dataDir: path.join(workspace, "web"),
    botsDir: path.join(workspace, "web", "bots-registry"),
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

async function seedMain(botsDir: string): Promise<void> {
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    kind: "main",
    roleId: "principal",
    status: "active",
  });
}

async function seedSubs(botsDir: string): Promise<void> {
  await seedMain(botsDir);
  for (const [id, name] of [
    ["helper", "资料助手"],
    ["calendar", "日程助手"],
  ] as const) {
    await writeBot(botsDir, id, {
      schemaVersion: 1,
      id,
      name,
      kind: "sub",
      parentId: "main",
      roleId: "specialist",
      purpose: name,
      status: "active",
    });
  }
}

type Script = (request: CompletionRequest) => ProviderEvent[];

class ScriptProvider implements Provider {
  readonly id = "scripted";
  private readonly main: Script[];
  private readonly sub: Script[];

  constructor(main: Script[], sub: Script[] = []) {
    this.main = [...main];
    this.sub = [...sub];
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const queue = system.includes("## 子 Bot 职责") ? this.sub : this.main;
    const script = queue.shift();
    if (!script) throw new Error("ScriptProvider: no scripted turn left");
    for (const event of script(request)) yield event;
  }
}

async function startTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  input: string,
  clientTurnId: string,
): Promise<void> {
  const response = await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ input, clientTurnId }),
  });
  assert.equal(response.status, 202);
}

type Snapshot = {
  turns: Array<{
    status: string;
    assistant?: { content: string };
    taskIds?: string[];
    internal?: boolean;
    tools: Array<{ name: string; state: string; errorCode?: string }>;
  }>;
};

async function waitForTurns(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
): Promise<Snapshot> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as Snapshot;
    const last = snapshot.turns[snapshot.turns.length - 1];
    if (snapshot.turns.length >= count && last && last.status !== "running") return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("main turn did not finish");
}

function extractTaskId(request: CompletionRequest): string {
  for (const message of request.messages) {
    if (typeof message.content !== "string") continue;
    const match = /"taskId":\s*"(task-[^"]+)"/.exec(message.content);
    if (match?.[1]) return match[1];
  }
  throw new Error("taskId not found in request");
}

function assign(input: Record<string, unknown>): Script {
  return () => [
    {
      type: "tool_call",
      call: {
        id: "call-assign-" + Math.random().toString(16).slice(2),
        name: "task_assign",
        arguments: JSON.stringify(input),
      },
    },
    { type: "done", stopReason: "tool_use" },
  ];
}

function report(input: (request: CompletionRequest) => Record<string, unknown>): Script {
  return (request) => [
    {
      type: "tool_call",
      call: {
        id: "call-report-" + Math.random().toString(16).slice(2),
        name: "task_report",
        arguments: JSON.stringify({ taskId: extractTaskId(request), ...input(request) }),
      },
    },
    { type: "done", stopReason: "tool_use" },
  ];
}

test("sub bots: create with preview and explicit confirmation; profile is optional", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-subbot-ws-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedMain(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        () => [
          { type: "text", delta: "你好，有什么可以帮你？" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };

    // 短问不新建子 Bot
    await startTurn(server, headers, "你好", "ct-short");
    await waitForTurns(server, headers, 1);
    let list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 0);

    // 只给名字也能预览；domain/能力/记忆范围都是默认值
    const previewResponse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "资料助手" }),
    });
    assert.equal(previewResponse.status, 200);
    const preview = (await previewResponse.json()) as SpecialistCreatePreview;
    assert.equal(preview.requiresConfirmation, true);
    assert.equal(preview.specialist.domain, "general");
    assert.deepEqual(preview.specialist.capabilities, []);
    assert.deepEqual(preview.specialist.memoryScope.readKeys, []);
    assert.ok(preview.token);

    list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 0);

    // 二次确认前不落盘
    const unconfirmed = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token }),
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal(
      ((await unconfirmed.json()) as { error: { code: string } }).error.code,
      "SPECIALIST_CONFIRM_REQUIRED",
    );

    const createdResponse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token, confirmed: true }),
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json()) as SpecialistDetailView;
    assert.equal(created.id, "sub");
    assert.equal(created.domain, "general");
    assert.equal(created.mayContactUser, false);
    assert.equal(created.mayContactSpecialists, false);
    assert.deepEqual(created.tasks, []);

    const stored = JSON.parse(await readFile(path.join(botsDir, "sub", "bot.json"), "utf8")) as {
      kind: string;
      parentId: string;
      roleId: string;
      specialist: { mayContactUser: boolean; mayContactSpecialists: boolean };
    };
    assert.equal(stored.kind, "sub");
    assert.equal(stored.parentId, "main");
    assert.equal(stored.roleId, "specialist");
    assert.equal(stored.specialist.mayContactUser, false);

    // 没有 domain 冲突：可以继续建第二个普通子 Bot
    const secondPreview = (await (
      await fetch(server.url + "/api/specialists", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "第二个助手" }),
      })
    ).json()) as SpecialistCreatePreview;
    const second = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: secondPreview.token, confirmed: true }),
    });
    assert.equal(second.status, 201);
    assert.equal(((await second.json()) as SpecialistDetailView).id, "sub-2");

    // 名字仍必填；token 一次性
    const missingName = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(missingName.status, 422);
    const reuse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token, confirmed: true }),
    });
    assert.equal(reuse.status, 409);

    // 子 Bot 不出现在可对话列表，也不能被直接发起 Turn
    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(
      bots.map((bot) => bot.id),
      ["main"],
    );
    const direct = await fetch(server.url + "/api/bots/sub/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "你好", clientTurnId: "ct-direct" }),
    });
    assert.equal(direct.status, 403);
    assert.equal(
      ((await direct.json()) as { error: { code: string } }).error.code,
      "BOT_NOT_USER_FACING",
    );

    list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 2);
    assert.ok(list.every((item) => item.domain === "general"));
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("sub bots: assign by id without domain and route cross-domain help through main", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-subbot-flow-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedSubs(botsDir);
    server = await start(
      workspace,
      new ScriptProvider(
        [
          assign({ assigneeId: "helper", goal: "整理资料", acceptance: ["整理完成"] }),
          (request) =>
            assign({
              assigneeId: "calendar",
              goal: "安排评审时间",
              acceptance: ["时间确定"],
              followUpOf: extractTaskId(request),
            })(request),
          () => [
            {
              type: "text",
              delta: "资料已整理；日程助手确认评审在周五 10 点。",
            },
            { type: "done", stopReason: "end" },
          ],
        ],
        [
          report(() => ({
            status: "succeeded",
            summary: "资料已整理",
            deliverables: [{ kind: "text", label: "资料", content: "整理后的资料" }],
            caveats: ["需要日程子 Bot 确认评审时间"],
            nextSuggested: "让日程子 Bot 安排评审",
          })),
          () => [
            { type: "text", delta: "已回报主助手。" },
            { type: "done", stopReason: "end" },
          ],
          report(() => ({
            status: "succeeded",
            summary: "评审定在周五 10 点",
            deliverables: [],
            caveats: [],
          })),
          () => [
            { type: "text", delta: "已回报主助手。" },
            { type: "done", stopReason: "end" },
          ],
        ],
      ),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };
    await startTurn(server, headers, "整理资料并安排评审", "ct-flow");
    const snapshot = await waitForTurns(server, headers, 1);

    const tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as Array<{
      taskId: string;
      assigneeId: string;
      domain: string;
      status: string;
      brief: { followUpOf?: string };
      result?: { summary: string; caveats: string[] };
    }>;
    assert.equal(tasks.length, 2);
    const first = tasks.find((task) => task.assigneeId === "helper")!;
    const second = tasks.find((task) => task.assigneeId === "calendar")!;
    assert.equal(first.domain, "general");
    assert.equal(first.status, "succeeded", JSON.stringify(first.result));
    assert.deepEqual(first.result?.caveats, ["需要日程子 Bot 确认评审时间"]);
    assert.equal(second.brief.followUpOf, first.taskId);
    assert.equal(second.status, "succeeded");
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /评审在周五 10 点/);
    assert.deepEqual(
      snapshot.turns[0]?.taskIds?.slice().sort(),
      [first.taskId, second.taskId].sort(),
    );

    // 子 Bot 各自只有一个内部 Turn；没有任何子 Bot 之间的直连
    const helper = (await (
      await fetch(server.url + "/api/bots/helper/conversation", { headers })
    ).json()) as { turns: Array<{ internal?: boolean }> };
    const calendar = (await (
      await fetch(server.url + "/api/bots/calendar/conversation", { headers })
    ).json()) as { turns: Array<{ internal?: boolean }> };
    assert.equal(helper.turns.length, 1);
    assert.equal(calendar.turns.length, 1);
    assert.equal(helper.turns[0]?.internal, true);
    assert.equal(calendar.turns[0]?.internal, true);

    // 用户只看到主助手的一条答复
    const inbox = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      entries: Array<{ botId: string }>;
    };
    assert.equal(inbox.entries.length, 1);
    assert.equal(inbox.entries[0]?.botId, "main");
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("sub bots: unknown assignee is refused with the current candidates", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-subbot-invalid-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedSubs(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        assign({ assigneeId: "ghost", goal: "整理资料", acceptance: ["整理完成"] }),
        () => [
          { type: "text", delta: "没有找到 ghost 这个子 Bot，请确认名字。" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };
    await startTurn(server, headers, "让 ghost 整理资料", "ct-invalid");
    const snapshot = await waitForTurns(server, headers, 1);
    const tool = snapshot.turns[0]?.tools.find((entry) => entry.name === "task_assign");
    assert.ok(tool);
    assert.equal(tool.state, "error");
    assert.equal(tool.errorCode, "ASSIGNEE_INVALID");
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /没有找到 ghost/);
    const tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as unknown[];
    assert.equal(tasks.length, 0);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
