import { mergeUsage } from "@hl/ai";
import type { Provider, Usage, UsageCall } from "@hl/ai";
import type { DiagnosisMetricView, DiagnosisRouteView, DiagnosisVerdict } from "@hl/contracts";
import { tryParseJsonObject } from "./json.ts";
import type { TurnTrace } from "./learning.ts";
import { buildLightDigest, deriveVerdict, type ScreenResult } from "./diagnosis.ts";

/** 轻度诊断输出：最小判定 + 双向路由建议 */
export interface LightDiagnosis {
  verdict: DiagnosisVerdict;
  metrics: DiagnosisMetricView[];
  reason: string;
  /** 建议升级到深度复盘 */
  recommendDeep: boolean;
  /** 证据是否充分到可以沉淀经验；不足时深度入口会降级回轻度 */
  evidenceSufficient: boolean;
  usage: Usage;
  raw: string;
}

export const LIGHT_SYSTEM_PROMPT = [
  "你是 Agent 运行诊断员：只根据客观事实判定本轮是否值得沉淀经验，不写鼓励或总结。",
  "只输出 JSON（不要 Markdown 代码块或解释）：",
  '{"verdict":"good|bad|failed","reason":"一句话结论","metrics":[{"name":"指标名","verdict":"good|bad|failed","reason":"依据","evidence":{}}],"recommendDeep":true|false,"evidenceSufficient":true|false}',
  "规则：verdict 只能是 good/bad/failed，数据不足判 failed、不猜；metrics 至少含 result/tool/alignment，evidence 只放客观计数或 id；recommendDeep 仅在客观失败、用户纠正、明确可复用的坑或复杂成功经验时为 true；evidenceSufficient 表示证据具体到可复用下次（偶发外部错误/一次性细节为 false）；证据不足但需人工关注时 verdict=bad 且 evidenceSufficient=false；不输出密钥、隐私或无关内容。",
].join("\n");

const VALID_VERDICTS = new Set<DiagnosisVerdict>(["good", "bad", "failed"]);

function verdictOf(value: unknown): DiagnosisVerdict {
  return typeof value === "string" && VALID_VERDICTS.has(value as DiagnosisVerdict)
    ? (value as DiagnosisVerdict)
    : "failed";
}

/** 解析轻度诊断 JSON；字段缺失一律落 failed 而非猜 good */
export function parseLightDiagnosis(text: string, usage: Usage): LightDiagnosis {
  const parsed = tryParseJsonObject(text);
  const metrics: DiagnosisMetricView[] = [];
  if (parsed && Array.isArray(parsed.metrics)) {
    for (const item of parsed.metrics.slice(0, 10)) {
      if (!item || typeof item !== "object") continue;
      const metric = item as Record<string, unknown>;
      if (typeof metric.name !== "string") continue;
      metrics.push({
        name: metric.name.slice(0, 80),
        verdict: verdictOf(metric.verdict),
        reason: typeof metric.reason === "string" ? metric.reason.slice(0, 400) : "",
        evidence:
          metric.evidence && typeof metric.evidence === "object" && !Array.isArray(metric.evidence)
            ? (metric.evidence as Record<string, unknown>)
            : {},
      });
    }
  }
  if (metrics.length === 0) {
    metrics.push({ name: "parse", verdict: "failed", reason: "诊断输出缺少可用指标", evidence: {} });
  }
  return {
    verdict: verdictOf(parsed?.verdict),
    metrics,
    reason: typeof parsed?.reason === "string" ? parsed.reason.slice(0, 500) : "",
    recommendDeep: parsed?.recommendDeep === true,
    evidenceSufficient: parsed?.evidenceSufficient === true,
    usage,
    raw: text,
  };
}

export interface LightDiagnosisDeps {
  provider: Provider;
  model: string;
  /** 模型条目账单名；缺省用 model */
  modelName?: string;
  /** 轻度诊断模型调用的用量回调（含实际模型名与调用时间） */
  onUsage?: (call: UsageCall) => void;
  signal: AbortSignal;
}

/** 调用一次模型进行轻度诊断 */
export async function lightDiagnosis(
  deps: LightDiagnosisDeps,
  trace: TurnTrace,
  screen: ScreenResult,
): Promise<LightDiagnosis> {
  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
  for await (const event of deps.provider.complete({
    model: deps.model,
    messages: [
      { role: "system", content: LIGHT_SYSTEM_PROMPT },
      { role: "user", content: buildLightDigest(trace, screen) },
    ],
    tools: [],
    maxTokens: 1_200,
    signal: deps.signal,
  })) {
    if (event.type === "text") text += event.delta;
    if (event.type === "usage") usage = mergeUsage(usage, event.usage);
  }
  if (usage) {
    deps.onUsage?.({
      model: deps.modelName ?? deps.model,
      at: callAt,
      usage,
    });
  }
  return parseLightDiagnosis(text, usage ?? { inputTokens: 0, outputTokens: 0 });
}

/** 轻度诊断后的深度决策：既升级也降级，返回本次切换路由 */
export function routeDepth(args: {
  screen: ScreenResult;
  light: LightDiagnosis;
  trace: TurnTrace;
}): { depth: "light" | "deep"; reason: string; route: DiagnosisRouteView; at: number } {
  const at = Date.now();
  const { screen, light, trace } = args;
  const objective =
    trace.status !== "done" ||
    trace.toolErrors > 0 ||
    (trace.corrections?.length ?? 0) > 0 ||
    (trace.correctionInstructions?.length ?? 0) > 0 ||
    trace.signals.includes("budget_steps") ||
    trace.signals.includes("budget_tools") ||
    trace.signals.includes("subagent_failure");
  // 客观失败必须深复盘：不能让轻度诊断模型一句"无需沉淀"就把失败轮次放过去，
  // 否则同样的坑会反复踩（Aborted / 工具错误 / 用户纠正 / 预算耗尽都是可复用的教训）。
  // 只有真正成功且无工具错误的轮次，才允许轻度诊断的判断生效。
  if (objective) {
    return {
      depth: "deep",
      reason: "存在客观失败，强制深度复盘沉淀教训",
      route: { from: "light", to: "deep", reason: "客观失败强制升级", at },
      at,
    };
  }
  let depth: "light" | "deep";
  let reason: string;
  if (!light.recommendDeep) {
    depth = "light";
    reason = "轻度诊断判定无需沉淀经验";
  } else if (!light.evidenceSufficient || light.verdict === "good") {
    depth = "light";
    reason = "证据不足或属偶发问题，从深度诊断降级为轻度处理";
  } else {
    depth = "deep";
    reason = screen.escalate ? "规则快筛与轻度诊断均发现可沉淀问题，升级深度复盘" : "轻度诊断发现可沉淀问题，升级深度复盘";
  }
  return { depth, reason, route: { from: "light", to: depth, reason, at }, at };
}

/** 深度复盘产出的后置确认：没写出任何经验则降级记录为轻度 */
export function finalizeDepth(args: {
  routed: "light" | "deep";
  wrote: boolean;
}): { depth: "light" | "deep"; route?: DiagnosisRouteView } {
  if (args.routed === "deep" && !args.wrote) {
    const reason = "深度复盘未产出可沉淀内容，按轻度诊断记录";
    return { depth: "light", route: { from: "deep", to: "light", reason, at: Date.now() } };
  }
  return { depth: args.routed };
}