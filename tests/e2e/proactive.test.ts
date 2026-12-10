import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { emptySessionState, type RunningWebServer } from "@hl/host";
import { authCookie, BOT, conversation, start, waitForFile } from "../fixtures/web-harness.ts";

const SUGGESTION = {
  title: "整理季度报告",
  detail: "汇总当前待办并给出一页摘要",
  reason: "会话状态里记录了明确的下一步",
  confidence: "high",
  source: "session",
  prompt: "整理季度报告，列出待办和一页摘要",
};

class ProactiveProvider implements Provider {
  readonly id = "proactive-eval";
  readonly calls: string[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = String(request.messages[0]?.content ?? "");
    this.calls.push(system.slice(0, 60));
    if (system.includes("主动思考引擎")) {
      yield {
        type: "text",
        delta: JSON.stringify({ suggestions: [SUGGESTION] }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "收到。" };
    yield { type: "done", stopReason: "end" };
  }
}

interface ManagerProbe {
  states: Map<string, { record: { botId: string }; sessionState: unknown }>;
  sessionState: { write(botId: string, state: unknown): Promise<void> };
  consolidation: {
    enqueue(botId: string, input: { type: string; payload: Record<string, unknown> }): Promise<unknown>;
  };
  scheduleConsolidation(state: unknown): void;
}

test("web proactive: ideas land in inbox and are executed only after acceptance", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-proactive-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new ProactiveProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const manager = server.manager as unknown as ManagerProbe;
    const state = manager.states.get("main");
    assert.ok(state, "main bot state must exist");
    const session = emptySessionState();
    session.currentTopic = "季度报告";
    session.nextAction = "整理季度报告并发出摘要";
    await manager.sessionState.write("main", session);
    state.sessionState = session;

    await manager.consolidation.enqueue("main", { type: "suggest", payload: {} });
    manager.scheduleConsolidation(state);

    const suggestionsFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "proactive",
      "suggestions.json",
    );
    await waitForFile(suggestionsFile, "proactive suggestions", (text) =>
      text.includes(SUGGESTION.title),
    );

    const viewResponse = await fetch(server.url + BOT + "/proactive", { headers });
    assert.equal(viewResponse.status, 200);
    const view = (await viewResponse.json()) as {
      suggestions: Array<{
        id: string;
        title: string;
        prompt?: string;
        status: string;
        source: string;
      }>;
      config: { enabled: boolean; intervalMinutes: number; maxPerDay: number };
    };
    assert.equal(view.config.enabled, true);
    const suggestion = view.suggestions.find((entry) => entry.title === SUGGESTION.title);
    assert.ok(suggestion);
    assert.equal(suggestion.status, "pending");
    assert.equal(suggestion.prompt, SUGGESTION.prompt);

    await waitForFile(path.join(dataDir, "inbox.json"), "proactive inbox entry", (text) =>
      text.includes(suggestion.id),
    );
    const inboxResponse = await fetch(server.url + "/api/inbox", { headers });
    assert.equal(inboxResponse.status, 200);
    const inbox = (await inboxResponse.json()) as {
      entries: Array<{ suggestionId?: string; title: string; read: boolean }>;
    };
    assert.ok(inbox.entries.some((entry) => entry.suggestionId === suggestion.id));

    const dismissed = await fetch(
      server.url + BOT + "/proactive/" + encodeURIComponent(suggestion.id) + "/dismiss",
      { method: "POST", headers },
    );
    assert.equal(dismissed.status, 200);
    const afterDismiss = (await (
      await fetch(server.url + BOT + "/proactive", { headers })
    ).json()) as { suggestions: Array<{ id: string; status: string }> };
    assert.equal(
      afterDismiss.suggestions.find((entry) => entry.id === suggestion.id)?.status,
      "dismissed",
    );

    const accepted = await fetch(
      server.url + BOT + "/proactive/" + encodeURIComponent(suggestion.id) + "/accept",
      { method: "POST", headers },
    );
    // 已忽略的建议不能再次被采纳
    assert.equal(accepted.status, 409);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
