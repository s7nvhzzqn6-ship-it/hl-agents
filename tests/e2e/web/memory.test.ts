import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import {
  BOT,
  conversation,
  waitForTurns,
  waitForFile,
  CheckpointProvider,
  RebuildProvider,
  RememberProvider,
  HistoryProvider,
} from "../../fixtures/web-harness.ts";

// 与 core 一样：每个用例都有独立工作区与随机端口，文件内并发缩短长尾。
describe.concurrent("web memory e2e", () => {
  test("web: session state is written at the first budget checkpoint", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-checkpoint-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(1200) },
      { type: "done", stopReason: "end" },
    ];
    // 检查点 ratio 按「system prompt + 对话消息」总字符计算，system 会随内置工具、
    // OpenUI 文档与技能提示词持续增长。这里只验证检查点按阈值顺序触发、session state
    // 在触发时被正确写入；不假设两轮对话恰好落在某个绝对比例区间（那会随 prompt 漂移）。
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new CheckpointProvider([turn(), turn()]),
      overrides: {
      maxContextChars: 9000,
    },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (let index = 1; index <= 2; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "第 " + index + " 轮", clientTurnId: "ct-cp-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index);
    }

    const stateFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "memory",
      "structured",
      "session-state.json",
    );
    const state = JSON.parse(await readFile(stateFile, "utf8")) as {
      currentTopic: string;
      nextAction: string;
      schemaVersion: number;
    };
    assert.equal(state.currentTopic, "整理记忆方案");
    assert.equal(state.nextAction, "补 C1 测试");
    assert.equal(state.schemaVersion, 1);

    const recordPath = path.join(dataDir, "bots", "main", "conversation.json");
    // checkpoint 更新后走 1s 防抖异步落盘；waitForTurns 只等到内存终态，需等文件落盘再断言。
    const rawRecord = await waitForFile(recordPath, "checkpoint persisted", (text) => {
      try {
        const parsed = JSON.parse(text) as { checkpoint?: { fired?: number[] } };
        return parsed.checkpoint !== undefined;
      } catch {
        return false;
      }
    });
    const record = JSON.parse(rawRecord) as {
      checkpoint?: { covered: number; fired: number[] };
    };
    // system prompt 膨胀后首轮就可能跨过全部阈值；只要求按 CHECKPOINT_RATIOS 顺序触发，
    // 且第一个阈值已触发，核心是验证「检查点触发时写入 session state」这一行为。
    const fired = record.checkpoint?.fired ?? [];
    assert.deepEqual(fired, [...fired].sort((a, b) => a - b), "已触发阈值应按比例递增");
    assert.ok(fired.includes(0.2), "至少触发第一个检查点阈值");
    assert.ok(fired.every((value) => [0.2, 0.45, 0.7].includes(value)), "阈值应来自预设档位");
    assert.ok((record.checkpoint?.covered ?? 0) >= 2, "至少覆盖两条非 system 消息");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
