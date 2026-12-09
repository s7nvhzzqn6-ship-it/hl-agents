import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import {
  authCookie,
  BOT,
  conversation,
  start,
  waitForFile,
  waitForTurns,
} from "../fixtures/web-harness.ts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function reply(text: string): ProviderEvent[] {
  return [
    { type: "text", delta: text },
    { type: "done", stopReason: "end" },
  ];
}

test("web learning: writes a redacted trace and records replay feedback", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-learning-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([reply("第一轮完成"), reply("重跑完成")]),
    );
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "用 sk-abcdefghijklmnopqrstuvwxyz012345 跑一下", clientTurnId: "ct-learn-1" }),
    });
    assert.equal(first.status, 202);
    const started = (await first.json()) as { turnId: string };
    await waitForTurns(server, headers, 1);

    const traceFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "learning",
      "traces",
      started.turnId + ".json",
    );
    const traceText = await waitForFile(traceFile, "turn trace", (text) =>
      text.includes('"turnId"'),
    );
    const trace = JSON.parse(traceText) as {
      steps: number;
      status: string;
      user: string;
      source: string;
    };
    assert.equal(trace.status, "done");
    assert.equal(trace.source, "user");
    assert.ok(trace.steps >= 1);
    assert.ok(!traceText.includes("sk-abcdef"));

    const replay = await fetch(
      server.url + BOT + "/turns/" + encodeURIComponent(started.turnId) + "/replay",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "重跑一次", clientTurnId: "ct-learn-replay" }),
      },
    );
    assert.equal(replay.status, 202);
    await waitForTurns(server, headers, 1);

    const feedbackFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "learning",
      "feedback.jsonl",
    );
    const feedback = await waitForFile(feedbackFile, "learning feedback", (text) =>
      text.includes('"type":"replayed"'),
    );
    assert.match(feedback, new RegExp(started.turnId));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
