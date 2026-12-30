import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { ProviderEvent } from "@hl/ai";

async function start(dir: string, script: ProviderEvent[][] = []) {
  return startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace: path.join(dir, "ws"),
      maxSteps: 4,
      maxToolCalls: 4,
      configPath: null,
    },
    provider: new FakeProvider(script),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
}

type MatterView = {
  id: string;
  number: number;
  status: string;
  title: string;
  question?: { id: string; questions: Array<{ id: string }> };
  version: number;
};
type Today = {
  counts: { needsYou: number; following: number };
  needsYou: Array<{ source: string; matterId?: string; title: string; question?: unknown }>;
  following: MatterView[];
  digest: { summary: string };
};

test("matters API：创建 → 提问进入今天 → 回答唤醒助理 → 完成后离开列表", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-matters-api-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const script: ProviderEvent[][] = [
    [{ type: "text", delta: "好的，我按你选的方案继续办。" }, { type: "done", stopReason: "end" }],
  ];
  server = await start(dir, script);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };

  const createdRes = await fetch(base + "/api/matters", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "换护照", doneMeans: "拿到新护照并确认信息无误", botId: "main" }),
  });
  assert.equal(createdRes.status, 201);
  const { matter } = (await createdRes.json()) as { matter: MatterView };
  assert.equal(matter.status, "planned");

  let today = (await (await fetch(base + "/api/today")).json()) as Today;
  assert.equal(today.counts.following, 1);
  assert.equal(today.following[0]?.id, matter.id);

  // 提问 → 进入 needs_you，浮出到“等你决定”
  const askRes = await fetch(base + "/api/matters/" + matter.id + "/ask", {
    method: "POST",
    headers,
    body: JSON.stringify({
      context: "换护照需要你选办理方式",
      questions: [
        {
          prompt: "想去哪里办？",
          options: [{ label: "就近出入境大厅", recommended: true }, { label: "线上预约邮寄" }],
        },
      ],
    }),
  });
  assert.equal(askRes.status, 200);
  const asked = ((await askRes.json()) as { matter: MatterView }).matter;
  assert.equal(asked.status, "needs_you");
  today = (await (await fetch(base + "/api/today")).json()) as Today;
  assert.equal(today.counts.needsYou, 1);
  assert.ok(today.needsYou.some((entry) => entry.matterId === matter.id && entry.question));
  const botsAfterAsk = (await (await fetch(base + "/api/bots")).json()) as Array<{ id: string; needsYou?: number; following?: number; currentMatter?: { id: string } }>;
  const mainAfterAsk = botsAfterAsk.find((entry) => entry.id === "main");
  assert.equal(mainAfterAsk?.needsYou, 1);
  assert.equal(mainAfterAsk?.following, 0);
  assert.equal(mainAfterAsk?.currentMatter?.id, matter.id);

  // 回答 → 启动新回合；列表里不再等你决定，事项回到跟进中
  const qid = asked.question!.questions[0]!.id;
  const answerRes = await fetch(base + "/api/matters/" + matter.id + "/answer", {
    method: "POST",
    headers,
    body: JSON.stringify({ answers: { [qid]: { picks: [0] } }, answerId: "e2e-answer-1" }),
  });
  assert.equal(answerRes.status, 200);
  const answered = (await answerRes.json()) as { completed: boolean; wakeTurnId?: string; wakeSkipped?: string; matter: MatterView };
  assert.equal(answered.completed, true);
  assert.ok(answered.wakeTurnId, "活跃负责助理应被唤醒");
  assert.equal(answered.wakeSkipped, undefined);
  assert.equal(answered.matter.status, "working");

  // 幂等：重复提交同一个 answerId 不再唤醒新回合
  const duplicateRes = await fetch(base + "/api/matters/" + matter.id + "/answer", {
    method: "POST",
    headers,
    body: JSON.stringify({ answers: { [qid]: { picks: [1] } }, answerId: "e2e-answer-1" }),
  });
  assert.equal(duplicateRes.status, 200);
  const duplicate = (await duplicateRes.json()) as { wakeTurnId?: string; wakeSkipped?: string };
  assert.equal(duplicate.wakeTurnId, undefined);
  assert.equal(duplicate.wakeSkipped, undefined);

  // 等唤醒回合结束
  for (let i = 0; i < 60; i += 1) {
    const snap = (await (await fetch(base + "/api/bots/main/conversation?limit=5")).json()) as {
      turns?: Array<{ id: string; status: string }>;
    };
    const turn = snap.turns?.find((entry) => entry.id === answered.wakeTurnId);
    if (turn && turn.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const wakeSnap = (await (await fetch(base + "/api/bots/main/conversation?limit=5")).json()) as {
    turns?: Array<{ id: string; status: string; displayInput?: string; user?: { content?: string } }>;
  };
  const wakeTurn = wakeSnap.turns?.find((entry) => entry.id === answered.wakeTurnId);
  assert.ok(wakeTurn);
  assert.match(wakeTurn!.displayInput ?? "", /^你回答了「/);
  assert.doesNotMatch(wakeTurn!.displayInput ?? "", /matter_ask|用户回答了你之前的问题/);
  assert.match(wakeTurn!.user?.content ?? "", /matter_ask/, "原始提示词仍传给模型，只做界面展示分离");

  // 标记完成
  const detail = (await (await fetch(base + "/api/matters/" + matter.id)).json()) as { matter: MatterView };
  const doneRes = await fetch(base + "/api/matters/" + matter.id, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "done", expectedVersion: detail.matter.version }),
  });
  assert.equal(doneRes.status, 200);
  today = (await (await fetch(base + "/api/today")).json()) as Today;
  assert.equal(today.counts.needsYou, 0);
  assert.equal(today.counts.following, 0);
  const botsAfterDone = (await (await fetch(base + "/api/bots")).json()) as Array<{ id: string; needsYou?: number; following?: number }>;
  const mainAfterDone = botsAfterDone.find((entry) => entry.id === "main");
  assert.equal(mainAfterDone?.needsYou, 0);
  assert.equal(mainAfterDone?.following, 0);
});

