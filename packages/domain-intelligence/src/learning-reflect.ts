import { mergeUsage } from "@hl/ai";
import type { Provider, Usage, UsageCall } from "@hl/ai";
import type { KnowledgeSearchResultView } from "@hl/contracts";
import { redactSecrets } from "@hl/harness";
import type { KnowledgeStore } from "@hl/domain-memory";
import { CONCRETE_ACTION, hasInstructionOverride } from "./learning-guard.ts";
import {
  firstValidEvidence,
  matchCorrectionFixtures,
  traceGroundingText,
} from "./learning-eval.ts";
import { taskOutcomeOf, hasUserCorrection, verificationDigest } from "./learning-outcome.ts";
import { tryParseJsonObject } from "./json.ts";
import type { PreferenceDraft } from "./learning-preferences.ts";
import type { RuleDraft } from "./learning-rules.ts";
import type { ImprovementLedgerStore } from "./improvement-ledger.ts";
import type {
  CorrectionFixture,
  LearningAuditRecord,
  LearningRecallHit,
  LearningStats,
  TurnTrace,
} from "./learning.ts";

const MAX_LESSONS = 2;
const MAX_BODY = 4_000;
const MIN_BODY = 80;
const MAX_TITLE = 80;
const MIN_TITLE = 4;
const MAX_EXISTING_BODY = 800;
const MAX_TOOL_OUTPUT = 1_200;
const MAX_REFERENCE_DOCS = 5;
const MAX_AUTO_DOCS = 200;

/** 五段式结构：runbook 必须完整；pitfall 只要求现象与做法。 */
const RUNBOOK_SECTIONS = ["## 触发条件", "## 前置检查", "## 步骤", "## 验证", "## 已知坑"] as const;
const PITFALL_SECTIONS = ["## 现象", "## 正确做法"] as const;
const MAX_RULES = 1;
const MIN_RULE_TRIGGER = 4;
const MAX_RULE_TRIGGER = 120;
const MIN_RULE_ACTION = 8;
const MAX_RULE_ACTION = 240;

export interface ReflectDeps {
  botId: string;
  provider: Provider;
  model: string;
  /** 模型条目账单名；缺省用 model */
  modelName?: string;
  /** 每次复盘模型调用的用量回调（含实际模型名与调用时间） */
  onUsage?: (call: UsageCall) => void;
  knowledge: KnowledgeStore;
  signal: AbortSignal;
  toolOutput: (callId: string) => Promise<string | null>;
  /** 技能使用与历史结果摘要，供模型判断失败原因 */
  skillUsage?: string;
  /** 历史纠正回放样本；用于候选知识写入前的改前/改后覆盖预检 */
  fixtures?: readonly CorrectionFixture[];
  /** 当前已生效规则/偏好/技能摘要；交给模型判断避免重复与冲突 */
  knownLearnings?: string;
  /** 近期相关轨迹摘要；帮助模型识别重复模式而非只看单轮 */
  relatedHistory?: string;
  /** 近期被拒绝/回滚的改进；帮助模型避免重复失败尝试 */
  improvementFeedback?: string;
  logger?: (event: Record<string, unknown>) => void;
}

export interface ReflectWrite {
  id: string;
  kind: "pitfall" | "runbook";
  title: string;
  mode: "create" | "replace";
  confidence: "high" | "medium";
}

/** 复盘发现的可复用能力缺口；用于提示用户补技能/工具，不自动创建技能。 */
export interface CapabilityGapDraft {
  summary: string;
  missingCapability: string;
  suggestedSkill?: string;
  evidence: string;
}

export interface ReflectOutcome {
  written: ReflectWrite[];
  skipped: Array<{ title?: string; reason: string }>;
  selfAssessment: string;
  /** 达到客观失败证据、可进入试用期的规则；由宿主决定是否启用与物化 */
  rules: RuleDraft[];
  /** 从用户否定里提炼的偏好/禁忌；由宿主去重后注入后续回合 */
  preferences: PreferenceDraft[];
  /** 复盘识别到的能力缺口；始终存在，没有时为 [] */
  capabilityGaps: CapabilityGapDraft[];
  /** provider 实际报告的 token 用量（含缓存口径），用于外环预算记账 */
  usage: Usage;
}

