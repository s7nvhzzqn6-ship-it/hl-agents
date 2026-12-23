import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TurnView } from "@hl/contracts";
import { DiagnosticsStore } from "@hl/host";
import { adminTools } from "../../packages/host/src/manager/tools/admin-tools.ts";
import { diagnosticsTools } from "../../packages/host/src/manager/tools/diagnostics-tools.ts";
import { delegationDetailLine } from "../../packages/host/src/manager/delegation-backfill.ts";

const toolContext = {
  turnId: "turn",
  runId: "run",
  workspace: ".",
  signal: new AbortController().signal,
  log: () => undefined,
  budget: { maxSteps: 1, maxToolCalls: 1 },
  callId: "call",
};

test("bot_list returns purpose, model, workspace and enabled skills", async () => {
  const tools = adminTools.buildAdminTools.call({
    botSummaries: () => [],
    botCapabilities: async () => [
      {
        id: "main",
        name: "主助手",
        purpose: "统一入口",
        status: "active",
        runtime: "sleeping",
        model: "deepseek-chat",
        workspace: "D:/work",
        workspaceEnv: "windows",
        skills: ["mail-check", "weekly-report"],
        unread: 0,
        lastActiveAt: "2026-12-17T08:00:00.000Z",
      },
    ],
    createBot: async () => {
      throw new Error("not used");
    },
    updateBotSettings: async () => {
      throw new Error("not used");
    },
    addNotificationMute: async () => {
      throw new Error("not used");
    },
    listNotificationMutes: async () => {
      throw new Error("not used");
    },
    removeNotificationMute: async () => false,
  } as never);
  const list = tools.find((tool) => tool.name === "bot_list");
  assert.ok(list);
  const result = await list.run({}, toolContext);
  assert.equal(result.ok, true);
  const rows = JSON.parse(result.content) as Array<Record<string, unknown>>;
  assert.equal(rows[0]?.purpose, "统一入口");
  assert.equal(rows[0]?.model, "deepseek-chat");
  assert.equal(rows[0]?.workspace, "D:/work");
  assert.deepEqual(rows[0]?.skills, ["mail-check", "weekly-report"]);
  assert.equal(rows[0]?.lastActiveAt, "2026-12-17T08:00:00.000Z");
});

test("host_logs reads per-turn metrics without exposing other bots", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-diag-tool-"));
  try {
    const now = Date.now();
    const store = new DiagnosticsStore(root, () => now);
    await store.recordTurn({
      at: now,
      botId: "main",
      turnId: "turn-main",
      model: "deepseek",
      status: "done",
      durationMs: 900,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 70,
      promptCacheMissTokens: 30,
      cacheHitRatio: 0.7,
      context: { system: 1, tools: 2, messages: 3, used: 6, limit: 10 },
      messages: 2,
      historyChars: 50,
      toolCalls: 1,
    });
    const tools = diagnosticsTools.buildDiagnosticsTools.call(
      {
        diagnostics: store,
        codeAgentRuns: async () => [],
        codeAgentRunLog: async () => null,
        recentToolOutputs: async () => [
          {
            turnId: "turn-main",
            callId: "call-1",
            name: "bash",
            state: "error",
            summary: "npm test",
            at: now,
            output: "CI failed at 95dbc27",
          },
        ],
      } as never,
      "main",
    );
    const logs = tools.find((tool) => tool.name === "host_logs");
    assert.ok(logs);
    const result = await logs.run({ source: "turn", limit: 5 }, toolContext);
    assert.equal(result.ok, true);
    const turns = JSON.parse(result.content) as Array<Record<string, unknown>>;
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.turnId, "turn-main");
    assert.equal(turns[0]?.cacheHitRatio, 0.7);

    const toolResult = await logs.run({ source: "tool", limit: 5 }, toolContext);
    assert.equal(toolResult.ok, true);
    const outputs = JSON.parse(toolResult.content) as Array<Record<string, unknown>>;
    assert.equal(outputs[0]?.name, "bash");
    assert.match(String(outputs[0]?.output), /CI failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("delegation result carries target id, elapsed time and tool sequence", () => {
  const turn: TurnView = {
    id: "turn-target",
    botId: "child",
    clientTurnId: "tool-1",
    status: "done",
    startedAt: 1_000,
    endedAt: 13_000,
    user: { id: "u", role: "user", content: "check mail", createdAt: 1_000 },
    tools: [
      { callId: "1", name: "http_request", state: "done" },
      { callId: "2", name: "read", state: "done" },
      { callId: "3", name: "bot_notify_main", state: "done" },
    ],
  };
  const line = delegationDetailLine(
    {
      kind: "tool",
      fromBotId: "main",
      targetId: "child",
      targetName: "通信",
      task: "check mail",
      startedAt: 1_000,
    },
    turn,
  );
  assert.match(line, /通信（child）/);
  assert.match(line, /12(\.0)?s/);
  assert.match(line, /工具调用 3 次/);
  assert.match(line, /http_request×1/);
  assert.match(line, /read×1/);
  assert.match(line, /bot_notify_main×1/);
  assert.doesNotMatch(line, /→/);
});
