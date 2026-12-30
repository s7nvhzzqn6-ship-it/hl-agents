import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ContextEditError,
  ContextStore,
  compareContextPolicyPresets,
  contextRequestFingerprint,
  evaluateContextPolicy,
  planToolOffload,
  projectContext,
  renderContextMap,
  type ContextPolicyInput,
} from "@hl/domain-bots";

test("context store: 事件日志只追加、幂等去重、可重载；对象存储内容寻址去重", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-context-store-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new ContextStore(dir);
  const first = await store.append("main", {
    type: "message",
    role: "user",
    content: "你好",
    messageId: "u1",
  });
  assert.equal(first.seq, 1);
  const duplicate = await store.append("main", {
    type: "message",
    role: "user",
    content: "重复写入",
    messageId: "u1",
  });
  assert.equal(duplicate.type, "message");
  if (duplicate.type !== "message") throw new Error("expected message");
  assert.equal(duplicate.content, "你好");
  const second = await store.append("main", {
    type: "message",
    role: "assistant",
    content: "你好，有什么可以帮你？",
  });
  assert.equal(second.seq, 2);

  const reloaded = new ContextStore(dir);
  const events = await reloaded.readEvents("main");
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.type), ["message", "message"]);

  const objA = await reloaded.putObject("main", "same large output");
  const objB = await reloaded.putObject("main", "same large output");
  assert.equal(objA.hash, objB.hash);
  assert.equal(objA.ref, "obj:" + objA.hash);
  assert.equal(await reloaded.getObject("main", objA.ref), "same large output");
  assert.equal(await reloaded.getObject("main", "obj:not-a-hash"), null);

  // 删除 Bot 时上下文账本一并清理，避免重建同名 Bot 时旧事件回流
  await reloaded.removeBot("main");
  assert.deepEqual(await new ContextStore(dir).readEvents("main"), []);
  assert.equal(await new ContextStore(dir).getObject("main", objA.ref), null);
  // 清理后仍可继续写入新事件
  const fresh = await reloaded.append("main", { type: "message", role: "user", content: "新会话" });
  assert.equal(fresh.seq, 1);

  // 用脱敏/截断后的消息重建事件日志：旧事件不可见，但对象存储仍可按引用读取
  const keptObject = await reloaded.putObject("main", "kept large output");
  await reloaded.replaceMessages("main", [{ role: "user", content: "脱敏后的当前窗口" }]);
  const replaced = await new ContextStore(dir).readEvents("main");
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0]?.type === "message" ? replaced[0].content : "", "脱敏后的当前窗口");
  assert.equal(await new ContextStore(dir).getObject("main", keptObject.ref), "kept large output");
});