test("web: rebuilt window keeps the current commitment (C1)", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rebuild-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new RebuildProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 1000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const inputs = ["周五前要交评审稿，帮我记着", "另外把文档也看看", "接下来做什么"];
    for (let index = 0; index < inputs.length; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: inputs[index], clientTurnId: "ct-rebuild-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    const snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "接着整理评审稿");
    assert.match(provider.rebuiltSystem, /Current session state \(structured\)/);
    assert.match(provider.rebuiltSystem, /周五前交评审稿/);
    // 新方案不再用覆盖式摘要丢原文；会话状态与原始消息都保留
    assert.equal(provider.rebuiltSystem.includes("周五前要交评审稿，帮我记着"), true);

    const record = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
    ) as {
      summary?: string;
      messages: Array<{ role: string; content: string }>;
      checkpoint?: { covered: number; fired: number[] };
    };
    assert.equal(record.summary, undefined);
    assert.equal(
      record.messages.some((message) => message.content === "周五前要交评审稿，帮我记着"),
      true,
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: explicit remember writes evidenced facts and revokes the same key", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-facts-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new RememberProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (const [index, input] of [
      "记住：我现在做产品，喜欢用中文",
      "记住：我升职做产品经理了",
    ].entries()) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-fact-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }
    const snap = await conversation(server, headers);
    const file = path.join(
      dataDir,
      "bots-registry",
      "main",
      "memory",
      "structured",
      "facts.jsonl",
    );
    const raw = await waitForFile(file, "facts", (text) => text.includes("产品经理"));
    assert.equal(provider.factCalls, 2);
    const lines = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        id: string;
        key: string;
        body: string;
        status: string;
        source: string;
        evidenceIds: string[];
        supersedesId?: string;
        volatility: string;
      });
    assert.equal(lines.length, 4, "audit log keeps the superseded version");
    const records = [...new Map(lines.map((record) => [record.id, record])).values()];
    assert.equal(records.length, 3);
    const job = records.filter((record) => record.key === "user.job");
    assert.equal(job.length, 2);
    assert.equal(job[0]?.status, "superseded");
    assert.equal(job[1]?.status, "active");
    assert.equal(job[1]?.body, "产品经理");
    assert.equal(job[1]?.supersedesId, job[0]?.id);
    assert.equal(job[1]?.source, "user_explicit");
    assert.equal(job[1]?.volatility, "evolving");
    assert.deepEqual(job[1]?.evidenceIds, [snap.turns[1]?.user && (snap.turns[1].user as { id?: string }).id]);
    const language = records.find((record) => record.key === "user.preferred_language");
    assert.equal(language?.body, "中文");
    assert.equal(language?.status, "active");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: ordinary chat does not create long-term facts (C5)", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-nofact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new RememberProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "今天天气不错", clientTurnId: "ct-nofact" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(
      path.join(dataDir, "bots-registry", "main", "memory", "structured", "episodes.jsonl"),
      "episode",
      (text) => text.includes("今天天气不错"),
    );
    assert.equal(provider.factCalls, 0);
    await assert.rejects(
      readFile(path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: facts survive restart, revoke old values and project to MEMORY.md (C2/C3)", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-fact-restart-"));
  const dataDir = path.join(workspace, "web");
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const first = new RememberProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: first,
      cleanupWorkspace: true,
    });
    server = host!.server;
    let cookie = host!.cookie;
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    let response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-fact-r1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
    await host!.close();
    server = null;

    // 手写笔记必须保留，投影只维护标记块
    await writeFile(memoryPath, "# 核心记忆\n\n手写笔记：周五复盘。\n", "utf8");

    const second = new RememberProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: second,
      cleanupWorkspace: true,
    });
    server = host!.server;
    cookie = host!.cookie;
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    // 新进程：生效事实要随 system prompt 注入
    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我现在做什么工作", clientTurnId: "ct-fact-r2" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 2);
    assert.match(second.systems[0] ?? "", /\[user\.job\] 做产品/);

    // 同键纠正：旧条撤销，新条生效
    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我升职做产品经理了", clientTurnId: "ct-fact-r3" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 3);
    await waitForFile(factsPath, "fact", (text) => text.includes("产品经理"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
    assert.equal(second.factCalls, 1);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我现在做什么工作", clientTurnId: "ct-fact-r4" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 4);
    assert.match(second.systems[2] ?? "", /\[user\.job\] 产品经理/);
    assert.doesNotMatch(second.systems[2] ?? "", /做产品/);

    const memory = await readFile(memoryPath, "utf8");
    assert.match(memory, /手写笔记：周五复盘。/);
    assert.match(memory, /\`user\.job\` 产品经理/);
    assert.doesNotMatch(memory, /做产品/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: recalls details dropped by compaction and refuses unknown facts (C4/C7)", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-history-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new HistoryProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 1000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const inputs = ["项目代号是 ABC-42，先放这", "继续看看文档", "项目代号是什么"];
    for (let index = 0; index < inputs.length; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: inputs[index], clientTurnId: "ct-hist-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    let snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "项目代号是 ABC-42");
    assert.equal(provider.historyCalls, 1);

    // 新方案保留原始消息与事件日志；历史检索仍可用，但不再用覆盖式摘要丢细节
    const record = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
    ) as { summary?: string; messages: Array<{ role: string; content: string }> };
    assert.equal(record.summary, undefined);
    assert.equal(
      record.messages.some((message) => message.content === "项目代号是 ABC-42，先放这"),
      true,
    );

    const unknown = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我上次说的护照号是多少", clientTurnId: "ct-hist-unknown" }),
    });
    assert.equal(unknown.status, 202);
    await waitForTurns(server, headers, 4);
    snap = await conversation(server, headers);
    assert.equal(snap.turns[3]?.assistant?.content, "我不知道");
    assert.equal(provider.historyCalls, 2);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: compares facts across a restart using the episode timeline (C6/C8)", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-history2-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    let provider = new HistoryProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    let cookie = host!.cookie;
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    let response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "预算先按 100 万算", clientTurnId: "ct-hist-a1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await host!.close();
    server = null;

    provider = new HistoryProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    cookie = host!.cookie;
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "预算改成 120 万", clientTurnId: "ct-hist-a2" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 2);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "两次预算哪个高", clientTurnId: "ct-hist-a3" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 3);
    const snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "先 100 万，后来 120 万");
    assert.equal(provider.historyCalls, 1);

    for (const [index, input] of ["第一件事先做方案", "后来改成做原型"].entries()) {
      response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-hist-a" + (4 + index) }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, 4 + index);
    }

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "先做方案还是做原型，哪件事在前", clientTurnId: "ct-hist-a6" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 6);
    const later = await conversation(server, headers);
    assert.equal(later.turns[5]?.assistant?.content, "先做方案");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: pending consolidation survives a restart", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-pending-"));
  const dataDir = path.join(workspace, "web");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new RememberProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    let cookie = host!.cookie;
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-pending-1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);

    // 空闲整合有 250ms 延迟，关闭前应还在队列里
    const queued = await readFile(pendingPath, "utf8");
    assert.ok(queued.trim().split("\n").length >= 2);
    await host!.close();
    server = null;

    const second = new RememberProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: second,
      cleanupWorkspace: true,
    });
    server = host!.server;
    cookie = host!.cookie;
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    // 重启后需要一个回合结束事件来调度空闲整合（合并残留 pending）；
    // 仅 GET /conversation 不会触发 consolidation，其它重启用例也都发一个 turn。
    const resumed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "继续", clientTurnId: "ct-pending-2" }),
    });
    assert.equal(resumed.status, 202);
    await waitForTurns(server, headers, 2);

    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: memory API lists, edits and forgets facts", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-memory-api-"));
  const dataDir = path.join(workspace, "web");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new RememberProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-memory-api" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");

    const factsUrl = server.url + BOT + "/memory/facts";
    const listed = (await (await fetch(factsUrl, { headers })).json()) as {
      facts: Array<{ id: string; key: string; body: string; status: string }>;
      pendingCount: number;
    };
    assert.equal(listed.pendingCount, 0);
    const active = listed.facts.filter((fact) => fact.status === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0]?.key, "user.job");

    const edited = (await (
      await fetch(factsUrl + "/" + active[0]!.id, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ body: "做产品经理" }),
      })
    ).json()) as {
      facts: Array<{ id: string; body: string; status: string; supersedesId?: string }>;
    };
    const editedActive = edited.facts.filter((fact) => fact.status === "active");
    assert.equal(editedActive.length, 1);
    assert.equal(editedActive[0]?.body, "做产品经理");
    assert.ok(editedActive[0]?.supersedesId);

    const memoryAfterEdit = await readFile(memoryPath, "utf8");
    assert.match(memoryAfterEdit, /做产品经理/);
    assert.doesNotMatch(memoryAfterEdit, /- `user\.job` 做产品\n/);

    const episodes = (await (
      await fetch(server.url + BOT + "/memory/episodes?limit=10", { headers })
    ).json()) as { episodes: Array<{ body: string }> };
    assert.ok(episodes.episodes.some((episode) => episode.body.includes("做产品")));

    const invalid = await fetch(factsUrl + "/" + editedActive[0]!.id, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ body: "  " }),
    });
    assert.equal(invalid.status, 422);

    const forgotten = (await (
      await fetch(factsUrl + "/" + editedActive[0]!.id, { method: "DELETE", headers })
    ).json()) as { facts: Array<{ status: string }> };
    assert.equal(forgotten.facts.filter((fact) => fact.status === "active").length, 0);
    const memoryAfterForget = await readFile(memoryPath, "utf8");
    assert.doesNotMatch(memoryAfterForget, /hl:facts:begin/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot knowledge base is independent from memory and usable by tools", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-knowledge-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class KnowledgeProvider implements Provider {
      readonly id = "knowledge";
      private calls = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.calls += 1;
        if (this.calls === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_kb_write",
              name: "knowledge_write",
              arguments: JSON.stringify({
                title: "HTTP 超时排查",
                type: "pitfall",
                tags: ["http", "timeout"],
                body: "## 结论\n\n先查代理再查服务端。",
                mode: "create",
              }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.calls === 2) {
          yield {
            type: "tool_call",
            call: {
              id: "call_kb_search",
              name: "knowledge_search",
              arguments: JSON.stringify({ query: "超时", limit: 5 }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "已从专属知识库找到超时排查经验。" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new KnowledgeProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const kb = server.url + BOT + "/knowledge";

    const created = await fetch(kb + "/docs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "网络超时处理",
        type: "pitfall",
        tags: ["network"],
        body: "## 结论\n\n先看 DNS，再看代理。",
        status: "active",
      }),
    });
    assert.equal(created.status, 201);
    const doc = (await created.json()) as { id: string };
    assert.match(doc.id, /^pitfalls\//);

    const view = (await (await fetch(kb, { headers })).json()) as {
      summary: { total: number; active: number };
    };
    assert.equal(view.summary.total, 1);
    assert.equal(view.summary.active, 1);

    const search = await fetch(kb + "/search", {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "network" }),
    });
    assert.equal(search.status, 200);
    const searchBody = (await search.json()) as { results: Array<{ id: string }> };
    assert.equal(searchBody.results[0]?.id, doc.id);

    const exported = await fetch(kb + "/export?format=zip&scope=bot", { headers });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-type") ?? "", /application\/zip/);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记一条知识并查一下", clientTurnId: "ct-kb" }),
    });
    assert.equal(turn.status, 202);
    const done = await waitForTurns(server, headers, 1);
    assert.match(done.turns[0]?.assistant?.content ?? "", /专属知识库/);

    const afterBot = (await (await fetch(kb, { headers })).json()) as {
      summary: { total: number };
    };
    assert.equal(afterBot.summary.total, 2);

    const archived = await fetch(kb + "/docs/" + encodeURIComponent(doc.id), {
      method: "DELETE",
      headers,
    });
    assert.equal(archived.status, 200);
    const afterArchive = (await (
      await fetch(kb + "/search", {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "network" }),
      })
    ).json()) as { results: unknown[] };
    assert.equal(afterArchive.results.length, 0);

    const memoryCommit = await fetch(server.url + BOT + "/memory", { headers });
    assert.equal(memoryCommit.status, 200);
    const knowledgeCommit = await fetch(kb + "/commits", { headers });
    assert.equal(knowledgeCommit.status, 200);
    const knowledgeCommitBody = (await knowledgeCommit.json()) as { commits: unknown[] };
    assert.equal(knowledgeCommitBody.commits.length > 0, true);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  });
});
