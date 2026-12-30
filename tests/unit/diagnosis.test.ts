import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DiagnosisMetricView,
  DiagnosisRouteView,
  DiagnosisView,
} from "@hl/contracts";
import {
  DiagnosisStore,
  deriveReason,
  deriveVerdict,
  finalizeDepth,
  lightDiagnosis,
  makeDiagnosis,
  parseLightDiagnosis,
  routeDepth,
  screenTrace,
  type DiagnosisWrite,
  type LightDiagnosis,
  type ScreenResult,
} from "@hl/host";
import type { TurnTrace } from "@hl/host";

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  return {
    version: 1,
    turnId: "turn-1",
    botId: "main",
    status: "done",
    source: "user",
    startedAt: Date.now() - 1_000,
    endedAt: Date.now(),
    durationMs: 1_000,
    steps: 1,
    toolCalls: 0,
    toolErrors: 0,
    steerCount: 0,
    corrections: [],
    signals: [],
    user: "你好",
    assistant: "你好",
    tools: [],
    files: [],
    lessons: [],
    ...overrides,
  };
}

function metric(name: string, verdict: DiagnosisMetricView["verdict"], reason = name): DiagnosisMetricView {
  return { name, verdict, reason, evidence: {} };
}

test("deriveVerdict：bad 优先于 failed，failed 优先于 good", () => {
  assert.equal(deriveVerdict([metric("a", "good"), metric("b", "good")]), "good");
  assert.equal(deriveVerdict([metric("a", "good"), metric("b", "failed")]), "failed");
  assert.equal(deriveVerdict([metric("a", "failed"), metric("b", "bad")]), "bad");
  assert.equal(deriveVerdict([]), "good");
});

test("deriveReason：异常 reason 优先，稳定去重", () => {
  const metrics = [
    metric("ok", "good", "正常"),
    metric("bad1", "bad", "工具失败"),
    metric("bad2", "bad", "工具失败"),
  ];
  assert.equal(deriveReason(metrics), "工具失败");
  assert.equal(deriveReason([metric("ok", "good", "正常")]), "正常");
  assert.equal(deriveReason([], "默认"), "默认");
});

test("规则快筛：纯聊天无异常不升级，失败/纠正会升级", () => {
  const clean = screenTrace(trace());
  assert.equal(clean.verdict, "good");
  assert.equal(clean.escalate, false);

  const failed = screenTrace(trace({
    status: "failed",
    errorCode: "PROVIDER_ERROR",
    toolCalls: 2,
    toolErrors: 1,
    tools: [{ callId: "c1", name: "bash", state: "error", errorCode: "EXIT_1" }],
    signals: ["failed", "tool_error"],
  }));
  assert.equal(failed.verdict, "bad");
  assert.equal(failed.escalate, true);
  assert.ok(failed.metrics.some((m) => m.name === "tool_success" && m.verdict === "bad"));

  const corrected = screenTrace(trace({ corrections: ["不对，重做"], signals: ["user_correction"] }));
  assert.equal(corrected.verdict, "bad");
  assert.equal(corrected.escalate, true);
});

test("规则快筛的 evidence 只含客观事实，不复用学习信号标签", () => {
  const result = screenTrace(trace({
    toolErrors: 1,
    tools: [{ callId: "c1", name: "bash", state: "error", errorCode: "EXIT_1" }],
  }));
  const tool = result.metrics.find((m) => m.name === "tool_success");
  assert.deepEqual(tool?.evidence, {
    failures: [{ callId: "c1", name: "bash", errorCode: "EXIT_1" }],
    unknown: 0,
    recovery: "unknown",
  });
});

test("parseLightDiagnosis：缺字段落 failed，不猜 good", () => {
  const ok = parseLightDiagnosis(
    JSON.stringify({
      verdict: "bad",
      reason: "工具失败",
      metrics: [{ name: "result", verdict: "bad", reason: "有失败", evidence: { n: 1 } }],
      recommendDeep: true,
      evidenceSufficient: true,
    }),
    { inputTokens: 10, outputTokens: 5 },
  );
  assert.equal(ok.verdict, "bad");
  assert.equal(ok.recommendDeep, true);
  assert.equal(ok.evidenceSufficient, true);
  assert.deepEqual(ok.usage, { inputTokens: 10, outputTokens: 5 });

  const bad = parseLightDiagnosis("not json", { inputTokens: 0, outputTokens: 0 });
  assert.equal(bad.metrics[0]?.verdict, "failed");
  assert.equal(bad.recommendDeep, false);
});

