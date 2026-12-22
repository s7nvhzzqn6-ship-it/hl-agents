import type { CorrectionFixture, TurnTrace } from "./learning.ts";
import { hasInstructionOverride, normalizeRuleText, preferenceCoreText } from "./learning-guard.ts";
import { learningRelevance, learningTokens } from "./learning-relevance.ts";

/**
 * 轻量候选预检：在规则/偏好进入注入集合前，用来源轨迹做一次确定性「回放」——
 * 候选文本至少要和来源轨迹（用户请求、纠正指令、工具摘要/错误）有词面重叠，
 * 否则视为模型凭空发挥，拒绝落库。它不是模型效果评测，只是低成本的 grounded 校验。
 */
export interface ReplayCheckResult {
  ok: boolean;
  score: number;
  reason?: string;
}

const MIN_REPLAY_SCORE = 2;
const MAX_GROUNDING_CHARS = 20_000;

export function traceGroundingText(trace: TurnTrace): string {
  const parts: string[] = [trace.user];
  if (trace.assistant) parts.push(trace.assistant);
  if (trace.corrections?.length) parts.push(trace.corrections.join("\n"));
  if (trace.correctionInstructions?.length) parts.push(trace.correctionInstructions.join("\n"));
  for (const tool of trace.tools.slice(0, 30)) {
    if (tool.summary) parts.push(tool.summary);
    if (tool.preview) parts.push(tool.preview);
  }
  return parts.join("\n").slice(0, MAX_GROUNDING_CHARS);
}

/** 候选规则/偏好的 grounded 回放校验；不传 sourceText 时保持兼容（视为通过）。 */
export function replayCandidateText(candidate: string, sourceText: string): ReplayCheckResult {
  const candidateText = candidate.trim();
  if (!candidateText) return { ok: false, score: 0, reason: "empty candidate" };
  if (hasInstructionOverride(candidateText)) {
    return { ok: false, score: 0, reason: "instruction-override text" };
  }
  if (!sourceText.trim()) return { ok: true, score: 0 };
  const queryTokens = learningTokens(sourceText);
  if (queryTokens.size === 0) return { ok: true, score: 0 };
  const score = learningRelevance(candidateText, "", queryTokens);
  if (score < MIN_REPLAY_SCORE) {
    return { ok: false, score, reason: "not grounded in source trace" };
  }
  return { ok: true, score };
}

/** 按历史纠正回放样本匹配候选；返回相似度足够的 fixture id（从高到低）。 */
export function matchCorrectionFixtures(
  candidate: string,
  fixtures: readonly CorrectionFixture[],
): Array<{ id: string; score: number }> {
  const text = candidate.trim();
  if (!text) return [];
  const out: Array<{ id: string; score: number }> = [];
  for (const fixture of fixtures) {
    const tokens = learningTokens(fixture.query + "\n" + fixture.correction);
    if (tokens.size === 0) continue;
    const score = learningRelevance(text, "", tokens);
    if (score >= MIN_REPLAY_SCORE) out.push({ id: fixture.id, score });
  }
  return out.sort((left, right) => right.score - left.score).slice(0, 5);
}

/** 技能候选正文是否直接违反当前活跃的 avoid 偏好；用于技能自动升级前预检。 */
export function findPreferenceConflict(
  candidateBody: string,
  preferences: readonly { kind: "prefer" | "avoid"; text: string; status?: string }[],
): string | undefined {
  const body = normalizeRuleText(candidateBody);
  if (!body) return undefined;
  for (const preference of preferences) {
    if (preference.kind !== "avoid") continue;
    if (preference.status && preference.status !== "active") continue;
    const core = preferenceCoreText(preference.text);
    if (core.length >= 4 && body.includes(core)) return preference.text;
  }
  return undefined;
}

export interface SkillReplayCase {
  turnId: string;
  text: string;
}

