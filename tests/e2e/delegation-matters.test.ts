import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer, type RunningWebServer } from "@hl/host";

class RoutingProvider implements Provider {
  readonly id = "routing";
  private mainCalls = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = String(request.messages[0]?.role === "system" ? request.messages[0].content : "");
    const joined = request.messages.map((message) => String(message.content ?? "")).join("\n");
    if (system.includes("事实提案") || system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    // 专长助理（研究助理）：角色提示词带「你的专长定位」
    if (system.includes("你的专长定位")) {
      yield { type: "text", delta: "周末杭州晴，22 度，适合出行。" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (joined.includes("[事项更新]")) {
      yield { type: "text", delta: "研究助理查完了：周末杭州晴，22 度，适合出行，记得带件外套。" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (this.mainCalls === 0) {
      this.mainCalls += 1;
      yield {
        type: "tool_call",
        call: {
          id: "call_delegate_weather",
          name: "bot_delegate",
          arguments: JSON.stringify({ to: "research", task: "查一下周末杭州的天气和是否适合出行" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "已经让研究助理去查了，结果回来我汇总给你。" };
    yield { type: "done", stopReason: "end" };
  }
}

test("委派自动挂到事项：结果写回事项并由来源主助理汇总，不再插入专长原文 Turn", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-delegation-matter-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  server = await startWebServer({
    config: {
      apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"),
      maxSteps: 6, maxToolCalls: 6, configPath: null,
    },
    provider: new RoutingProvider(),
    allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), skillsDir: path.join(dir, "skills"), port: 0,
  });
  const base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  const research = (await (
    await fetch(base + "/api/bots", {
      method: "POST", headers,
      body: JSON.stringify({
        name: "研究助理", id: "research", purpose: "资料检索与事实核查",
        capability: { examples: ["查一下天气", "帮我查资料"], notFor: ["不负责订票"], autonomy: "standard", proactive: { lookAround: true, followUps: true } },
      }),
    })
  ).json()) as { id: string };
  assert.equal(research.id, "research");

  const started = await fetch(base + "/api/bots/main/turns", {
    method: "POST", headers,
    body: JSON.stringify({ input: "帮我查一下周末杭州的天气和是否适合出行，然后告诉我", clientTurnId: "ct-weather-1" }),
  });
  assert.equal(started.status, 202);

  // 等主助理出现汇总 Turn（matterKind === synthesis）
  let synthesisTurn: { id: string; matterId?: string; matterKind?: string; matterTitle?: string; assistant?: { content?: string } } | undefined;
  for (let i = 0; i < 120; i += 1) {
    const snap = (await (await fetch(base + "/api/bots/main/conversation?limit=20")).json()) as {
      turns?: Array<{ id: string; matterId?: string; matterKind?: string; matterTitle?: string; assistant?: { content?: string }; status?: string }>;
    };
    synthesisTurn = snap.turns?.find((turn) => turn.matterKind === "synthesis" && turn.status === "done");
    if (synthesisTurn) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(synthesisTurn, "应生成一次主助理汇总 Turn");
  assert.match(synthesisTurn!.assistant?.content ?? "", /研究助理查完了/);
  assert.ok(synthesisTurn!.matterId);

  // 主对话里不应出现研究助理原文作为单独 Turn
  const mainSnap = (await (await fetch(base + "/api/bots/main/conversation?limit=20")).json()) as {
    turns?: Array<{ assistant?: { content?: string }; forwardedTo?: string }>;
  };
  assert.ok(
    !mainSnap.turns?.some((turn) => (turn.assistant?.content ?? "").includes("周末杭州晴，22 度，适合出行。")),
    "专长助理原文不应直接作为主对话 Turn 出现",
  );

  // 后台事项带 delegation_result 事件并链接了委派 / Turn
  const detail = (await (await fetch(base + "/api/matters/" + synthesisTurn!.matterId)).json()) as {
    matter: { visibility: string; links: { turns: string[]; delegations: string[] } };
    events: Array<{ type: string; untrusted?: boolean; data?: { targetName?: string; done?: boolean; summary?: string } }>;
  };
  assert.equal(detail.matter.visibility, "background");
  assert.ok(detail.matter.links.turns.includes(synthesisTurn!.id));
  assert.ok(detail.matter.links.delegations.length >= 1);
  const result = detail.events.find((event) => event.type === "delegation_result");
  assert.ok(result && result.untrusted === true, "委派结果应以不可信事件写入事项");
  assert.equal(result!.data?.targetName, "研究助理");
  assert.equal(result!.data?.done, true);
});
