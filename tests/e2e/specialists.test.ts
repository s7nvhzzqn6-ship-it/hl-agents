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
    maxSteps: 6,
    maxToolCalls: 6,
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
}

class ScriptProvider implements Provider {
  readonly id = "scripted";
  private readonly queue: Array<(request: CompletionRequest) => ProviderEvent[]>;

  constructor(queue: Array<(request: CompletionRequest) => ProviderEvent[]>) {
    this.queue = [...queue];
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const script = this.queue.shift();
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
    tools: Array<{ name: string; state: string; errorCode?: string }>;
  }>;
};

async function waitForTurns(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
): Promise<Snapshot> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as Snapshot;
    const last = snapshot.turns[snapshot.turns.length - 1];
    if (snapshot.turns.length >= count && last && last.status !== "running") return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("main turn did not finish");
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "法务助手",
    domain: "legal",
    purpose: "合同与合规问题",
    capabilities: ["合同审查", "合规检查"],
    tools: [{ name: "http_request", purpose: "查法规", sideEffects: "read" }],
    memoryScope: { readKeys: ["user.legal"], writeKeys: ["user.legal"], privateNotes: true },
    ...overrides,
  };
}

test("specialists: create requires preview and explicit confirmation (C5)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-specialist-ws-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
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

    // 短问不新建：一条普通回复，专助手数量不变
    await startTurn(server, headers, "你好", "ct-c5-short");
    await waitForTurns(server, headers, 1);
    let list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 1);

    // 预览不落盘
    const previewResponse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify(draft()),
    });
    assert.equal(previewResponse.status, 200);
    const preview = (await previewResponse.json()) as SpecialistCreatePreview;
    assert.equal(preview.requiresConfirmation, true);
    assert.ok(preview.token);
    assert.ok(preview.warnings.length > 0);

    list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 1);

    // 没有二次确认不得落盘
    const unconfirmed = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token }),
    });
    assert.equal(unconfirmed.status, 409);
    const unconfirmedBody = (await unconfirmed.json()) as { error: { code: string } };
    assert.equal(unconfirmedBody.error.code, "SPECIALIST_CONFIRM_REQUIRED");

    // 同 domain 已有档案时拒绝再建
    const duplicate = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify(draft({ name: "第二个健康助手", domain: "health", capabilities: ["体检安排"] })),
    });
    assert.equal(duplicate.status, 409);
    const duplicateBody = (await duplicate.json()) as { error: { code: string } };
    assert.equal(duplicateBody.error.code, "SPECIALIST_DOMAIN_EXISTS");

    // memoryScope 必填
    const missingScope = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify(draft({ memoryScope: { readKeys: [] } })),
    });
    assert.equal(missingScope.status, 422);

    // 确认后创建，profile 落盘且通信边界恒为禁止
    const createdResponse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token, confirmed: true }),
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json()) as SpecialistDetailView;
    assert.equal(created.id, "legal");
    assert.equal(created.domain, "legal");
    assert.equal(created.mayContactUser, false);
    assert.equal(created.mayContactSpecialists, false);
    assert.deepEqual(created.memoryScope.readKeys, ["user.legal"]);

    const stored = JSON.parse(await readFile(path.join(botsDir, "legal", "bot.json"), "utf8")) as {
      kind: string;
      parentId: string;
      roleId: string;
      specialist: { mayContactUser: boolean; mayContactSpecialists: boolean };
    };
    assert.equal(stored.kind, "sub");
    assert.equal(stored.parentId, "main");
    assert.equal(stored.roleId, "specialist");
    assert.equal(stored.specialist.mayContactUser, false);
    assert.equal(stored.specialist.mayContactSpecialists, false);

    // token 一次性
    const reuse = await fetch(server.url + "/api/specialists", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preview.token, confirmed: true }),
    });
    assert.equal(reuse.status, 409);

    // 专助手不出现在可对话 Bot 列表，也不能直接发起 Turn
    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(
      bots.map((bot) => bot.id),
      ["main"],
    );
    const direct = await fetch(server.url + "/api/bots/legal/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "你好", clientTurnId: "ct-direct" }),
    });
    assert.equal(direct.status, 403);
    const directBody = (await direct.json()) as { error: { code: string } };
    assert.equal(directBody.error.code, "BOT_NOT_USER_FACING");

    // 只读详情带任务列表
    const detailResponse = await fetch(server.url + "/api/specialists/legal", { headers });
    assert.equal(detailResponse.status, 200);
    const detail = (await detailResponse.json()) as SpecialistDetailView;
    assert.deepEqual(detail.tasks, []);
    assert.equal(detail.capabilities.length, 2);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("specialists: duplicate propose is rejected inside the coordinator tool (C5)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-specialist-tool-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_propose",
              name: "specialist_propose",
              arguments: JSON.stringify({
                name: "第二个健康助手",
                domain: "health",
                capabilities: ["体检安排"],
                memoryScope: { readKeys: ["user.health"], writeKeys: [] },
                rationale: "用户经常问到体检，看起来会反复出现",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "已有健康助手覆盖体检，直接复用即可。" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };
    await startTurn(server, headers, "以后体检都交给你", "ct-propose");
    const snapshot = await waitForTurns(server, headers, 1);
    const tool = snapshot.turns[0]?.tools.find((entry) => entry.name === "specialist_propose");
    assert.ok(tool);
    assert.equal(tool.state, "error");
    assert.equal(tool.errorCode, "SPECIALIST_DOMAIN_EXISTS");
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /健康助手/);

    const list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 1);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("specialists: uncovered domain is refused with a reason (C6)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-specialist-c6-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_assign",
              name: "task_assign",
              arguments: JSON.stringify({
                assigneeId: "health",
                domain: "legal",
                goal: "审一下这份劳动合同",
                acceptance: ["指出风险条款"],
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "目前没有法务领域的专助手，这件事我不能硬派给健康助手，需要你确认是否新建。" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };
    await startTurn(server, headers, "帮我审一下劳动合同", "ct-c6");
    const snapshot = await waitForTurns(server, headers, 1);
    const tool = snapshot.turns[0]?.tools.find((entry) => entry.name === "task_assign");
    assert.ok(tool);
    assert.equal(tool.state, "error");
    assert.equal(tool.errorCode, "DOMAIN_UNCOVERED");
    const reply = snapshot.turns[0]?.assistant?.content ?? "";
    assert.match(reply, /没有法务领域的专助手/);
    assert.match(reply, /不能硬派/);

    // 越界请求不产生任务，也不改动专助手
    const tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as unknown[];
    assert.equal(tasks.length, 0);
    const list = (await (
      await fetch(server.url + "/api/specialists", { headers })
    ).json()) as SpecialistView[];
    assert.equal(list.length, 1);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
