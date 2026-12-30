import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import { BOT, conversation, waitForTurns } from "../../fixtures/web-harness.ts";

function systemOf(request: CompletionRequest): string {
  return request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
}

const SESSION_STATE_JSON = JSON.stringify({
  currentTopic: "测试",
  openCommitments: [],
  constraints: [],
  decisions: [],
  pendingQuestions: [],
  corrections: [],
  nextAction: "",
});

test("web: 稳定问题走直接回答通道，一次模型调用、无工具、无旧上下文", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-direct-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      id: "direct",
      async *complete(request) {
        requests.push(request);
        const system = systemOf(request);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield { type: "text", delta: SESSION_STATE_JSON };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "ok" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "三次握手用于建立可靠连接。" };
        yield { type: "done", stopReason: "end" };
      },
    };
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxSteps: 8, maxToolCalls: 16 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "什么是 TCP 三次握手？", clientTurnId: "ct-direct-1" }),
    });
    assert.equal(response.status, 202);
    const snap = await waitForTurns(server, headers, 1);
    const turn = snap.turns[0] as {
      status: string;
      executionMode?: string;
      tools: unknown[];
      assistant?: { content: string };
    };
    assert.equal(turn.status, "done");
    assert.equal(turn.executionMode, "direct");
    assert.equal(turn.tools.length, 0);
    assert.match(turn.assistant?.content ?? "", /三次握手/);

    const modelRequest = requests.find((request) => !systemOf(request).includes("fact proposals"));
    assert.ok(modelRequest);
    assert.equal(modelRequest!.tools.length, 0);
    assert.equal(modelRequest!.messages.length, 2);

    // 会话原始消息已经追加进 Penro 风格事件日志（只追加，不依赖窗口快照）
    const eventsLog = await readFile(
      path.join(dataDir, "context", "main", "events.jsonl"),
      "utf8",
    );
    const events = eventsLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; role?: string; content?: string });
    assert.equal(events.some((event) => event.type === "message" && event.role === "user" && event.content === "什么是 TCP 三次握手？"), true);
    assert.equal(events.some((event) => event.type === "message" && event.role === "assistant" && (event.content ?? "").includes("三次握手")), true);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 委派任务只回复文字不调用工具时判定未验证，退回一次后失败", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-unverified-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    let helperCalls = 0;
    let mainCalls = 0;
    class LazyHelperProvider implements Provider {
      readonly id = "lazy-helper";
      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system = systemOf(request);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield { type: "text", delta: SESSION_STATE_JSON };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "ok" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# Helper")) {
          helperCalls += 1;
          yield { type: "text", delta: "看过了，目录里没有问题。" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        mainCalls += 1;
        if (mainCalls === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_lazy_delegate",
              name: "bot_delegate",
              arguments: JSON.stringify({ to: "Helper", task: "看一下当前目录" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "已让 Helper 查看目录。" };
        yield { type: "done", stopReason: "end" };
      }
    }
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new LazyHelperProvider(),
      overrides: { maxSteps: 6, maxToolCalls: 12 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);

    const sent = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "让 Helper 帮我看下目录", clientTurnId: "ct-lazy-1" }),
    });
    assert.equal(sent.status, 202);

    // 委派结果自动挂到后台事项，最终验收失败写入 delegation_result（done=false）
    let matterId: string | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const matters = await server.manager.matterList({ includeBackground: true, includeClosed: true });
      matterId = matters.matters.find((item) => item.title.includes("看一下当前目录"))?.id;
      if (matterId) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(matterId, "delegation should create a background matter");
    let delegationResult: { done?: boolean; summary?: string } | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const detail = await server.manager.matterDetail(matterId!);
      const event = detail.events.find((item) => item.type === "delegation_result");
      if (event?.data) {
        delegationResult = event.data as { done?: boolean; summary?: string };
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(delegationResult, "delegation result should be recorded on the matter");
    assert.equal(delegationResult!.done, false);
    assert.match(delegationResult!.summary ?? "", /没有实际调用|未验证/);

    const helperSnap = await conversation(server, headers, "/api/bots/helper");
    const helperTurns = helperSnap.turns as Array<{ tools: unknown[] }>;
    assert.equal(helperCalls, 2, "首次未验证后退回一次，不无限重试");
    assert.equal(helperTurns.length, 2);
    assert.equal(helperTurns.every((turn) => turn.tools.length === 0), true);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 事件日志投影 + context_fold + 硬安全阀前原始内容可按 ctx: ID 读回", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-context-core-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    let firstUserId = "";
    let firstAssistantId = "";
    let intraTurnHintSeen = false;
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      id: "context-core-e2e",
      async *complete(request) {
        requests.push(request);
        const system = systemOf(request);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield { type: "text", delta: SESSION_STATE_JSON };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "ok" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (
          request.messages.some(
            (message) =>
              message.role === "user" && String(message.content).includes("上下文整理·回合内"),
          )
        ) {
          intraTurnHintSeen = true;
        }
        const real = request.messages.filter(
          (message) =>
            !(
              message.role === "user" &&
              String(message.content).startsWith("以下是系统注入的上下文")
            ),
        );
        const lastUser = [...real].reverse().find((message) => message.role === "user");
        const userText = String(lastUser?.content ?? "");
        const toolMessages = real.filter((message) => message.role === "tool");
        const lastTool = toolMessages.at(-1);
        const lastToolCallId = (lastTool as { toolCallId?: string } | undefined)?.toolCallId;
        if (userText.includes("第一轮背景")) {
          yield { type: "text", delta: "背景材料：" + "A".repeat(9_000) };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (userText.includes("继续处理第二阶段")) {
          yield { type: "text", delta: "阶段二材料：" + "B".repeat(9_000) };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (userText.includes("整理当前进展")) {
          // 上下文地图应已随请求注入，并且包含可折叠范围
          const injected = request.messages.some(
            (message) =>
              message.role === "user" &&
              String(message.content).includes("<context_map>") &&
              String(message.content).includes(firstUserId),
          );
          if (!injected) {
            yield { type: "text", delta: "没有收到上下文地图" };
            yield { type: "done", stopReason: "end" };
            return;
          }
          if (lastToolCallId !== "call_context_fold") {
            yield {
              type: "tool_call",
              call: {
                id: "call_context_fold",
                name: "context_fold",
                arguments: JSON.stringify({
                  edits: [
                    {
                      start_id: firstUserId,
                      end_id: firstAssistantId,
                      text: "第一轮背景摘要：项目代号 ABC-42；细节已归档可读回。",
                    },
                  ],
                }),
              },
            };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          if (!String(lastTool?.content ?? "").includes('"status":"folded"')) {
            yield { type: "text", delta: "折叠失败" };
            yield { type: "done", stopReason: "end" };
            return;
          }
          yield { type: "text", delta: "已整理当前进展。" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (userText.includes("刚才折叠后项目代号是什么")) {
          if (lastToolCallId !== "call_read_ctx") {
            yield {
              type: "tool_call",
              call: {
                id: "call_read_ctx",
                name: "read",
                arguments: JSON.stringify({ path: "ctx:" + firstUserId, limit: 20 }),
              },
            };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          const content = String(lastTool?.content ?? "");
          yield {
            type: "text",
            delta: content.includes("ABC-42") ? "项目代号是 ABC-42" : "没有读到原始内容",
          };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "ok" };
        yield { type: "done", stopReason: "end" };
      },
    };
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxSteps: 8, maxToolCalls: 16 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const eventsFile = path.join(dataDir, "context", "main", "events.jsonl");

    const send = async (input: string, index: number) => {
      const response = await fetch(server!.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: `ct-context-${index}` }),
      });
      assert.equal(response.status, 202);
      return await waitForTurns(server!, headers, index);
    };

    await send("请记住项目代号 ABC-42，这是第一轮背景", 1);
    await send("继续处理第二阶段", 2);
    const events = (await readFile(eventsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; id: string; role?: string; content?: string });
    const firstUser = events.find((event) => event.type === "message" && event.role === "user");
    const firstAssistant = events.find((event) => event.type === "message" && event.role === "assistant");
    assert.ok(firstUser && firstAssistant);
    firstUserId = firstUser!.id;
    firstAssistantId = firstAssistant!.id;

    const third = await send("整理当前进展", 3);
    assert.match(
      third.turns[2]?.assistant?.content ?? "",
      /已整理当前进展/,
    );
    // 同回合 context_fold 后下一次模型请求立即应用投影，不必等到下一用户回合
    const sameTurnAfterFold = requests
      .filter(
        (request) =>
          request.messages.some((message) => String(message.content).includes("整理当前进展")) &&
          request.messages.some(
            (message) =>
              message.role === "tool" && String(message.content).includes('"status":"folded"'),
          ),
      )
      .at(-1);
    assert.ok(sameTurnAfterFold, "折叠后同回合应还有一次模型请求");
    assert.match(JSON.stringify(sameTurnAfterFold!.messages), /context_summary/);
    assert.equal(
      sameTurnAfterFold!.messages.some(
        (message) =>
          message.role === "assistant" &&
          String(message.content).includes("A".repeat(9_000)),
      ),
      false,
    );
    const fourth = await send("刚才折叠后项目代号是什么", 4);
    assert.equal(fourth.turns[3]?.assistant?.content, "项目代号是 ABC-42");
    assert.equal(intraTurnHintSeen, true, "工具批次后应有一次临时回合内上下文地图提示");

    // 第四轮请求里已应用 fold 投影：旧长原文不再出现，而是摘要节点
    const fourthRequest = requests.filter((request) =>
      request.messages.some((message) => String(message.content).includes("刚才折叠后项目代号是什么")),
    ).at(-1);
    assert.ok(fourthRequest, "fourth request should exist");
    const historyText = JSON.stringify(fourthRequest!.messages);
    assert.match(historyText, /context_summary/);
    assert.match(historyText, /第一轮背景摘要/);
    // 原始旧消息已从投影窗口移除（读回工具结果/临时地图标题里出现线索是允许的）
    assert.equal(
      fourthRequest!.messages.some(
        (message) =>
          message.role === "user" &&
          String(message.content).startsWith("请记住项目代号 ABC-42，这是第一轮背景"),
      ),
      false,
    );
    assert.equal(
      fourthRequest!.messages.some(
        (message) =>
          message.role === "assistant" &&
          String(message.content).includes("A".repeat(9_000)),
      ),
      false,
    );

    // 事件日志保留 fold 事件与全部原始消息；按 ctx: ID 能精确读回旧原文
    const afterEvents = (await readFile(eventsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; id?: string });
    assert.ok(afterEvents.some((event) => event.type === "fold"));
    assert.ok(afterEvents.some((event) => event.type === "message" && event.id === firstUserId));
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 接近窗口硬上限时宿主自动折叠旧上下文，硬安全阀不依赖模型响应", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-context-valve-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    let modelCalls = 0;
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      id: "context-valve-e2e",
      async *complete(request) {
        requests.push(request);
        const system = systemOf(request);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield { type: "text", delta: SESSION_STATE_JSON };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "ok" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        modelCalls += 1;
        if (modelCalls === 1) {
          yield { type: "text", delta: "不可折叠原文：" + "X".repeat(9_000) };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "继续完成" };
        yield { type: "done", stopReason: "end" };
      },
    };
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 1_000, maxSteps: 6, maxToolCalls: 12 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const send = async (input: string, index: number) => {
      const response = await fetch(server!.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: `ct-valve-${index}` }),
      });
      assert.equal(response.status, 202);
      return await waitForTurns(server!, headers, index);
    };
    await send("请处理超长任务背景", 1);
    await send("继续下一步", 2);
    await send("再继续", 3);

    const events = (await readFile(path.join(dataDir, "context", "main", "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; reason?: string });
    assert.equal(
      events.some(
        (event) =>
          event.type === "fold" &&
          (event.reason === "auto_compact" || event.reason === "hard_safety_valve"),
      ),
      true,
      "窗口超限应由宿主自动折叠旧上下文，必要时硬安全阀兜底，不依赖模型响应",
    );
    const thirdRequest = requests.filter((request) =>
      request.messages.some((message) => String(message.content).includes("再继续")),
    ).at(-1);
    assert.ok(thirdRequest);
    const text = JSON.stringify(thirdRequest!.messages);
    assert.match(text, /上下文已自动压缩|窗口硬上限安全阀/);
    assert.equal(text.includes("X".repeat(9_000)), false);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @提及同样走任务验收，不干活不能算完成", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-unverified-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "demo.txt"), "demo\n");
    let helperCalls = 0;
    const provider: Provider = {
      id: "lazy-mention",
      async *complete(request) {
        const system = systemOf(request);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield { type: "text", delta: SESSION_STATE_JSON };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# Helper")) {
          helperCalls += 1;
          yield { type: "text", delta: "目录看过了，没有问题。" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "ok" };
        yield { type: "done", stopReason: "end" };
      },
    };
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxSteps: 6, maxToolCalls: 12 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);

    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@Helper 看一下当前目录", clientTurnId: "ct-mention-lazy-1" }),
    });
    assert.equal(routed.status, 202);

    let shadow:
      | { status: string; errorCode?: string; assistant?: { content: string } }
      | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const snap = await conversation(server, headers);
      shadow = (
        snap.turns as Array<{
          status: string;
          errorCode?: string;
          assistant?: { content: string };
          forwardedTo?: string;
        }>
      ).find((turn) => turn.forwardedTo === "helper") as typeof shadow;
      if (shadow && shadow.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(shadow, "mention shadow turn should finish");
    assert.equal(shadow!.status, "failed");
    assert.equal(shadow!.errorCode, "EXECUTION_UNVERIFIED");
    assert.match(shadow!.assistant?.content ?? "", /没有实际调用|未验证/);
    assert.equal(helperCalls, 2, "@ 提及与 bot_delegate 共用同一套验收与一次退回");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
