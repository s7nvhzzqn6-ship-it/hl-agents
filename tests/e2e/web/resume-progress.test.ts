import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { ProviderError } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import { BOT, waitForFile, waitForTurns } from "../../fixtures/web-harness.ts";

class BlockThenContinueProvider implements Provider {
  readonly id: string;
  readonly requests: CompletionRequest[] = [];
  private readonly mode: "block" | "continue";
  private mainCalls = 0;

  constructor(id: string, mode: "block" | "continue") {
    this.id = id;
    this.mode = mode;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    // 后台摘要/事实抽取调用不参与脚本
    if (request.tools.length === 0) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.requests.push(request);
    if (this.mode === "continue") {
      yield { type: "text", delta: "continued from saved progress" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.mainCalls += 1;
    if (this.mainCalls === 1) {
      yield {
        type: "tool_call",
        call: {
          id: "call-write-note",
          name: "write",
          arguments: JSON.stringify({ path: "note.txt", content: "hello progress" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    throw new ProviderError(
      "DeepSeek 拒绝本次请求：内容未通过上游安全审核（网关规则拦截），模型未被调用。",
      400,
      false,
      "CONTENT_BLOCKED",
      undefined,
      {
        guardrail: "egress-block-guard",
        mode: "pre_call",
        reason: "Content blocked: plain_ftp pattern detected",
      },
    );
  }
}

test("web: 内容拦截轮次保留每一步进度，换模型后说‘继续’从断点接上", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-resume-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const firstProvider = new BlockThenContinueProvider("blocking-model", "block");
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: firstProvider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    let cookie = host!.cookie;
    let headers = { "Content-Type": "application/json", Cookie: cookie };

    const started = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "监听 7.38 编译产物并用 tftp 更新到 188.213，然后重启",
        clientTurnId: "ct-blocked-task",
      }),
    });
    assert.equal(started.status, 202);

    const failed = await waitForTurns(server, headers, 1);
    assert.equal(failed.turns[0]?.status, "failed");
    assert.equal(
      (failed.turns[0] as unknown as { errorCode?: string }).errorCode,
      "CONTENT_BLOCKED",
    );

    const conversationFile = path.join(dataDir, "bots", "main", "conversation.json");
    // waitForTurns 只保证内存状态已结束；并行跑测试时 saveNow 落盘可能稍慢，等失败备注写入后再断言。
    const savedText = await waitForFile(conversationFile, "saved failed-turn progress", (text) => {
      try {
        const record = JSON.parse(text) as { messages?: Array<{ role?: string; content?: string }> };
        return Boolean(
          record.messages?.some(
            (message) =>
              message.role === "assistant" &&
              typeof message.content === "string" &&
              message.content.includes("[上一轮未完成]"),
          ),
        );
      } catch {
        return false;
      }
    });
    const saved = JSON.parse(savedText) as {
      messages: Array<{
        role: string;
        content: string;
        toolCalls?: Array<{ name: string; arguments: string }>;
        toolCallId?: string;
      }>;
    };
    // 原任务和工具步骤都还在；FTP 触发词已脱敏，不会再次触发网关
    const bodyText = JSON.stringify(saved.messages.filter((message) => message.role !== "system"));
    assert.doesNotMatch(bodyText, /tftp/i);
    assert.match(bodyText, /文件传输/);
    assert.ok(saved.messages.some((message) => message.role === "user" && message.content.includes("188.213")));
    assert.ok(saved.messages.some((message) => message.toolCalls?.some((call) => call.name === "write")));
    assert.ok(saved.messages.some((message) => message.role === "tool" && message.content.includes("note.txt")));
    const failureNote = saved.messages.find(
      (message) => message.role === "assistant" && message.content.includes("[上一轮未完成]"),
    );
    assert.ok(failureNote);
    assert.match(failureNote.content, /任务目标：/);
    assert.match(failureNote.content, /最近步骤/);
    assert.match(failureNote.content, /不要从头重做/);

    // 模拟换模型：关掉旧 server，用另一个 provider 重新加载同一份会话数据
    await host!.close();
    server = null;
    const nextProvider = new BlockThenContinueProvider("new-model", "continue");
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: nextProvider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    cookie = host!.cookie;
    headers = { "Content-Type": "application/json", Cookie: cookie };

    const resumed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "继续", clientTurnId: "ct-continue-task" }),
    });
    assert.equal(resumed.status, 202);
    const done = await waitForTurns(server, headers, 2);
    assert.equal(done.turns[1]?.status, "done");
    assert.match(done.turns[1]?.assistant?.content ?? "", /continued from saved progress/);

    const request = nextProvider.requests[0];
    assert.ok(request, "新模型应收到请求");
    const requestText = JSON.stringify(request.messages);
    assert.match(requestText, /监听 7\.38 编译产物/);
    assert.match(requestText, /note\.txt/);
    assert.match(requestText, /继续上一轮未完成的任务/);
    assert.match(requestText, /不要从头重做/);
    assert.doesNotMatch(requestText, /tftp/i);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
