import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { ProviderEvent } from "@hl/ai";

async function start(dir: string, script: ProviderEvent[][] = []) {
  return startWebServer({
    config: {
      apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"),
      maxSteps: 4, maxToolCalls: 4, configPath: null,
    },
    provider: new FakeProvider(script),
    allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), skillsDir: path.join(dir, "skills"), port: 0,
  });
}

test("bot proposals：主助理提议 → 用户接受后创建助理并带入能力包", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-bot-proposals-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const proposal = (await server.manager.proposeBot("main", {
    name: "健康助理",
    purpose: "帮我整理体检指标和作息习惯",
    reason: "你最近多次让我整理体检报告",
    examples: ["帮我看看体检指标", "制定一周作息"],
    notFor: ["不替代医生诊断"],
    autonomy: "cautious",
    proactive: { lookAround: true, followUps: false },
  })) as { id: string; status: string };
  assert.equal(proposal.status, "pending");
  const listed = (await (await fetch(base + "/api/bot-proposals")).json()) as { proposals: Array<{ id: string; name: string; proposerName?: string }> };
  assert.ok(listed.proposals.some((entry) => entry.id === proposal.id && entry.proposerName === "hl"));

  const accepted = (await (
    await fetch(base + "/api/bot-proposals/" + proposal.id + "/accept", { method: "POST", headers })
  ).json()) as { proposal: { status: string; createdBotId?: string }; bot: { id: string; name: string; capability?: { autonomy?: string; examples?: string[] } } };
  assert.equal(accepted.proposal.status, "accepted");
  assert.equal(accepted.bot.name, "健康助理");
  assert.equal(accepted.bot.capability?.autonomy, "cautious");
  assert.deepEqual(accepted.bot.capability?.examples, ["帮我看看体检指标", "制定一周作息"]);
  assert.ok(accepted.bot.id);
  // 已接受的建议重复 accept 幂等
  const again = (await (
    await fetch(base + "/api/bot-proposals/" + proposal.id + "/accept", { method: "POST", headers })
  ).json()) as { bot: { id: string } };
  assert.equal(again.bot.id, accepted.bot.id);
});