test("context store: 非法 fold 追加前原子拒绝，不污染事件日志", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-context-invalid-fold-"));
  try {
    const store = new ContextStore(dir);
    const user = await store.append("main", { type: "message", role: "user", content: "最新请求" });
    await assert.rejects(
      store.append("main", {
        type: "fold",
        edits: [{ startId: user.id, endId: user.id, text: "试图折叠受保护的最新请求" }],
      }),
      (error: unknown) => error instanceof ContextEditError && error.code === "PROTECTED_MESSAGE",
    );
    const events = await store.readEvents("main");
    assert.equal(events.length, 1, "非法 fold 不能进入事件日志");
    assert.equal(events[0]?.type, "message");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("context projection: fold 只改投影、保留来源目录、保护最新用户请求与工具配对", async () => {
  const events = [
    {
      type: "message" as const,
      id: "u1",
      seq: 1,
      at: 1,
      role: "user" as const,
      content: "先查看文件再给我结论",
    },
    {
      type: "message" as const,
      id: "a1",
      seq: 2,
      at: 2,
      role: "assistant" as const,
      content: "",
      toolCalls: [{ id: "call-1", name: "read", arguments: '{"path":"a.txt"}' }],
    },
    {
      type: "message" as const,
      id: "t1",
      seq: 3,
      at: 3,
      role: "tool" as const,
      content: "old tool output",
      toolCallId: "call-1",
    },
    {
      type: "message" as const,
      id: "u2",
      seq: 4,
      at: 4,
      role: "user" as const,
      content: "继续，给我下一步",
    },
  ];

  // 拆开 assistant.tool_calls 与 tool 结果必须失败
  assert.throws(
    () =>
      projectContext(
        [
          ...events,
          {
            type: "fold",
            id: "fold-bad",
            seq: 5,
            at: 5,
            edits: [{ startId: "a1", endId: "a1", text: "只折叠调用" }],
          },
        ],
        { protectTailNodes: 1 },
      ),
    (error: unknown) => error instanceof ContextEditError && error.code === "TOOL_PAIR_SPLIT",
  );
  // 最新用户请求不能折叠
  assert.throws(
    () =>
      projectContext(
        [
          ...events,
          {
            type: "fold",
            id: "fold-protected",
            seq: 5,
            at: 5,
            edits: [{ startId: "u2", endId: "u2", text: "删除最新请求" }],
          },
        ],
        { protectTailNodes: 1 },
      ),
    (error: unknown) => error instanceof ContextEditError && error.code === "PROTECTED_MESSAGE",
  );

  const projection = projectContext(
    [
      ...events,
      {
        type: "fold",
        id: "fold-1",
        seq: 5,
        at: 5,
        edits: [{ startId: "u1", endId: "t1", text: "用户要求先读 a.txt 再给结论。" }],
      },
    ],
    { protectTailNodes: 1 },
  );
  assert.deepEqual(
    projection.nodes.map((node) => node.kind),
    ["summary", "message"],
  );
  assert.deepEqual(projection.nodes[0]!.sources, ["u1", "a1", "t1"]);
  assert.equal(projection.messages[0]!.role, "assistant");
  assert.match(String(projection.messages[0]!.content), /context_summary/);
  assert.match(String(projection.messages[0]!.content), /先读 a\.txt/);
  assert.equal(projection.nodes[1]!.role, "user");
  // 原始 tool 结果还在事件日志里，按 id 精确可读
  assert.equal(
    events.find((event) => event.id === "t1")?.content,
    "old tool output",
  );
  const map = renderContextMap(projection);
  assert.match(map, /<context_map>/);
  assert.match(map, /id=fold-1/);
  assert.match(map, /sources=.*u1/);

  // 再折叠摘要节点时，来源目录保留更早的来源 ID
  const refined = projectContext(
    [
      ...events,
      {
        type: "fold",
        id: "fold-1",
        seq: 5,
        at: 5,
        edits: [{ startId: "u1", endId: "t1", text: "第一版摘要" }],
      },
      {
        type: "fold",
        id: "fold-2",
        seq: 6,
        at: 6,
        edits: [{ startId: "fold-1", endId: "fold-1", text: "更紧凑的摘要" }],
      },
    ],
    { protectTailNodes: 1 },
  );
  const summary = refined.nodes.find((node) => node.kind === "summary")!;
  assert.equal(summary.text, "更紧凑的摘要");
  assert.ok(summary.sources.includes("fold-1"));
  assert.ok(summary.sources.includes("u1"));
  assert.ok(summary.sources.includes("a1"));
  assert.ok(summary.sources.includes("t1"));
});

test("context projection: 多范围折叠原子校验、空摘要拒绝", async () => {
  const base = [
    { type: "message" as const, id: "a", seq: 1, at: 1, role: "user" as const, content: "A" },
    { type: "message" as const, id: "b", seq: 2, at: 2, role: "assistant" as const, content: "B" },
    { type: "message" as const, id: "c", seq: 3, at: 3, role: "user" as const, content: "C" },
    { type: "message" as const, id: "d", seq: 4, at: 4, role: "assistant" as const, content: "D" },
    { type: "message" as const, id: "e", seq: 5, at: 5, role: "user" as const, content: "latest" },
  ];
  const projection = projectContext(
    [
      ...base,
      {
        type: "fold",
        id: "fold-multi",
        seq: 6,
        at: 6,
        edits: [
          { startId: "a", endId: "b", text: "A/B 摘要" },
          { startId: "c", endId: "d", text: "C/D 摘要" },
        ],
      },
    ],
    { protectTailNodes: 1 },
  );
  assert.equal(projection.nodes.filter((node) => node.kind === "summary").length, 2);
  assert.equal(
    new Set(projection.map.nodes.map((node) => node.id)).size,
    projection.map.nodes.length,
    "多范围折叠产生的摘要节点 ID 必须唯一",
  );
  assert.equal(projection.nodes.at(-1)!.role, "user");
  assert.throws(
    () =>
      projectContext(
        [
          ...base,
          {
            type: "fold",
            id: "fold-empty",
            seq: 6,
            at: 6,
            edits: [{ startId: "a", endId: "a", text: "   " }],
          },
        ],
        { protectTailNodes: 1 },
      ),
    (error: unknown) => error instanceof ContextEditError && error.code === "EMPTY_SUMMARY",
  );
});

const basePolicy: ContextPolicyInput = {
  preset: "paper-v1",
  usableWindowTokens: 100_000,
  currentTokens: 50_000,
  expectedRemainingCalls: 20,
  estimatedSavingsTokens: 30_000,
  estimatedSummaryTokens: 800,
  cachedPrefixTokens: 20_000,
  rates: {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  hasMultipleSpans: true,
  currentStep: 6,
  lastEditStep: 2,
  recallProbability: 0.1,
  maintenanceStepCostUsd: 0.01,
};

test("context policy: 成本收益、冷却、弱模型阈值、未知模型与硬安全阀", () => {
  const positive = evaluateContextPolicy(basePolicy);
  assert.equal(positive.action, "advertise");
  assert.ok(positive.netBenefitUsd > positive.requiredBenefitUsd);

  // 距离上次编辑太近：不广告
  assert.equal(
    evaluateContextPolicy({ ...basePolicy, currentStep: 3, lastEditStep: 2 }).action,
    "none",
  );
  // 没有多个工作段：不广告
  assert.equal(evaluateContextPolicy({ ...basePolicy, hasMultipleSpans: false }).action, "none");
  // 未知模型/缺少价格：只保留安全阀
  assert.equal(evaluateContextPolicy({ ...basePolicy, modelTier: "unknown" }).action, "none");
  // 贴近窗口硬上限：宿主安全阀，不依赖模型
  assert.equal(
    evaluateContextPolicy({ ...basePolicy, currentTokens: 93_000 }).action,
    "hard_safety_valve",
  );

  // 弱模型提高收益门槛：边角收益从可接受变为不通过
  const marginal = {
    ...basePolicy,
    expectedRemainingCalls: 5,
    estimatedSavingsTokens: 10_000,
    estimatedSummaryTokens: 400,
    cachedPrefixTokens: 100,
    recallProbability: 0,
  };
  const strong = evaluateContextPolicy({ ...marginal, modelTier: "strong" });
  const weak = evaluateContextPolicy({ ...marginal, modelTier: "weak" });
  assert.equal(strong.action, "advertise");
  assert.equal(weak.action, "none");

  // hl-v1 把维护步骤成本计进去：相同输入下比 paper-v1 门槛更高
  const hl = evaluateContextPolicy({ ...marginal, preset: "hl-v1" });
  assert.equal(hl.action, "none");
  assert.ok(hl.requiredBenefitUsd >= strong.requiredBenefitUsd);
  assert.equal(
    evaluateContextPolicy({ ...basePolicy, rates: { ...basePolicy.rates, inputPerMillion: Number.NaN } }).action,
    "none",
  );
});

test("context policy: 阶梯价格、最小可缓存前缀、缓存过期与影子对比", () => {
  const base = { ...basePolicy };
  delete (base as { preset?: unknown }).preset;
  const shadow = compareContextPolicyPresets(base);
  assert.equal(shadow["paper-v1"].action, "advertise");
  // hl-v1 计入缓存重建与维护步骤成本，同一边际收益下比 paper-v1 更保守
  assert.equal(shadow["hl-v1"].action, "none");

  // 阶梯价在高输出价档位下折叠不再划算
  const expensive = evaluateContextPolicy({
    ...basePolicy,
    rates: {
      ...basePolicy.rates,
      tiers: [
        { upToTokens: 100_000, inputPerMillion: 30, outputPerMillion: 15_000, cacheReadPerMillion: 3 },
      ],
    },
  });
  assert.equal(expensive.action, "none");

  // 未达到最小可缓存前缀：按输入价估算携带成本，节省金额更高
  const belowMin = evaluateContextPolicy({
    ...basePolicy,
    cachedPrefixTokens: 500,
    rates: { ...basePolicy.rates, minCacheableTokens: 5_000 },
  });
  const cacheEligible = evaluateContextPolicy({
    ...basePolicy,
    cachedPrefixTokens: 500,
    rates: { ...basePolicy.rates, minCacheableTokens: 0 },
  });
  assert.ok(belowMin.estimatedSavingsUsd > cacheEligible.estimatedSavingsUsd);

  // 缓存过期：不再按缓存命中价计算携带成本，也不计缓存重建
  const expired = evaluateContextPolicy({ ...basePolicy, cacheExpired: true });
  assert.ok(expired.estimatedSavingsUsd > evaluateContextPolicy(basePolicy).estimatedSavingsUsd);

  // 请求指纹同时覆盖 system、工具与模型
  const fp = contextRequestFingerprint({ model: "m", system: "s", tools: [{ name: "a" }] });
  assert.notEqual(
    fp,
    contextRequestFingerprint({ model: "m", system: "s", tools: [{ name: "b" }] }),
  );
  assert.notEqual(fp, contextRequestFingerprint({ model: "m2", system: "s", tools: [{ name: "a" }] }));
});

test("tool offload: 紧凑/上下文工具不卸载；大输出预览显著缩小；错误输出门槛更高", () => {
  const huge = "HEAD-" + "x".repeat(30_000) + "-TAIL";
  const normal = planToolOffload({ toolName: "bash", content: huge, ok: true });
  assert.equal(normal.offload, true);
  assert.equal(normal.archiveRequired, true);
  assert.ok(normal.preview.length <= huge.length * 0.5);
  assert.ok(normal.savedChars > 0);
  assert.match(normal.preview, /HEAD-/);
  assert.match(normal.preview, /-TAIL/);

  // 读取/编辑/上下文工具本身已紧凑，不在入口卸载
  assert.equal(planToolOffload({ toolName: "read", content: huge, ok: true }).offload, false);
  assert.equal(planToolOffload({ toolName: "write", content: huge, ok: true }).offload, false);
  // 小输出不卸载
  assert.equal(planToolOffload({ toolName: "bash", content: "ok", ok: true }).offload, false);
  // 错误输出门槛更高：同样的 10k 正常输出可卸载，错误输出不卸载
  const medium = "ERR-" + "y".repeat(10_000);
  assert.equal(planToolOffload({ toolName: "bash", content: medium, ok: true }).offload, true);
  assert.equal(planToolOffload({ toolName: "bash", content: medium, ok: false }).offload, false);
  // 错误输出很大时仍可卸载，但保留更多尾部（堆栈）
  const hugeError =
    "ERROR start\n" + "z".repeat(30_000) + "\nTypeError: root cause at line 42" +
    " end" + "q".repeat(1_000);
  const errorPlan = planToolOffload({
    toolName: "bash",
    content: hugeError,
    ok: false,
    minContentChars: 8_000,
  });
  assert.equal(errorPlan.offload, true);
  assert.match(errorPlan.preview, /TypeError: root cause/);
  assert.ok(errorPlan.preview.length <= hugeError.length * 0.4);
});