test("lightDiagnosis：用量含缓存口径并回调实际模型条目名与时间", async () => {
  const provider = {
    id: "diag-provider",
    async *complete() {
      yield {
        type: "text" as const,
        delta: JSON.stringify({
          verdict: "good",
          reason: "正常",
          metrics: [{ name: "result", verdict: "good", reason: "正常", evidence: {} }],
          recommendDeep: false,
          evidenceSufficient: false,
        }),
      };
      yield {
        type: "usage" as const,
        usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 300 },
      };
      yield { type: "done" as const, stopReason: "end" as const };
    },
  };
  const calls: Array<{ model: string; at: number; usage: unknown }> = [];
  const t = trace();
  const diag = await lightDiagnosis(
    {
      provider,
      model: "model-id",
      modelName: "diag-model",
      onUsage: (call) => calls.push(call),
      signal: new AbortController().signal,
    },
    t,
    screenTrace(t),
  );
  assert.deepEqual(diag.usage, {
    inputTokens: 500,
    outputTokens: 50,
    cacheReadTokens: 300,
    promptCacheMissTokens: 200,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, "diag-model");
  assert.ok((calls[0]?.at ?? 0) > 0);
});

test("双向路由：建议深度则升级，证据不足则降级", () => {
  // 用无客观失败的成功轮次测轻度诊断的升/降/停留逻辑；
  // 客观失败强制深复盘由下面的用例单独覆盖。
  const baseTrace = trace({ status: "done", toolErrors: 0, tools: [] });
  const screen = screenTrace(baseTrace);
  const mkLight = (overrides: Partial<LightDiagnosis> = {}): LightDiagnosis => ({
    verdict: "bad",
    metrics: [metric("result", "bad")],
    reason: "工具失败",
    recommendDeep: true,
    evidenceSufficient: true,
    usage: { inputTokens: 0, outputTokens: 0 },
    raw: "",
    ...overrides,
  });

  const up = routeDepth({ screen, light: mkLight(), trace: baseTrace });
  assert.equal(up.depth, "deep");
  assert.equal(up.route.from, "light");
  assert.equal(up.route.to, "deep");

  const down = routeDepth({ screen, light: mkLight({ evidenceSufficient: false }), trace: baseTrace });
  assert.equal(down.depth, "light");
  assert.match(down.reason, /降级/);

  const stay = routeDepth({ screen, light: mkLight({ recommendDeep: false }), trace: baseTrace });
  assert.equal(stay.depth, "light");
});

test("客观失败强制深度复盘，不被轻度诊断的『无需沉淀』跳过", () => {
  const mkLight = (overrides: Partial<LightDiagnosis> = {}): LightDiagnosis => ({
    verdict: "bad",
    metrics: [metric("result", "bad")],
    reason: "无需沉淀",
    recommendDeep: false,
    evidenceSufficient: false,
    usage: { inputTokens: 0, outputTokens: 0 },
    raw: "",
    ...overrides,
  });
  const cases = [
    trace({ status: "aborted", toolErrors: 0, tools: [] }),
    trace({ status: "done", toolErrors: 1, tools: [{ callId: "c1", name: "bash", state: "error" }] }),
    trace({ status: "done", toolErrors: 0, signals: ["subagent_failure"], tools: [] }),
  ];
  for (const t of cases) {
    const routed = routeDepth({ screen: screenTrace(t), light: mkLight(), trace: t });
    assert.equal(routed.depth, "deep", "客观失败必须强制深复盘");
    assert.match(routed.reason, /客观失败/);
  }
});

test("深度后置确认：无写入则降级为轻度", () => {
  const down = finalizeDepth({ routed: "deep", wrote: false });
  assert.equal(down.depth, "light");
  assert.equal(down.route?.from, "deep");
  assert.equal(down.route?.to, "light");

  const keep = finalizeDepth({ routed: "deep", wrote: true });
  assert.equal(keep.depth, "deep");
  assert.equal(keep.route, undefined);
});

test("makeDiagnosis：集中派生 verdict/reason，自评与写入脱敏落盘", () => {
  const diagnosis = makeDiagnosis({
    turnId: "t1",
    botId: "main",
    at: 1_700_000_000_000,
    depth: "deep",
    metrics: [metric("result", "bad", "bash 失败")],
    routes: [{ from: "start", to: "screen", reason: "x", at: 1 }],
    writes: [{ kind: "knowledge", id: "doc-1" }],
    selfAssessment: "一切正常",
  });
  assert.equal(diagnosis.verdict, "bad");
  assert.equal(diagnosis.reason, "bash 失败");
  assert.equal(diagnosis.selfAssessment, "一切正常");
  assert.deepEqual(diagnosis.writes, [{ kind: "knowledge", id: "doc-1" }]);
});

test("DiagnosisStore：写入、读取、验证标记与裁剪", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-diagnosis-"));
  try {
    const store = new DiagnosisStore(root, { maxRecords: 2, now: () => new Date("2026-01-02T00:00:00Z") });
    const record: DiagnosisView = makeDiagnosis({
      turnId: "t1",
      botId: "main",
      at: Date.now(),
      depth: "light",
      metrics: [metric("result", "good", "正常")],
      routes: [],
    });
    await store.write(record);
    assert.equal((await store.read("main", "t1"))?.verdict, "good");

    const marked = await store.markVerification("main", "t1", "rejected", "用户重跑");
    assert.equal(marked?.verification, "rejected");
    assert.equal(marked?.verificationNote, "用户重跑");

    const listed = await store.list("main", 10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.verification, "rejected");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