test("profile：基础/敏感分区、助理读取范围与提议写入", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-profile-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const travel = (await (await fetch(base + "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "旅行助理", id: "travel" }) })).json()) as { id: string };

  const savedBasic = await fetch(base + "/api/profile/sections", {
    method: "POST", headers,
    body: JSON.stringify({ title: "沟通偏好", category: "偏好", sensitivity: "basic", content: "喜欢先给结论" }),
  });
  assert.equal(savedBasic.status, 200);
  const savedSensitive = await fetch(base + "/api/profile/sections", {
    method: "POST", headers,
    body: JSON.stringify({ title: "健康档案", category: "健康", sensitivity: "sensitive", content: "对海鲜过敏" }),
  });
  assert.equal(savedSensitive.status, 200);

  const travelSections = (await server.manager.profileReadableForBot(travel.id)).map((section) => section.title);
  assert.ok(travelSections.includes("沟通偏好"));
  assert.ok(!travelSections.includes("健康档案"), "专长助理默认不能读敏感分区");
  const mainSections = (await server.manager.profileReadableForBot("main")).map((section) => section.title);
  assert.ok(mainSections.includes("健康档案"), "主助理可读全部档案");

  // 打开敏感访问后该专长助理可读
  await fetch(base + "/api/bots/" + travel.id + "/settings", {
    method: "PATCH", headers,
    body: JSON.stringify({ capability: { examples: ["帮我规划行程"], notFor: [], autonomy: "standard", proactive: { lookAround: true, followUps: true }, profileAccess: "full" } }),
  });
  const travelAfter = (await server.manager.profileReadableForBot(travel.id)).map((section) => section.title);
  assert.ok(travelAfter.includes("健康档案"));

  // 专长助理提议 → 待确认 → 接受后写入
  const proposal = await server.manager.profileProposeFromBot(travel.id, {
    title: "旅行偏好", category: "偏好", sensitivity: "basic", content: "喜欢靠窗座位", reason: "多次提到",
  });
  let profile = (await (await fetch(base + "/api/profile")).json()) as { sections: Array<{ title: string }>; proposals: Array<{ id: string; title: string }> };
  assert.ok(profile.proposals.some((entry) => entry.id === proposal.id));
  assert.ok(!profile.sections.some((entry) => entry.title === "旅行偏好"));
  const decided = await fetch(base + "/api/profile/proposals/" + proposal.id + "/decide", {
    method: "POST", headers, body: JSON.stringify({ accept: true }),
  });
  assert.equal(decided.status, 200);
  profile = (await (await fetch(base + "/api/profile")).json()) as typeof profile;
  assert.ok(profile.sections.some((entry) => entry.title === "旅行偏好"));
  assert.ok(!profile.proposals.some((entry) => entry.id === proposal.id));
});

test("action gate：standard 模式拦截工具调用生成待确认动作，确认后唤醒助理", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-action-gate-run-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const script: ProviderEvent[][] = [
    [
      { type: "tool_call", call: { id: "call_write_1", name: "write", arguments: JSON.stringify({ path: "note.txt", content: "hello" }) } },
      { type: "done", stopReason: "tool_use" },
    ],
    [{ type: "text", delta: "写文件需要你确认，我已在今天里生成待确认动作。" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "收到确认，我继续处理。" }, { type: "done", stopReason: "end" }],
  ];
  server = await start(dir, script);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  await fetch(base + "/api/action-gate", { method: "PATCH", headers, body: JSON.stringify({ mode: "standard" }) });
  await fetch(base + "/api/bots/main/settings", {
    method: "PATCH", headers,
    body: JSON.stringify({
      capability: { examples: [], notFor: [], autonomy: "cautious", proactive: { lookAround: true, followUps: true }, profileAccess: "basic" },
    }),
  });
  const turn = await fetch(base + "/api/bots/main/turns", {
    method: "POST", headers,
    body: JSON.stringify({ input: "帮我写个 note.txt", clientTurnId: "ct-gate-1" }),
  });
  assert.equal(turn.status, 202);

  let pending:
    | { id: string; toolName: string; riskClass: string; status: string; displayTitle?: string; displayDetail?: string }
    | undefined;
  for (let i = 0; i < 80; i += 1) {
    const listed = (await (await fetch(base + "/api/action-requests")).json()) as {
      requests: Array<{ id: string; toolName: string; riskClass: string; status: string; displayTitle?: string; displayDetail?: string }>;
    };
    pending = listed.requests.find((entry) => entry.toolName === "write" && entry.status === "pending");
    if (pending) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(pending, "cautious Bot 的 write 调用应生成待确认动作");
  assert.equal(pending!.riskClass, "L1");
  assert.equal(pending!.displayTitle, "写入文件 note.txt");
  assert.match(pending!.displayDetail ?? "", /hello/);

  const today = (await (await fetch(base + "/api/today")).json()) as {
    needsYou: Array<{ source: string; sourceId: string; title: string; summary?: string }>;
  };
  const todayAction = today.needsYou.find((entry) => entry.source === "action" && entry.sourceId === pending!.id);
  assert.ok(todayAction);
  assert.equal(todayAction!.title, "确认执行：写入文件 note.txt");
  assert.doesNotMatch(`${todayAction!.title} ${todayAction!.summary ?? ""}`, /\{"path"/);
  // 未确认前文件不应被写入
  const deniedBefore = await fetch(base + "/api/bots/main/workspace/file?path=note.txt");
  assert.notEqual(deniedBefore.status, 200);

  const decided = await fetch(base + "/api/action-requests/" + pending!.id + "/decide", {
    method: "POST", headers, body: JSON.stringify({ approved: true }),
  });
  assert.equal(decided.status, 200);
  const result = (await decided.json()) as { request: { status: string } };
  assert.equal(result.request.status, "approved");

  // 确认后应启动一个唤醒回合
  for (let i = 0; i < 60; i += 1) {
    const snap = (await (await fetch(base + "/api/bots/main/conversation?limit=10")).json()) as {
      turns?: Array<{ user?: { content?: string } }>;
    };
    if (snap.turns?.some((entry) => (entry.user?.content ?? "").includes("[动作确认]"))) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const snap = (await (await fetch(base + "/api/bots/main/conversation?limit=10")).json()) as {
    turns?: Array<{ displayInput?: string; user?: { content?: string }; assistant?: { content?: string } }>;
  };
  const confirmed = snap.turns?.find((entry) => (entry.user?.content ?? "").includes("[动作确认]"));
  assert.ok(confirmed);
  assert.equal(confirmed!.displayInput, "已确认执行：写入文件 note.txt");
  assert.doesNotMatch(confirmed!.displayInput ?? "", /一次性授权|\[动作确认\]/);
});

test("action gate API：模式切换与待确认动作列表", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-action-gate-api-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await start(dir);
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const initial = (await (await fetch(base + "/api/action-gate")).json()) as { mode: string; pendingCount: number };
  assert.equal(initial.mode, "open");
  const standard = (await (
    await fetch(base + "/api/action-gate", { method: "PATCH", headers, body: JSON.stringify({ mode: "standard" }) })
  ).json()) as { mode: string };
  assert.equal(standard.mode, "standard");
  const requests = (await (await fetch(base + "/api/action-requests")).json()) as { requests: unknown[] };
  assert.deepEqual(requests.requests, []);
  const open = (await (
    await fetch(base + "/api/action-gate", { method: "PATCH", headers, body: JSON.stringify({ mode: "open" }) })
  ).json()) as { mode: string };
  assert.equal(open.mode, "open");
});
