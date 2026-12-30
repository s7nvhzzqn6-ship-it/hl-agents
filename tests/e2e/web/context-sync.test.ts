import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { authCookie, BOT, config, waitForTurns } from "../../fixtures/web-harness.ts";

test("web: 重置会话同时清空上下文事件日志，旧历史不会在下一轮复活", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-context-reset-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      id: "context-reset",
      async *complete(request): AsyncIterable<ProviderEvent> {
        requests.push(request);
        const system = request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("structured session state")) {
          yield {
            type: "text",
            delta: JSON.stringify({
              currentTopic: "",
              openCommitments: [],
              constraints: [],
              decisions: [],
              pendingQuestions: [],
              corrections: [],
              nextAction: "",
            }),
          };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "ack" };
        yield { type: "done", stopReason: "end" };
      },
    };
    server = await startWebServer({
      config: { ...config(workspace), maxSteps: 8, maxToolCalls: 16 },
      provider,
      allowBash: false,
      dataDir,
      botsDir: path.join(dataDir, "bots-registry"),
      port: 0,
    });
    const srv = server;
    const headers = { "Content-Type": "application/json", Cookie: await authCookie(srv) };
    const send = async (input: string, clientTurnId: string) => {
      const response = await fetch(srv.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId }),
      });
      assert.equal(response.status, 202);
    };

    await send("请记住唯一代号 RESET-SECRET-42", "ct-reset-1");
    await waitForTurns(srv, headers, 1);

    const reset = await fetch(srv.url + BOT + "/conversation/reset", {
      method: "POST",
      headers,
      body: JSON.stringify({ archive: false }),
    });
    assert.equal(reset.status, 200);

    await send("现在总结一下", "ct-reset-2");
    await waitForTurns(srv, headers, 1);
    const second = [...requests]
      .reverse()
      .find((request) => request.messages.some((message) => message.content === "现在总结一下"));
    assert.ok(second, "reset 后应发出新一轮模型请求");
    assert.equal(
      JSON.stringify(second!.messages).includes("RESET-SECRET-42"),
      false,
      "重置后的事件日志投影不能复活旧历史",
    );
    const eventsFile = await readFile(path.join(dataDir, "context", "main", "events.jsonl"), "utf8");
    assert.equal(eventsFile.includes("RESET-SECRET-42"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
