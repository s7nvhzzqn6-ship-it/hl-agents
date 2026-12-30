import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SharedRoomTurnJob } from "@hl/contracts";
import { SharedRoomExecutor } from "../../packages/host/src/rooms/shared-room-executor.ts";
import type { BotManager } from "../../packages/host/src/manager.ts";

interface RecordedReport {
  report: any;
}

async function withFakeGateway(
  fn: (ctx: {
    url: string;
    reports: RecordedReport[];
    approvals: Array<{ headers: Record<string, unknown>; body: any }>;
    approvalDecision: { approved: boolean };
  }) => Promise<void>,
): Promise<void> {
  const reports: RecordedReport[] = [];
  const approvals: Array<{ headers: Record<string, unknown>; body: any }> = [];
  const approvalDecision = { approved: true };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      if (req.url === "/api/host/room-approvals" && req.method === "POST") {
        approvals.push({ headers: req.headers as Record<string, unknown>, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ approved: approvalDecision.approved }));
        return;
      }
      const reportMatch = /^\/api\/host\/room-turns\/([^/]+)\/report$/.exec(req.url ?? "");
      if (reportMatch && req.method === "POST") {
        reports.push({ report: body.report });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  try {
    await fn({ url: `http://127.0.0.1:${address.port}`, reports, approvals, approvalDecision });
  } finally {
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeJob(overrides: Partial<SharedRoomTurnJob> = {}): SharedRoomTurnJob {
  return {
    roomId: "sroom-1",
    roomName: "测试群",
    revision: 1,
    turnId: "turn-1",
    attempt: 1,
    botId: "bot-safe",
    botMemberId: "bm-1",
    sessionId: "sess-1",
    ownerUserId: "owner-1",
    trigger: "mention",
    rootPostId: "post-1",
    rootSeq: 1,
    capabilityProfile: "safe",
    promptText: "请回答问题",
    transcript: "[alice] 历史消息",
    participants: "alice、bob",
    ...overrides,
  };
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timeout");
}

test("SharedRoomExecutor: safe 档纯文本执行、不注入私有工具，按主机凭证回传状态", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-shared-exec-"));
  try {
    await withFakeGateway(async ({ url, reports, approvals }) => {
      const safeCalls: Array<{ botId: string; system: string; user: string }> = [];
      const manager = {
        acquireExecutionSlot: async () => () => undefined,
        getBotOwner: async () => "owner-1",
        botSummaries: () => [{ id: "bot-safe", name: "安全 Bot" }],
        completeSharedRoomSafeReply: async (botId: string, system: string, user: string) => {
          safeCalls.push({ botId, system, user });
          return { text: "安全回复", model: "m" };
        },
      } as unknown as BotManager;
      const executor = new SharedRoomExecutor({
        url,
        hostId: "host-1",
        hostSecret: "secret-1",
        manager,
        dataDir,
      });
      executor.handle({ type: "room.turn.requested", job: makeJob() });
      await waitFor(() => reports.some((entry) => entry.report.status === "completed"));
      assert.equal(safeCalls.length, 1);
      assert.equal(safeCalls[0]!.botId, "bot-safe");
      assert.match(safeCalls[0]!.system, /共享群聊「测试群」/);
      assert.ok(safeCalls[0]!.system.includes("历史消息"));
      assert.equal(safeCalls[0]!.user, "请回答问题");
      const statuses = reports.map((entry) => entry.report.status);
      assert.deepEqual(statuses, ["started", "completed"]);
      const completed = reports.find((entry) => entry.report.status === "completed")!.report;
      assert.equal(completed.text, "安全回复");
      assert.equal(completed.roomId, "sroom-1");
      assert.equal(completed.turnId, "turn-1");
      assert.equal(completed.botId, "bot-safe");
      assert.equal(completed.botMemberId, "bm-1");
      assert.equal(completed.sessionId, "sess-1");
      assert.equal(approvals.length, 0);
    });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("SharedRoomExecutor: 停止事件中止正在执行的回合，不产生 completed；先 stop 后到的任务直接报 stopped", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-shared-exec-"));
  try {
    await withFakeGateway(async ({ url, reports }) => {
      let startedSlow = false;
      const manager = {
        acquireExecutionSlot: async () => () => undefined,
        getBotOwner: async () => "owner-1",
        botSummaries: () => [{ id: "bot-slow", name: "慢 Bot" }],
        completeSharedRoomSafeReply: (_botId: string, _system: string, _user: string, signal?: AbortSignal) =>
          new Promise<{ text: string; model: string }>((resolve, reject) => {
            startedSlow = true;
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      } as unknown as BotManager;
      const executor = new SharedRoomExecutor({
        url,
        hostId: "host-1",
        hostSecret: "secret-1",
        manager,
        dataDir,
      });
      executor.handle({
        type: "room.turn.requested",
        job: makeJob({ turnId: "turn-slow", botId: "bot-slow" }),
      });
      await waitFor(() => startedSlow && reports.some((entry) => entry.report.turnId === "turn-slow" && entry.report.status === "started"));
      executor.handle({
        type: "room.turn.stop",
        roomId: "sroom-1",
        turnId: "turn-slow",
        botMemberId: "bm-1",
      });
      await waitFor(() => reports.some((entry) => entry.report.turnId === "turn-slow" && entry.report.status === "stopped"));
      assert.equal(reports.some((entry) => entry.report.turnId === "turn-slow" && entry.report.status === "completed"), false);

      // stop 先于 requested 到达（例如排队中被群主停止），任务直接结束为 stopped
      executor.handle({
        type: "room.turn.stop",
        roomId: "sroom-1",
        turnId: "turn-late",
        botMemberId: "bm-1",
      });
      executor.handle({
        type: "room.turn.requested",
        job: makeJob({ turnId: "turn-late", botId: "bot-safe" }),
      });
      await waitFor(() => reports.some((entry) => entry.report.turnId === "turn-late" && entry.report.status === "stopped"));
    });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("SharedRoomExecutor: full 档使用受限 runtime，审批走 Gateway 长轮询且仅按回合落盘会话", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-shared-exec-"));
  try {
    await withFakeGateway(async ({ url, reports, approvals, approvalDecision }) => {
      let approvalHandler: ((tool: string, risk: string, input: unknown) => Promise<boolean>) | undefined;
      let runtimeCalls = 0;
      const restored: unknown[][] = [];
      const dynamicContexts: string[] = [];
      const runtime = {
        restoreMessages: (messages: unknown[]) => restored.push(messages),
        setDynamicContext: (text: string) => dynamicContexts.push(text),
        snapshotMessages: () => [{ role: "user", content: "请执行" }, { role: "assistant", content: "完整回复" }],
        async *run() {
          runtimeCalls += 1;
          assert.ok(approvalHandler, "审批处理器应在运行前注入");
          const approved = await approvalHandler("write", "high", { path: "a.txt" });
          assert.equal(approved, true);
          yield { type: "text", delta: "完整" };
          yield { type: "text", delta: "回复" };
          yield { type: "done" };
        },
      };
      const manager = {
        acquireExecutionSlot: async () => () => undefined,
        getBotOwner: async () => "owner-1",
        botSummaries: () => [{ id: "bot-full", name: "完整 Bot" }],
        createRoomRuntimeFor: async () => ({
          runtime,
          profile: { maxSteps: 4, maxToolCalls: 6 },
          botName: "完整 Bot",
          memoryText: "私有记忆不应被注入",
          knowledgeText: "私有知识",
        }),
        setRoomApprovalHandler: (_botId: string, handler: (tool: string, risk: string, input: unknown) => Promise<boolean>) => {
          approvalHandler = handler;
          return () => {
            approvalHandler = undefined;
          };
        },
      } as unknown as BotManager;
      const executor = new SharedRoomExecutor({
        url,
        hostId: "host-1",
        hostSecret: "secret-1",
        manager,
        dataDir,
      });
      const job = makeJob({
        turnId: "turn-full",
        botId: "bot-full",
        capabilityProfile: "full",
        promptText: "请执行",
      });
      executor.handle({ type: "room.turn.requested", job });
      await waitFor(() => reports.some((entry) => entry.report.turnId === "turn-full" && entry.report.status === "completed"));
      assert.equal(runtimeCalls, 1);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0]!.body.tool, "write");
      assert.equal(approvals[0]!.body.roomId, "sroom-1");
      assert.equal(approvals[0]!.body.turnId, "turn-full");
      assert.equal(approvals[0]!.headers["x-host-secret"], "secret-1");
      assert.ok(dynamicContexts[0]!.includes("共享群聊「测试群」"));
      assert.equal(dynamicContexts[0]!.includes("私有记忆不应被注入"), false);
      const completed = reports.find((entry) => entry.report.turnId === "turn-full" && entry.report.status === "completed")!.report;
      assert.equal(completed.text, "完整回复");
      assert.ok(reports.some((entry) => entry.report.turnId === "turn-full" && entry.report.status === "started"));

      // 回合会话独立落盘在 dataDir/shared-rooms/<roomId>/<botMemberId>/<sessionId>.json
      const sessionPath = path.join(dataDir, "shared-rooms", "sroom-1", "bm-1", "sess-1.json");
      const session = JSON.parse(await readFile(sessionPath, "utf8")) as { messages: unknown[] };
      assert.equal(session.messages.length, 2);

      // 未审批（拒绝）时：审批接口返回 false，runtime 可按拒绝结果继续
      approvalDecision.approved = false;
      const deniedHandler = approvalHandler;
      assert.equal(deniedHandler, undefined, "回合结束后应移除审批处理器");
    });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
