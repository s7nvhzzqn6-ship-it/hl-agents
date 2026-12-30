import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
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

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  private readonly script: ProviderEvent[][];

  constructor(script: ProviderEvent[][]) {
    this.script = script.map((turn) => [...turn]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const next = this.script.shift();
    if (!next) throw new Error("ScriptedProvider: no scripted turn left");
    for (const event of next) yield event;
  }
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

    const detailResponse = await fetch(
      server.url + BOT + "/learning/traces/" + encodeURIComponent(started.turnId),
      { headers },
    );
    assert.equal(detailResponse.status, 200);
    const detail = (await detailResponse.json()) as {
      trace: { turnId: string; user: string; tools: unknown[] } | null;
    };
    assert.equal(detail.trace?.turnId, started.turnId);
    assert.ok(!detail.trace?.user.includes("sk-abcdef"));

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

test("web learning: failed turn is reflected into knowledge and recalled next turn", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-reflect-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_missing",
            name: "read",
            arguments: JSON.stringify({ path: "missing.txt" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      reply("读取失败，需要先确认文件存在。"),
      // AI 在环：先轻度诊断（升级深度），再深度复盘写出 pitfall。
      reply(
        JSON.stringify({
          verdict: "bad",
          reason: "工具读取失败，需沉淀坑",
          metrics: [{ name: "result", verdict: "bad", reason: "读取失败", evidence: {} }],
          recommendDeep: true,
          evidenceSufficient: true,
        }),
      ),
      reply(
        JSON.stringify({
          selfAssessment: { outcome: "partial", issues: ["文件不存在"] },
          lessons: [
            {
              kind: "pitfall",
              title: "读取 missing.txt 失败",
              confidence: "high",
              tags: ["read"],
              body: [
                "## 现象",
                "读取 `missing.txt` 时报 ENOENT。",
                "## 原因",
                "工作区里没有这个文件。",
                "## 正确做法",
                "先运行 `ls` 确认文件存在，或用 `cat missing.txt` 前先创建文件。",
                "## 验证",
                "确认命令退出码为 0。",
              ].join("\n"),
            },
          ],
        }),
      ),
      reply("先确认文件存在再读取。"),
    ]);
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    const manager = server.manager as unknown as { models: Array<{ name: string }> };
    const learningModel = manager.models[0]?.name ?? "fake";
    const configured = await fetch(server.url + BOT + "/learning/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ model: learningModel }),
    });
    assert.equal(configured.status, 200);

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "读取 missing.txt 并处理", clientTurnId: "ct-reflect-1" }),
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, headers, 1);

    const indexFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "knowledge",
      "INDEX.md",
    );
    await waitForFile(indexFile, "knowledge index", (text) =>
      text.includes("读取 missing.txt 失败"),
    );
    const reflectRequest = provider.requests.find((request) =>
      String(request.messages[0]?.content ?? "").includes("任务复盘员"),
    );
    assert.equal(reflectRequest?.model, learningModel);

    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "读取 missing.txt 失败了怎么办", clientTurnId: "ct-reflect-2" }),
    });
    assert.equal(second.status, 202);
    await waitForTurns(server, headers, 2);

    const last = provider.requests.at(-1);
    const userMessage = last?.messages.filter((message) => message.role === "user").at(-1);
    assert.match(userMessage?.content ?? "", /自动召回的经验/);
    assert.match(userMessage?.content ?? "", /读取 missing\.txt 失败/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web learning: knowledge switch disables reflection and recall", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-learning-off-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call-off",
            name: "bash",
            arguments: JSON.stringify({ command: "node missing.js" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      reply("第一次完成"),
      reply("第二次完成"),
    ]);
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const patched = await fetch(server.url + BOT + "/learning/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ knowledge: false }),
    });
    assert.equal(patched.status, 200);

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "跑一下 missing.js", clientTurnId: "ct-off-1" }),
    });
    assert.equal(first.status, 202);
    const started = (await first.json()) as { turnId: string };
    await waitForTurns(server, headers, 1);
    await waitForFile(
      path.join(
        dataDir,
        "bots-registry",
        "main",
        "learning",
        "traces",
        started.turnId + ".json",
      ),
      "turn trace",
      (text) => text.includes('"turnId"'),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const view = (await (await fetch(server.url + BOT + "/learning", { headers })).json()) as {
      audit: unknown[];
    };
    assert.deepEqual(view.audit, []);
    const index = await readFile(
      path.join(dataDir, "bots-registry", "main", "knowledge", "INDEX.md"),
      "utf8",
    ).catch(() => "");
    assert.doesNotMatch(index, /missing\.js/);

    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "再跑一下 missing.js", clientTurnId: "ct-off-2" }),
    });
    assert.equal(second.status, 202);
    await waitForTurns(server, headers, 2);
    const userMessage = provider.requests.at(-1)?.messages
      .filter((message) => message.role === "user")
      .at(-1);
    assert.doesNotMatch(userMessage?.content ?? "", /自动召回的经验/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web learning: exposes state, config switch and SOUL rollback API", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-learning-api-"));
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, path.join(workspace, "web"), new FakeProvider([reply("ok")]));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const viewResponse = await fetch(server.url + BOT + "/learning", { headers });
    assert.equal(viewResponse.status, 200);
    const view = (await viewResponse.json()) as {
      config: {
        rules: boolean;
        autoSkills: boolean;
        callBudget: number;
        tokenBudget: number;
        model: string;
      };
      budget: { count: number; tokens: number; callLimit: number; tokenLimit: number };
      effect: {
        docs: number;
        active: number;
        draft: number;
        recalls: number;
        successes: number;
        failures: number;
      };
      rules: unknown[];
      promotions: unknown[];
      traces: unknown[];
      audit: unknown[];
      deadLetters: unknown[];
      soul: { managed: number; snapshots: number; rules: unknown[] };
    };
    assert.deepEqual(view.config, {
      knowledge: true,
      rules: true,
      autoSkills: true,
      callBudget: 20,
      tokenBudget: 100_000,
      model: "",
    });
    assert.equal(view.budget.count, 0);
    assert.equal(view.budget.tokens, 0);
    assert.equal(view.budget.callLimit, 20);
    assert.equal(view.budget.tokenLimit, 100_000);
    assert.deepEqual(view.effect, {
      docs: 0,
      active: 0,
      draft: 0,
      recalls: 0,
      successes: 0,
      failures: 0,
    });
    assert.deepEqual(view.soul.rules, []);
    assert.deepEqual(view.traces, []);
    assert.deepEqual(view.rules, []);
    assert.deepEqual(view.promotions, []);
    assert.deepEqual(view.audit, []);
    assert.deepEqual(view.deadLetters, []);
    assert.equal(view.soul.managed, 0);

    // 死信条目来自整合队列，其 payload 可能含用户原话；视图只能暴露 id 摘要。
    interface QueueItem {
      id: string;
      type: string;
      createdAt: string;
      payload: Record<string, unknown>;
      attempts?: number;
      lastError?: string;
      nextAttemptAt?: string;
      status?: string;
    }
    const manager = server.manager as unknown as {
      consolidation: {
        enqueue(
          botId: string,
          input: { type: string; payload: Record<string, unknown> },
        ): Promise<QueueItem>;
        markFailed(botId: string, item: QueueItem, error: unknown): Promise<QueueItem>;
      };
      learningRules: {
        upsert(
          botId: string,
          drafts: Array<{ trigger: string; action: string }>,
          turnId: string,
        ): Promise<{ created: Array<{ id: string }> }>;
      };
    };
    const secret = "只应留在队列里的用户原话-设置页不应显示";
    let dead = await manager.consolidation.enqueue("main", {
      type: "turn",
      payload: {
        userContent: secret,
        userMessageId: "msg-dead-letter",
        occurredAt: new Date().toISOString(),
        topic: "",
      },
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      dead = await manager.consolidation.markFailed("main", dead, new Error("boom"));
    }
    const withDeadResponse = await fetch(server.url + BOT + "/learning", { headers });
    assert.equal(withDeadResponse.status, 200);
    const withDeadText = await withDeadResponse.text();
    assert.ok(!withDeadText.includes(secret), "死信视图不得返回用户原话");
    assert.ok(!withDeadText.includes('"payload"'), "死信视图不得返回队列原始 payload");
    const withDead = JSON.parse(withDeadText) as {
      deadLetters: Array<{ type: string; detail?: string }>;
    };
    assert.ok(
      withDead.deadLetters.some(
        (item) => item.type === "turn" && item.detail === "消息 msg-dead-letter",
      ),
    );

    const retried = await fetch(
      server.url + BOT + "/learning/dead-letters/" + encodeURIComponent(dead.id) + "/retry",
      { method: "POST", headers },
    );
    assert.equal(retried.status, 200);
    const afterRetry = (await (
      await fetch(server.url + BOT + "/learning", { headers })
    ).json()) as { deadLetters: unknown[] };
    assert.deepEqual(afterRetry.deadLetters, []);

    let doomed = await manager.consolidation.enqueue("main", {
      type: "reflect",
      payload: { turnId: "turn-dead-delete" },
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      doomed = await manager.consolidation.markFailed("main", doomed, new Error("boom"));
    }
    const deleted = await fetch(
      server.url + BOT + "/learning/dead-letters/" + encodeURIComponent(doomed.id),
      { method: "DELETE", headers },
    );
    assert.equal(deleted.status, 200);
    const afterDelete = (await (
      await fetch(server.url + BOT + "/learning", { headers })
    ).json()) as { deadLetters: unknown[] };
    assert.deepEqual(afterDelete.deadLetters, []);

    const createdRule = await manager.learningRules.upsert(
      "main",
      [{ trigger: "处理测试任务", action: "先用 `ls` 查看工作区再继续。" }],
      "turn-rule-api",
    );
    const ruleId = createdRule.created[0]?.id;
    assert.ok(ruleId);
    const retired = await fetch(
      server.url + BOT + "/learning/rules/" + encodeURIComponent(ruleId!) + "/retire",
      { method: "POST", headers },
    );
    assert.equal(retired.status, 200);
    const afterRetire = (await (
      await fetch(server.url + BOT + "/learning", { headers })
    ).json()) as { rules: Array<{ id: string; status: string }> };
    assert.equal(afterRetire.rules.find((rule) => rule.id === ruleId)?.status, "retired");

    const patched = await fetch(server.url + BOT + "/learning/config", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        rules: false,
        knowledge: false,
        callBudget: -1,
        tokenBudget: -1,
        model: "fake",
      }),
    });
    assert.equal(patched.status, 200);
    const config = (await patched.json()) as {
      knowledge: boolean;
      rules: boolean;
      autoSkills: boolean;
      callBudget: number;
      tokenBudget: number;
      model: string;
    };
    assert.deepEqual(config, {
      knowledge: false,
      rules: false,
      autoSkills: true,
      callBudget: -1,
      tokenBudget: -1,
      model: "fake",
    });
    const reread = await fetch(server.url + BOT + "/learning", { headers });
    assert.deepEqual(((await reread.json()) as { config: unknown }).config, config);

    const rollback = await fetch(server.url + BOT + "/learning/soul-rollback", {
      method: "POST",
      headers,
    });
    assert.equal(rollback.status, 200);
    assert.equal(((await rollback.json()) as { result: unknown }).result, null);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