test("matters API：跨助理事项只计入负责助理，避免今天徽标重复计数", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-matters-pulse-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const travel = (await (
    await fetch(base + "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "旅行助理", id: "travel" }) })
  ).json()) as { id: string };
  const { matter } = (await (
    await fetch(base + "/api/matters", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "订周末行程", ownerBotId: "main", assignee: travel.id, botId: "main" }),
    })
  ).json()) as { matter: MatterView };
  await fetch(base + "/api/matters/" + matter.id + "/ask", {
    method: "POST",
    headers,
    body: JSON.stringify({ questions: [{ prompt: "想去哪个城市？", options: [{ label: "杭州" }] }] }),
  });
  const today = (await (await fetch(base + "/api/today")).json()) as Today;
  assert.equal(today.counts.needsYou, 1);
  const bots = (await (await fetch(base + "/api/bots")).json()) as Array<{ id: string; needsYou?: number }>;
  assert.equal(bots.find((entry) => entry.id === "main")?.needsYou, 0);
  assert.equal(bots.find((entry) => entry.id === travel.id)?.needsYou, 1);
});

test("matters API：能力包通过 Bot 设置保存并出现在 Bot 摘要与可用工具里", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-capability-api-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const patchRes = await fetch(base + "/api/bots/main/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      capability: {
        examples: ["帮我记着答应过的事", "把我零散的想法整理成计划"],
        notFor: ["不要替我直接付款"],
        autonomy: "cautious",
        proactive: { lookAround: true, followUps: false },
      },
    }),
  });
  assert.equal(patchRes.status, 200);
  const settings = (await patchRes.json()) as {
    capability?: { examples: string[]; notFor: string[]; autonomy: string; proactive: { lookAround: boolean; followUps: boolean } };
    availableTools: Array<{ name: string }>;
  };
  assert.deepEqual(settings.capability?.examples, ["帮我记着答应过的事", "把我零散的想法整理成计划"]);
  assert.equal(settings.capability?.autonomy, "cautious");
  assert.equal(settings.capability?.proactive?.followUps, false);
  const toolNames = settings.availableTools.map((tool) => tool.name);
  for (const name of ["matter_create", "matter_list", "matter_get", "matter_update", "matter_comment", "matter_ask"]) {
    assert.ok(toolNames.includes(name), "availableTools 应包含 " + name);
  }
  const bots = (await (await fetch(base + "/api/bots")).json()) as Array<{ id: string; capability?: { examples: string[]; autonomy: string } }>;
  const main = bots.find((entry) => entry.id === "main");
  assert.deepEqual(main?.capability?.examples, ["帮我记着答应过的事", "把我零散的想法整理成计划"]);
  assert.equal(main?.capability?.autonomy, "cautious");
});

test("matters API：晚点再说隐藏待决定，详情保留历史；非法输入返回 4xx", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-matters-api-snooze-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const { matter } = (await (
    await fetch(base + "/api/matters", { method: "POST", headers, body: JSON.stringify({ title: "体检复查", botId: "main" }) })
  ).json()) as { matter: MatterView };
  await fetch(base + "/api/matters/" + matter.id + "/ask", {
    method: "POST",
    headers,
    body: JSON.stringify({ questions: [{ prompt: "什么时候去复查？" }] }),
  });
  const snoozeRes = await fetch(base + "/api/matters/" + matter.id, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ snoozedUntil: Date.now() + 86_400_000 }),
  });
  assert.equal(snoozeRes.status, 200);
  const today = (await (await fetch(base + "/api/today")).json()) as Today;
  assert.equal(today.counts.needsYou, 0);
  const detail = (await (await fetch(base + "/api/matters/" + matter.id)).json()) as { matter: MatterView; events: unknown[] };
  assert.equal(detail.matter.status, "needs_you");
  assert.ok(detail.events.length >= 3);

  const missing = await fetch(base + "/api/matters/nope");
  assert.equal(missing.status, 404);
  const bad = await fetch(base + "/api/matters", { method: "POST", headers, body: JSON.stringify({ title: "   " }) });
  assert.equal(bad.status, 422);
});