/** 从历史轨迹中提取某技能失败/被纠正的案例，作为技能正文改动的回归回放集。 */
export function skillReplayCasesForSkill(
  traces: readonly TurnTrace[],
  skill: string,
  limit = 12,
): SkillReplayCase[] {
  const out: SkillReplayCase[] = [];
  for (const trace of traces) {
    const used = trace.tools.some(
      (tool) => tool.name === "skill_load" && tool.state === "done" && tool.skill === skill,
    );
    if (!used) continue;
    const failed =
      trace.status !== "done" ||
      trace.toolErrors > 0 ||
      (trace.corrections?.length ?? 0) > 0 ||
      (trace.correctionInstructions?.length ?? 0) > 0 ||
      trace.signals.includes("budget_steps") ||
      trace.signals.includes("budget_tools") ||
      trace.signals.includes("subagent_failure");
    if (!failed) continue;
    const parts: string[] = [trace.user];
    if (trace.corrections?.length) parts.push(...trace.corrections);
    if (trace.correctionInstructions?.length) parts.push(...trace.correctionInstructions);
    for (const tool of trace.tools) {
      if (tool.state === "error" || tool.preview) {
        if (tool.summary) parts.push(tool.summary);
        if (tool.preview) parts.push(tool.preview);
      }
    }
    const text = parts.join("\n").trim().slice(0, 6_000);
    if (!text) continue;
    out.push({ turnId: trace.turnId, text });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 用自动沉淀的纠正回放样本做改前/改后覆盖对比：
 * - before：当前生效内容对历史纠正样本的覆盖数；
 * - after：加入候选后的覆盖数；
 * - 存在来源纠正样本时，候选还必须命中该样本，避免候选与用户纠正脱节。
 * 结果同时写入改进账本，供后续追溯与净收益回滚。
 */
export function evaluateCaseReplay(
  fixtures: readonly CorrectionFixture[],
  beforeTexts: readonly string[],
  candidateText: string,
  options?: { requireFixtureId?: string },
): { before: number; after: number; delta: number; cases: number; passed: boolean; reason?: string } {
  const candidate = candidateText.trim();
  if (fixtures.length === 0) {
    return { before: 0, after: 0, delta: 0, cases: 0, passed: true };
  }
  const covers = (texts: readonly string[]) =>
    fixtures.reduce(
      (count, fixture) =>
        count + (matchCorrectionFixtures(texts.join("\n"), [fixture]).length > 0 ? 1 : 0),
      0,
    );
  const before = covers(beforeTexts);
  const after = covers([...beforeTexts, candidate]);
  const required = options?.requireFixtureId
    ? fixtures.find((fixture) => fixture.id === options.requireFixtureId)
    : undefined;
  if (required && matchCorrectionFixtures(candidate, [required]).length === 0) {
    return {
      before,
      after,
      delta: after - before,
      cases: fixtures.length,
      passed: false,
      reason: `candidate does not cover correction fixture ${required.id}`,
    };
  }
  const passed = after >= before;
  return {
    before,
    after,
    delta: after - before,
    cases: fixtures.length,
    passed,
    ...(passed ? {} : { reason: "case replay coverage decreased" }),
  };
}

export function replaySkillBody(body: string, cases: readonly SkillReplayCase[]): number {
  let score = 0;
  for (const item of cases) {
    const tokens = learningTokens(item.text);
    if (tokens.size === 0) continue;
    score += learningRelevance(body, "", tokens);
  }
  return score;
}

/** 候选技能正文相对上一版在历史失败/纠正案例上的覆盖不能明显回退。 */
export function compareSkillReplay(
  previousBody: string,
  candidateBody: string,
  cases: readonly SkillReplayCase[],
): { ok: boolean; before: number; after: number; reason?: string } {
  if (cases.length === 0) return { ok: true, before: 0, after: 0 };
  const before = replaySkillBody(previousBody, cases);
  const after = replaySkillBody(candidateBody, cases);
  const floor = before > 0 ? before - Math.max(1, Math.floor(before * 0.15)) : 0;
  if (after < floor) {
    return {
      ok: false,
      before,
      after,
      reason: `replay regression on ${cases.length} historical failure case(s): ${before} -> ${after}`,
    };
  }
  return { ok: true, before, after };
}

/** 规则候选：trigger 命中权重更高，action 做正文补分。 */
export function replayRuleCandidate(
  trigger: string,
  action: string,
  sourceText: string,
): ReplayCheckResult {
  const combined = trigger + " " + action;
  if (hasInstructionOverride(combined)) {
    return { ok: false, score: 0, reason: "instruction-override text" };
  }
  if (!sourceText.trim()) return { ok: true, score: 0 };
  const queryTokens = learningTokens(sourceText);
  if (queryTokens.size === 0) return { ok: true, score: 0 };
  const score = learningRelevance(trigger, action, queryTokens);
  if (score < MIN_REPLAY_SCORE) {
    return { ok: false, score, reason: "not grounded in source trace" };
  }
  return { ok: true, score };
}