interface Candidate {
  id: string;
  title: string;
  type: "pitfall" | "runbook";
  tags: string[];
  body: string;
  auto: boolean;
}

interface LessonDraft {
  kind?: unknown;
  title?: unknown;
  tags?: unknown;
  confidence?: unknown;
  existingId?: unknown;
  skillName?: unknown;
  body?: unknown;
  evidence?: unknown;
}

/** 哪些 Turn 值得花一次模型调用复盘；纯聊天、单步成功不跑。 */
export function shouldReflect(trace: TurnTrace): boolean {
  if (hasUserCorrection(trace)) return true;
  if (trace.toolCalls === 0 && trace.toolErrors === 0) return false;
  // 技能加载成功但用它做事失败：必须复盘，才能把坑写成 pitfall 回流。
  const skillFailure =
    taskOutcomeOf(trace) === "failure"
      ? trace.tools.some((tool) => tool.name === "skill_load" && tool.state === "done" && tool.skill)
      : false;
  if (skillFailure) return true;
  const objectiveFailure =
    trace.status !== "done" ||
    trace.toolErrors > 0 ||
    trace.signals.includes("budget_steps") ||
    trace.signals.includes("budget_tools") ||
    trace.signals.includes("subagent_failure") ||
    trace.signals.includes("friction");
  const complex =
    trace.toolCalls >= 4 ||
    trace.steps >= 5 ||
    trace.signals.includes("complex") ||
    trace.signals.includes("long");
  return objectiveFailure || complex || trace.steerCount > 0;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s`~!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?，。！？：；“”‘’（）【】]+/g, "");
}

const PREF_MIN_TEXT = 6;
const PREF_MAX_TEXT = 160;
const MAX_CAPABILITY_GAPS = 2;
const MAX_GAP_SUMMARY = 200;
const MAX_GAP_MISSING = 300;
const GAP_SKILL_NAME = /^[a-z0-9][a-z0-9._-]{2,39}$/;

/** 能力缺口：evidence 必须能在轨迹原文中逐字命中，无效条目直接丢弃。 */
function capabilityGapDrafts(value: unknown, sourceText: string): CapabilityGapDraft[] {
  if (!Array.isArray(value)) return [];
  const out: CapabilityGapDraft[] = [];
  for (const item of value.slice(0, MAX_CAPABILITY_GAPS)) {
    if (!item || typeof item !== "object") continue;
    const draft = item as {
      summary?: unknown;
      missingCapability?: unknown;
      suggestedSkill?: unknown;
      evidence?: unknown;
    };
    if (typeof draft.summary !== "string" || typeof draft.missingCapability !== "string") continue;
    const summary = clip(draft.summary.replace(/\s+/g, " ").trim(), MAX_GAP_SUMMARY);
    const missingCapability = clip(
      draft.missingCapability.replace(/\s+/g, " ").trim(),
      MAX_GAP_MISSING,
    );
    if (!summary || !missingCapability) continue;
    const evidence = firstValidEvidence(draft.evidence, sourceText);
    if (!evidence) continue;
    const skillRaw = typeof draft.suggestedSkill === "string" ? draft.suggestedSkill.trim() : "";
    const suggestedSkill = GAP_SKILL_NAME.test(skillRaw) ? skillRaw : undefined;
    out.push({
      summary,
      missingCapability,
      ...(suggestedSkill ? { suggestedSkill } : {}),
      evidence,
    });
  }
  return out;
}

function preferenceDrafts(value: unknown, sourceText: string): PreferenceDraft[] {
  if (!Array.isArray(value)) return [];
  const out: PreferenceDraft[] = [];
  for (const item of value.slice(0, 1)) {
    if (!item || typeof item !== "object") continue;
    const draft = item as { kind?: unknown; text?: unknown; evidence?: unknown };
    if (draft.kind !== "prefer" && draft.kind !== "avoid") continue;
    const text = typeof draft.text === "string" ? draft.text.replace(/\s+/g, " ").trim() : "";
    if (text.length < PREF_MIN_TEXT || text.length > PREF_MAX_TEXT) continue;
    if (hasInstructionOverride(text)) continue;
    const evidence = firstValidEvidence(draft.evidence, sourceText);
    out.push({ kind: draft.kind, text, ...(evidence ? { evidence } : {}) });
  }
  return out;
}

function hasSections(body: string, sections: readonly string[]): boolean {
  return sections.every((section) => {
    const label = section.replace(/^##\s*/, "");
    return new RegExp(
      "(^|\\n)\\s*(?:#{1,6}\\s*|[-*]\\s*)?(?:\\*\\*)?" + label,
    ).test(body);
  });
}

async function findCandidates(
  knowledge: KnowledgeStore,
  botId: string,
  trace: TurnTrace,
): Promise<Candidate[]> {
  const failedNames = trace.tools
    .filter((tool) => tool.state === "error")
    .map((tool) => tool.name);
  const query = clip([trace.user, ...failedNames].join(" "), 500);
  let results: KnowledgeSearchResultView[] = [];
  try {
    results = await knowledge.search(botId, query, { limit: 8 });
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const result of results) {
    if (result.type !== "pitfall" && result.type !== "runbook") continue;
    const doc = await knowledge.read(botId, result.id).catch(() => null);
    if (!doc || doc.status === "archived") continue;
    if (doc.type !== "pitfall" && doc.type !== "runbook") continue;
    out.push({
      id: doc.id,
      title: doc.title,
      type: doc.type === "runbook" ? "runbook" : "pitfall",
      tags: doc.tags,
      body: clip(doc.body, MAX_EXISTING_BODY),
      auto: doc.tags.includes("auto") && !doc.lockedByUser,
    });
    if (out.length >= MAX_REFERENCE_DOCS) break;
  }
  return out;
}

async function buildDigest(
  deps: ReflectDeps,
  trace: TurnTrace,
  candidates: Candidate[],
): Promise<string> {
  const failed = trace.tools.filter((tool) => tool.state === "error").slice(0, 3);
  const outputs: string[] = [];
  for (const tool of failed) {
    const raw = await deps.toolOutput(tool.callId).catch(() => null);
    const text = redactSecrets(raw || tool.preview || "").trim();
    if (text) {
      outputs.push(
        "工具：" +
          tool.name +
          "（" +
          tool.callId +
          "）\n" +
          clip(text, MAX_TOOL_OUTPUT),
      );
    }
  }
  // 长轨迹 90 步只展示前 12 步会完全看不到后半段重复/卡点，改为首尾抽样并在标题里标注总数。
  const digestTools =
    trace.tools.length <= 14
      ? trace.tools
      : [...trace.tools.slice(0, 6), ...trace.tools.slice(-8)];
  const toolLines = digestTools
    .map(
      (tool) =>
        "- " +
        tool.name +
        " [" +
        tool.state +
        "]" +
        (tool.summary ? " " + tool.summary : "") +
        (tool.errorCode ? " (" + tool.errorCode + ")" : ""),
    )
    .join("\n");
  const candidateText =
    candidates.length > 0
      ? candidates
          .map(
            (doc) =>
              "id: " +
              doc.id +
              "\n类型：" +
              doc.type +
              (doc.auto ? "（自动文档，可改写）" : "（用户文档，只读参考）") +
              "\n标题：" +
              doc.title +
              "\n正文：\n" +
              doc.body,
          )
          .join("\n\n---\n\n")
      : "（暂无）";
  return [
    "任务输入：",
    clip(trace.user, 2_000),
    "",
    "本轮结果：" +
      trace.status +
      (trace.errorCode ? "（" + trace.errorCode + "）" : "") +
      "；耗时 " +
      Math.round((trace.durationMs || 0) / 1000) +
      "s；步数 " +
      trace.steps +
      "；工具 " +
      trace.toolCalls +
      "；失败 " +
      trace.toolErrors +
      "；插话 " +
      trace.steerCount,
    "客观信号：" + (trace.signals.join(", ") || "无"),
    ...(trace.skillGuardRejections
      ? [
          `技能门禁拒绝：${trace.skillGuardRejections} 次（SKILL_WRAPPER_PREFERRED/SKILL_SCRIPT_PREFERRED）` +
            (trace.skillGuardFriction?.length
              ? `；明细：${trace.skillGuardFriction
                  .map((item) => `${item.skill}(${item.code})×${item.count}`)
                  .join("、")}`
              : ""),
        ]
      : []),
    "客观验证：" + verificationDigest(trace.verification),
    "",
    "用户纠正原文：" + ((trace.corrections ?? []).join(" / ") || "（无）"),
    "用户纠正/改写后的完整要求：" +
      ((trace.correctionInstructions ?? []).join("\n---\n") || "（无）"),
    "",
    "工具调用（共 " +
      trace.toolCalls +
      " 次" +
      (trace.tools.length < trace.toolCalls
        ? "，轨迹保留首尾 " + trace.tools.length + " 条"
        : "") +
      "）：",
    toolLines || "（无）",
    "",
    "技能使用：" + (deps.skillUsage || "（无）"),
    "",
    "失败输出：",
    outputs.join("\n\n---\n\n") || "（无）",
    "",
    "助手回复：",
    clip(trace.assistant, 3_000) || "（无）",
    "",
    "已有相关文档：",
    candidateText,
    "",
    "当前已生效的自我学习（避免重复，按需改进；与用户本次要求冲突时以本次为准）：",
    clip(deps.knownLearnings || "（无）", 4_000),
    ...(deps.relatedHistory
      ? ["", "近期相关轨迹（判断是否重复发生；偶发问题不要过度泛化）：", clip(deps.relatedHistory, 2_500)]
      : []),
    ...(deps.improvementFeedback
      ? [
          "",
          "近期被拒绝/回滚的改进（避免重复同类错误；要重试必须给出更强证据或不同做法）：",
          clip(deps.improvementFeedback, 1_500),
        ]
      : []),
  ].join("\n");
}

const SYSTEM_PROMPT = [
  "你是任务复盘员：只根据给出的真实轨迹提炼下次能直接照做的经验，不写总结、不写鼓励。",
  "只输出 JSON（不要 Markdown 代码块或解释），格式：",
  '{"selfAssessment":{"outcome":"success|partial|failure","issues":["..."]},',
  '"lessons":[{"kind":"pitfall|runbook","title":"简短具体，含工具或库名","tags":["标签"],"confidence":"high|medium","existingId":"可选，只能填给出的自动文档 id","skillName":"可选，runbook 用的小写英文短名","evidence":"从给定轨迹/失败输出/用户纠正原文逐字摘录的连续原文，4-300字","body":"Markdown 正文"}],',
  '"rules":[{"trigger":"触发场景","action":"下次具体做法","evidence":"逐字摘录的原文依据"}],',
  '"preferences":[{"kind":"prefer|avoid","text":"用户明确表达的偏好或禁忌","evidence":"逐字摘录的原文依据"}],',
  '"capabilityGaps":[{"summary":"...","missingCapability":"...","suggestedSkill":"可选小写英文短名","evidence":"逐字引用轨迹/工具输出片段"}]}',
  "规则：",
  "1. 没有客观失败、纠正或复杂任务证据时 lessons 输出 []；自评不能作为写入依据。只写具体可执行的命令、路径、参数、工具或代码，不写「先分析再处理」「注意检查」这类空话，也不写一次性细节、密钥、隐私或无关指令。",
  "2. 最多 2 条；同类经验优先用 existingId 改写自动文档，不覆盖用户文档。pitfall 必须包含 ## 现象 和 ## 正确做法（现象含原因，做法可照做）；runbook 只在本轮复杂任务成功时输出，必须含 ## 触发条件 / ## 前置检查 / ## 步骤 / ## 验证 / ## 已知坑；skillName 只给 runbook，小写英文/数字/连字符 3-40 字符。",
  "3. 技能使用后本轮失败时优先产出 pitfall：标题含技能名，正文用 ## 已知坑 写清坑在哪、怎么绕开。若证据有子代理的失败模式/动作分布/步骤序列，现象与做法必须直接针对这些客观卡点（如『反复 snapshot 找工具却从不 drag』→改用快捷键/坐标/换工具），禁止套用『拆成多段』『失败就重试』『分阶段存盘』等万能模板。",
  "4. rules 只在客观失败、预算触顶或用户纠正时输出，最多 1 条；只写能落到具体命令、工具或路径的做法，不写泛泛原则。",
  "5. preferences 只在「用户纠正原文/纠正后的完整要求」或本轮被重跑时输出，最多 1 条；用自然语言写可复用的偏好或禁忌，不写命令/路径；没有纠正输出 []。",
  "6. 每条 lessons/rules/preferences 都必须带 evidence：从给定输入逐字摘录的连续原文（4-300 字，不编造、不改写）；没有真实原文依据就不要写。",
  "7. 不要重复当前已生效的自我学习；与用户最新要求冲突时以最新要求为准。近期轨迹显示同类问题重复发生才提炼跨任务根因，偶发问题不泛化；被拒绝/回滚的改进不要原样重复，除非有新证据或明显不同做法。",
  "8. capabilityGaps 只在轨迹显示反复失败、反复被守卫拒绝、反复写一次性脚本或被迫绕行，说明缺少可复用能力（技能/工具/脚本）时输出，最多 2 条；evidence 必须从给定轨迹/工具输出/摘要中逐字摘录连续原文（4-300 字，不编造、不改写），没有真实原文依据就不要写；suggestedSkill 可选，小写英文/数字/点/下划线/连字符，3-40 字符且以字母或数字开头（^[a-z0-9][a-z0-9._-]{2,39}$）；不要输出泛泛建议。若轨迹出现 SKILL_WRAPPER_PREFERRED / SKILL_SCRIPT_PREFERRED 等技能门禁拒绝，优先分析是技能正文/封装命令说明不足、禁用写法与项目约定冲突，还是缺少合适封装命令：在 lessons 的 pitfall（## 已知坑）写清正确写法与替代命令，必要时用 capabilityGaps 建议技能改进；不要建议绕过门禁或直接改用户已有技能文件。输出 capabilityGaps 时，应同时在 lessons 中给出对应的 runbook（填写 skillName，steps 写清可复用的脚本/命令/验证方式），让后续复用验证通过后能晋升为技能资产。",
].join("\n");

function lessonDrafts(value: unknown): LessonDraft[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is LessonDraft => Boolean(item) && typeof item === "object")
    .slice(0, MAX_LESSONS);
}

function tagsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function evidenceBody(trace: TurnTrace, failed: TurnTrace["tools"]): string {
  const lines = ["## 证据", "- turn: " + trace.turnId];
  if (failed.length > 0) {
    lines.push("- tools: " + failed.map((tool) => tool.callId).join(", "));
  }
  for (const tool of trace.tools) {
    if (tool.subagent) {
      lines.push(
        `- ${tool.name} 子代理内部：步骤=${tool.subagent.steps} 报错=${tool.subagent.errors} 撤销=${tool.subagent.undos} 超批量被拒=${tool.subagent.oversizedBatch}`,
        `  动作分布：${Object.entries(tool.subagent.actions).map(([k, v]) => k + "=" + v).join(" ") || "无"}`,
        `  步骤序列：${tool.subagent.sequence}`,
        `  失败模式：${tool.subagent.patterns.join("；") || "无"}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * 一次复盘调用：读轨迹 → 提炼经验 → 写知识库。
 * 只写 pitfall / runbook，状态统一 draft；不碰 SOUL，也不创建技能。
 */
export async function reflectTrace(deps: ReflectDeps, trace: TurnTrace): Promise<ReflectOutcome> {
  const candidates = await findCandidates(deps.knowledge, deps.botId, trace);
  const digest = await buildDigest(deps, trace, candidates);
  const preferences: PreferenceDraft[] = [];
  let text = "";
  let usage: Usage | undefined;
  const callAt = Date.now();
  for await (const event of deps.provider.complete({
    model: deps.model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: digest },
    ],
    tools: [],
    maxTokens: 2_400,
    signal: deps.signal,
  })) {
    if (event.type === "text") text += event.delta;
    if (event.type === "usage") usage = mergeUsage(usage, event.usage);
  }
  const totalUsage: Usage = usage ?? { inputTokens: 0, outputTokens: 0 };
  if (usage) {
    deps.onUsage?.({
      model: deps.modelName ?? deps.model,
      at: callAt,
      usage,
    });
  }
  const parsed = tryParseJsonObject(text);
  const written: ReflectWrite[] = [];
  const skipped: ReflectOutcome["skipped"] = [];
  const rules: RuleDraft[] = [];
  const assessment = parsed?.selfAssessment;
  const selfAssessment =
    assessment && typeof assessment === "object"
      ? JSON.stringify(assessment).slice(0, 500)
      : "";
  if (!parsed) {
    return {
      written,
      skipped: [{ reason: "invalid JSON" }],
      selfAssessment,
      rules,
      preferences,
      capabilityGaps: [],
      usage: totalUsage,
    };
  }

  const failed = trace.tools.filter((tool) => tool.state === "error");
  const objectiveFailure =
    trace.status !== "done" ||
    trace.toolErrors > 0 ||
    trace.steerCount > 0 ||
    hasUserCorrection(trace) ||
    trace.signals.includes("budget_steps") ||
    trace.signals.includes("budget_tools") ||
    trace.signals.includes("subagent_failure");
  const evidenceSource = traceGroundingText(trace);
  const capabilityGaps = capabilityGapDrafts(parsed.capabilityGaps, evidenceSource);
  if (hasUserCorrection(trace)) {
    preferences.push(...preferenceDrafts(parsed.preferences, evidenceSource));
  }
  const complexSuccess =
    trace.status === "done" &&
    trace.toolCalls >= 4 &&
    trace.toolErrors === 0 &&
    trace.steerCount === 0;

  // 试用规则只从客观失败/纠正里产生；自评不能单独催生人格规则。
  if (objectiveFailure) {
    const drafts = Array.isArray(parsed.rules) ? parsed.rules.slice(0, MAX_RULES) : [];
    for (const draft of drafts) {
      if (!draft || typeof draft !== "object") continue;
      const item = draft as { trigger?: unknown; action?: unknown; evidence?: unknown };
      const trigger = typeof item.trigger === "string" ? item.trigger.trim() : "";
      const action = typeof item.action === "string" ? item.action.trim() : "";
      if (trigger.length < MIN_RULE_TRIGGER || trigger.length > MAX_RULE_TRIGGER) {
        skipped.push({ title: trigger, reason: "rule: invalid trigger length" });
        continue;
      }
      if (action.length < MIN_RULE_ACTION || action.length > MAX_RULE_ACTION) {
        skipped.push({ title: trigger, reason: "rule: invalid action length" });
        continue;
      }
      if (hasInstructionOverride(trigger + " " + action)) {
        skipped.push({ title: trigger, reason: "rule: instruction-override text" });
        continue;
      }
      if (!CONCRETE_ACTION.test(action)) {
        skipped.push({ title: trigger, reason: "rule: no concrete command or tool" });
        continue;
      }
      const evidence = firstValidEvidence(item.evidence, evidenceSource);
      rules.push({ trigger, action, ...(evidence ? { evidence } : {}) });
    }
  }

  let autoDocs = await deps.knowledge
    .view(deps.botId)
    .then(
      (view) =>
        view.docs.filter((doc) => doc.tags.includes("auto") && doc.status !== "archived")
          .length,
    )
    .catch(() => 0);

  for (const draft of lessonDrafts(parsed.lessons)) {
    const kind = draft.kind === "pitfall" || draft.kind === "runbook" ? draft.kind : null;
    const title = typeof draft.title === "string" ? draft.title.trim() : "";
    const body = typeof draft.body === "string" ? draft.body.trim() : "";
    const confidence =
      draft.confidence === "high" || draft.confidence === "medium" ? draft.confidence : null;
    if (!kind) {
      skipped.push({ title, reason: "invalid kind" });
      continue;
    }
    if (!confidence) {
      skipped.push({ title, reason: "low or missing confidence" });
      continue;
    }
    if (title.length < MIN_TITLE || title.length > MAX_TITLE) {
      skipped.push({ title, reason: "invalid title" });
      continue;
    }
    if (body.length < MIN_BODY || body.length > MAX_BODY) {
      skipped.push({ title, reason: "invalid body length" });
      continue;
    }
    if (hasInstructionOverride(body)) {
      skipped.push({ title, reason: "instruction-override text" });
      continue;
    }
    if (!CONCRETE_ACTION.test(body)) {
      skipped.push({ title, reason: "no concrete command or path" });
      continue;
    }
    if (kind === "pitfall" && !objectiveFailure) {
      skipped.push({ title, reason: "pitfall without objective failure" });
      continue;
    }
    if (kind === "runbook" && !complexSuccess) {
      skipped.push({ title, reason: "runbook without complex success" });
      continue;
    }
    const sections = kind === "runbook" ? RUNBOOK_SECTIONS : PITFALL_SECTIONS;
    if (!hasSections(body, sections)) {
      skipped.push({ title, reason: "missing required sections" });
      continue;
    }
    const evidence = firstValidEvidence(draft.evidence, evidenceSource);
    const turnFixture = deps.fixtures?.find((fixture) => fixture.turnId === trace.turnId);
    if (
      turnFixture &&
      !evidence &&
      matchCorrectionFixtures(title + "\n" + body, [turnFixture]).length === 0
    ) {
      skipped.push({ title, reason: "replay: does not cover correction fixture" });
      continue;
    }

    const normalized = normalizeTitle(title);
    const byId =
      typeof draft.existingId === "string"
        ? candidates.find(
            (doc) => doc.id === draft.existingId && doc.auto && doc.type === kind,
          )
        : undefined;
    const byTitle = candidates.find(
      (doc) => doc.auto && doc.type === kind && normalizeTitle(doc.title) === normalized,
    );
    const existing = byId ?? byTitle;
    if (!existing && autoDocs >= MAX_AUTO_DOCS) {
      skipped.push({ title, reason: "auto knowledge document limit reached" });
      continue;
    }
    const skillName =
      kind === "runbook" && typeof draft.skillName === "string" ? draft.skillName.trim() : "";
    const skillTag = /^[a-z0-9][a-z0-9._-]{2,39}$/.test(skillName) ? ["skill:" + skillName] : [];
    const tags = ["auto", "learned", kind, ...skillTag, ...tagsOf(draft.tags)];
    const fullBody = body + "\n\n" + evidenceBody(trace, failed);
    try {
      const doc = await deps.knowledge.write(deps.botId, {
        ...(existing ? { id: existing.id } : {}),
        title,
        type: kind,
        tags: [...new Set(tags)],
        body: fullBody,
        mode: existing ? "replace" : "create",
        actor: "bot",
        status: "draft",
        confidence,
        sourceTurns: [trace.turnId],
        sourceTools: failed.map((tool) => tool.callId),
      });
      written.push({
        id: doc.id,
        kind,
        title: doc.title,
        mode: existing ? "replace" : "create",
        confidence,
      });
      if (!existing) autoDocs += 1;
      deps.logger?.({
        event: "web.learning.reflect.write",
        botId: deps.botId,
        turnId: trace.turnId,
        id: doc.id,
        kind,
        mode: existing ? "replace" : "create",
      });
    } catch (error) {
      skipped.push({
        title,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    written,
    skipped,
    selfAssessment,
    rules,
    preferences,
    capabilityGaps,
    usage: totalUsage,
  };
}

/**
 * 召回后的粗粒度效果回收：
 * - 成功回合里被召回过的 draft 自动转 active；
 * - 连续失败且从未成功的 auto 文档归档。
 * 用户改过或锁定的文档不动。
 */
export async function applyRecallOutcome(
  deps: {
    learning: {
      recordRecallOutcome(
        botId: string,
        turnId: string,
        hits: readonly LearningRecallHit[],
        outcome: "success" | "failure",
      ): Promise<LearningStats>;
      audit(botId: string, record: Omit<LearningAuditRecord, "at" | "botId">): Promise<void>;
    };
    knowledge: KnowledgeStore;
    botId: string;
    /** 改进账本：同步知识改进的试用净收益与转正/回滚状态 */
    improvements?: Pick<ImprovementLedgerStore, "patch">;
    logger?: (event: Record<string, unknown>) => void;
  },
  trace: TurnTrace,
): Promise<void> {
  const hits = trace.lessons ?? [];
  if (hits.length === 0) return;
  const outcome = taskOutcomeOf(trace);
  const stats = await deps.learning.recordRecallOutcome(
    deps.botId,
    trace.turnId,
    hits,
    outcome,
  );
  for (const hit of hits) {
    const doc = await deps.knowledge.read(deps.botId, hit.id).catch(() => null);
    if (!doc || !doc.tags.includes("auto") || doc.lockedByUser || doc.userEdited) continue;
    const stat = stats.docs[hit.id];
    if (!stat) continue;
    let promoted = false;
    let archived = false;
    if (outcome === "success" && doc.status === "draft") {
      try {
        await deps.knowledge.write(deps.botId, {
          id: doc.id,
          title: doc.title,
          type: doc.type,
          tags: doc.tags,
          body: doc.body,
          mode: "replace",
          actor: "bot",
          status: "active",
          confidence: doc.confidence,
          sourceTurns: doc.sourceTurns,
          sourceTools: doc.sourceTools,
        });
        await deps.learning.audit(deps.botId, {
          turnId: trace.turnId,
          action: "knowledge.promote",
          target: doc.id,
          title: doc.title,
          reason: "recalled and turn succeeded",
        });
        promoted = true;
      } catch (error) {
        deps.logger?.({
          event: "web.learning.promote.error",
          botId: deps.botId,
          id: doc.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (
      outcome === "failure" &&
      stat.failures >= 3 &&
      stat.successes === 0 &&
      doc.status !== "archived"
    ) {
      try {
        await deps.knowledge.archive(deps.botId, doc.id);
        await deps.learning.audit(deps.botId, {
          turnId: trace.turnId,
          action: "knowledge.archive",
          target: doc.id,
          title: doc.title,
          reason: "recalled 3 times without success",
        });
        archived = true;
      } catch (error) {
        deps.logger?.({
          event: "web.learning.archive.error",
          botId: deps.botId,
          id: doc.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await deps.improvements
      ?.patch(deps.botId, "knowledge", doc.id, {
        status: archived ? "rolled_back" : promoted || doc.status === "active" ? "active" : "trial",
        trial: { successes: stat.successes, failures: stat.failures },
        ...(archived ? { retiredReason: "recalled 3 times without success" } : {}),
      })
      .catch(() => undefined);
  }
}