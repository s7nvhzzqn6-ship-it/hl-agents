import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "@hl/harness";
import type { TurnView } from "@hl/contracts";
import { negativeFeedbackOf } from "./learning-guard.ts";
import { extractVerificationFromTools, type LearningVerification } from "./learning-outcome.ts";
import type { CapabilityGapDraft } from "./learning-reflect.ts";
import { atomicWriteJson } from "@hl/harness";

/** 每个 Bot 每天允许外环复盘的默认次数与 token 上限；-1 表示不限。 */
export const DEFAULT_LEARNING_CALL_BUDGET = 20;
export const DEFAULT_LEARNING_TOKEN_BUDGET = 100_000;

/** 复盘状态机的显式阶段；主动思考必须等所有轨迹离开这些阶段。 */
export type LearningPhase = "writing" | "queued" | "running";

/** 学习信号：只记录客观事实，不在这里做判断。 */
export type LearningSignal =
  | "failed"
  | "aborted"
  | "tool_error"
  | "budget_steps"
  | "budget_tools"
  | "complex"
  | "long"
  | "user_steer"
  | "user_correction"
  | "delegated"
  | "scheduled"
  | "subagent_failure"
  | "friction";

export type LearningSource = "user" | "delegated" | "scheduled";

export interface LearningToolTrace {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
  /** skill_load 成功时加载的技能名 */
  skill?: string;
  summary?: string;
  errorCode?: string;
  preview?: string;
  /** computer_task 子代理内部的失败特征；只留客观计数，供复盘定位坑 */
  subagent?: {
    steps: number;
    errors: number;
    undos: number;
    oversizedBatch: number;
    /** 动作分布：snapshot/screenshot/click/drag/escape/type/press/wait 等 */
    actions: Record<string, number>;
    /** 压缩步骤序列（每步主导动作，连续重复合并），让复盘看到"一直在找工具"这类模式 */
    sequence: string;
    /** 检测到的失败模式，如"反复 snapshot 找工具但从未 drag" */
    patterns: string[];
  };
}

export type LearningRecallHit = {
  id: string;
  title: string;
  type: "pitfall" | "runbook";
  score: number;
};

/** 一轮 Turn 的脱敏轨迹；只用于后续学习，不回到对话上下文。 */
export interface TurnTrace {
  version: 1;
  turnId: string;
  botId: string;
  status: TurnView["status"];
  errorCode?: string;
  source: LearningSource;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  steerCount: number;
  /** 用户明确否定/要求重做的原文片段；只保留触发词，不存整段话 */
  corrections: string[];
  /** 用户给出/修改后的完整纠正指令（重跑时的新输入或插话全文，脱敏截断） */
  correctionInstructions?: string[];
  /** 客观验证结果（mdrun 报告 / 测试命令退出码），有则用于任务结果判定与界面排查 */
  verification?: LearningVerification;
  signals: LearningSignal[];
  /** 主模型或执行子代理触发技能门禁拒绝（SKILL_WRAPPER_PREFERRED / SKILL_SCRIPT_PREFERRED）的次数 */
  skillGuardRejections?: number;
  /** 按技能聚合的门禁拒绝明细，供复盘与技能改进草稿使用 */
  skillGuardFriction?: Array<{ skill: string; code: string; count: number }>;
  user: string;
  assistant: string;
  tools: LearningToolTrace[];
  files: string[];
  /** 本轮开始前主动召回的经验；用于统计“召回后是否变好” */
  lessons: LearningRecallHit[];
  /** 本轮注入的试用规则 id；用于试用期效果统计 */
  rules?: string[];
  /** 本轮是否来自主 Bot/其他 Bot 委派；此类轨迹只沉淀专业知识/技能，不生成个人事实与 SOUL 规则 */
  delegated?: boolean;
  /** 本轮注入的偏好/禁忌 id；用于效果统计 */
  preferences?: string[];
  /** 本轮 token 用量与估算费用（用于按规则/技能维度的成本对比） */
  inputTokens?: number;
  outputTokens?: number;
  cost?: number | null;
}

export interface TurnTraceOptions {
  lessons?: LearningRecallHit[];
  rules?: string[];
  preferences?: string[];
  delegated?: boolean;
}

export type LearningAuditAction =
  | "knowledge.write"
  | "knowledge.promote"
  | "knowledge.archive"
  | "reflect.skip"
  | "reflect.error"
  | "rule.proposed"
  | "rule.materialize"
  | "rule.retire"
  | "preference.proposed"
  | "preference.retire"
  | "skill.promote"
  | "skill.upgrade"
  | "skill.rollback"
  | "skill.skip";

export interface LearningAuditRecord {
  at: string;
  botId: string;
  turnId: string;
  action: LearningAuditAction;
  kind?: "pitfall" | "runbook";
  target?: string;
  title?: string;
  confidence?: "high" | "medium";
  reason?: string;
  evidence?: string[];
}

export interface LearningDocStat {
  recalls: number;
  successes: number;
  failures: number;
  lastTurnId?: string;
  lastAt?: string;
}

export interface LearningStats {
  version: 1;
  docs: Record<string, LearningDocStat>;
}

/** 外环预算：次数与 token 双上限，按自然日归零。 */
export interface LearningBudget {
  date: string;
  count: number;
  tokens: number;
  /** -1 表示不限次数 */
  callLimit: number;
  /** -1 表示不限 token */
  tokenLimit: number;
}

export type LearningFeedbackType = "replayed" | "aborted" | "corrected";

export interface LearningFeedback {
  at: string;
  botId: string;
  turnId: string;
  type: LearningFeedbackType;
  code?: string;
  /** 用户重跑时的新输入；只保留开头，够归因即可 */
  text?: string;
}

export interface LearningStoreOptions {
  now?: () => Date;
  /** 每个 Bot 保留的轨迹条数 */
  maxTraces?: number;
  /** 轨迹最长保留天数 */
  retentionDays?: number;
}

/** 自动沉淀的纠正回放样本：原任务请求 + 用户纠正指令，用于候选规则/偏好的 grounded 回放。 */
export interface CorrectionFixture {
  id: string;
  turnId: string;
  query: string;
  correction: string;
  createdAt: string;
  updatedAt: string;
}

export interface CorrectionFixturesFile {
  version: 1;
  fixtures: CorrectionFixture[];
  updatedAt: string;
}

export type CapabilityGapStatus = "open" | "dismissed";

/** 复盘沉淀的能力缺口记录；同一缺口重复出现时累加 count 并刷新 lastSeenAt。 */
export interface CapabilityGapRecord {
  id: string;
  summary: string;
  missingCapability: string;
  suggestedSkill?: string;
  evidence: string;
  turnId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  count: number;
  status: CapabilityGapStatus;
  /** 已由该缺口自动创建的自建技能草稿名（避免重复创建） */
  draftedSkill?: string;
}

export interface CapabilityGapsFile {
  version: 1;
  gaps: CapabilityGapRecord[];
  updatedAt: string;
}

export type SkillDraftStatus = "pending" | "approved" | "dismissed";

export interface SkillDraftAssetRecord {
  name: string;
  kind?: "script" | "template";
  content: string;
}

/** 能力缺口自动生成的技能草稿：需用户在学习页确认/编辑后才发布为自建技能。 */
export interface SkillDraftRecord {
  id: string;
  gapId: string;
  name: string;
  description: string;
  triggers: string[];
  body: string;
  assets?: SkillDraftAssetRecord[];
  status: SkillDraftStatus;
  createdAt: string;
  updatedAt: string;
  /** 发布后的实际技能名（approved 时） */
  skill?: string;
  /** create=新建自建技能；improve=针对已有技能的门禁/元数据改进草稿 */
  kind?: "create" | "improve";
  /** kind=improve 时建议修改的目标技能名 */
  targetSkill?: string;
}

export interface SkillDraftsFile {
  version: 1;
  drafts: SkillDraftRecord[];
  updatedAt: string;
}

export interface SkillDraftInput {
  gapId: string;
  name: string;
  description: string;
  triggers: string[];
  body: string;
  assets?: SkillDraftAssetRecord[];
  kind?: "create" | "improve";
  targetSkill?: string;
}

/** 单轮里技能门禁拒绝的客观证据（用于任务后生成技能改进草稿） */
export interface SkillGuardFrictionEvent {
  skill: string;
  code: string;
  evidence: string;
}

interface SkillFrictionFile {
  version: 1;
  skills: Record<
    string,
    {
      skill: string;
      count: number;
      wrapper: number;
      script: number;
      lastCode: string;
      evidence: string;
      turnId: string;
      updatedAt: string;
    }
  >;
  updatedAt: string;
}

const MAX_FIXTURES = 40;
const MAX_CAPABILITY_GAPS_TOTAL = 100;
const CAPABILITY_GAP_SKILL_NAME = /^[a-z0-9][a-z0-9._-]{2,39}$/;

function normalizeGapKey(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const MAX_USER_CHARS = 8_000;
const MAX_ASSISTANT_CHARS = 16_000;
const MAX_TOOL_PREVIEW_CHARS = 2_000;
const MAX_TOOLS = 50;
const MAX_FILES = 20;
/** 超过这个工具调用数视为复杂任务，供后续复盘使用 */
const COMPLEX_TOOL_CALLS = 8;
const LONG_TURN_MS = 90_000;

function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() + "-" + month + "-" + day;
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

function clip(value: string | undefined, max: number): string {
  const text = value ?? "";
  return text.length <= max ? text : text.slice(0, max);
}

/** 工具输出可能带密钥；先脱敏再截断，再落盘。 */
function safeClip(value: string | undefined, max: number): string {
  return clip(redactSecrets(value ?? ""), max);
}

/** 长轨迹保留首尾：只留前 50 步会把真正卡住的后半段（以及最后在做什么）全部丢掉。 */
function sampleTools<T>(tools: readonly T[], max: number): T[] {
  if (tools.length <= max) return [...tools];
  const head = Math.floor(max / 2);
  return [...tools.slice(0, head), ...tools.slice(tools.length - (max - head))];
}

function sourceOf(turn: TurnView): LearningSource {
  if (turn.forwardedBy) return "delegated";
  if (turn.clientTurnId.startsWith("sched-")) return "scheduled";
  return "user";
}

/** 插话里只取明确否定的片段；普通插话不算纠正。 */
export function correctionsOf(turn: TurnView): string[] {
  const found: string[] = [];
  for (const message of turn.userMessages ?? []) {
    const phrase = negativeFeedbackOf(message.content);
    if (phrase && !found.includes(phrase)) found.push(phrase);
    if (found.length >= 3) break;
  }
  return found;
}

/** 用户插话纠正的完整指令（仅明确否定的插话）；脱敏并截断，供复盘提炼偏好/规则。 */
export function correctionInstructionsOf(turn: TurnView): string[] {
  const found: string[] = [];
  for (const message of turn.userMessages ?? []) {
    if (!negativeFeedbackOf(message.content)) continue;
    const text = safeClip(message.content.replace(/\s+/g, " ").trim(), 600);
    if (text && !found.includes(text)) found.push(text);
    if (found.length >= 3) break;
  }
  return found;
}

/**
 * 从 computer_task.steps 里提炼"动作分布 + 压缩序列 + 失败模式"。
 * 复盘模型只看得到文字摘要，必须把"13 次 snapshot、0 次 drag"这种真正的卡点
 * 直接摆出来，否则它会套用"任务被中止就拆段"的万能模板，学不到正确教训。
 */
export function analyzeSubagentSteps(
  steps: readonly { state?: string; summary?: string; preview?: string }[],
): NonNullable<LearningToolTrace["subagent"]> | undefined {
  if (steps.length === 0) return undefined;
  const actions: Record<string, number> = {};
  let errors = 0;
  let undos = 0;
  let oversizedBatch = 0;
  const seq: string[] = [];
  // 行命令里出现的动作词；顺序即优先级（一条 batch 里可能有多个动作）。
  const ACTIONS: Array<[RegExp, string]> = [
    [/\bsnapshot\b/i, "snapshot"],
    [/\bscreenshot\b/i, "screenshot"],
    [/\bdrag\b/i, "drag"],
    [/\bclick\b|click_text/i, "click"],
    [/\btype\b/i, "type"],
    [/\bpress\b/i, "press"],
    [/\bwait\b/i, "wait"],
    [/\bwindows\b/i, "windows"],
    [/\bactivate\b/i, "activate"],
    [/\bdoctor\b/i, "doctor"],
    [/\bnavigate|\bopen\b/i, "navigate"],
  ];
  for (const step of steps) {
    if (step.state === "error") errors += 1;
    const text = (step.summary ?? "") + " " + (step.preview ?? "");
    if (/ctrl\+?z|撤销/i.test(text)) undos += 1;
    if (/1\.\.12|超过 12|超限|must be an array|整批不执行/i.test(text)) oversizedBatch += 1;
    // 统计这一步里所有动作词
    let dominant = "";
    for (const [re, name] of ACTIONS) {
      const hits = (text.match(re) ?? []).length;
      if (hits > 0) {
        actions[name] = (actions[name] ?? 0) + hits;
        if (!dominant) dominant = name;
      }
    }
    if (/escape/i.test(text)) actions.escape = (actions.escape ?? 0) + (text.match(/escape/gi) ?? []).length;
    seq.push(dominant || "other");
  }
  // 压缩连续重复：snapshot,snapshot,snapshot -> snapshot×3
  const parts: string[] = [];
  for (const item of seq) {
    const last = parts[parts.length - 1];
    if (last && last.startsWith(item + "×")) {
      parts[parts.length - 1] = item + "×" + (Number(last.slice(item.length + 1)) + 1);
    } else if (last && last === item) {
      parts[parts.length - 1] = item + "×2";
    } else {
      parts.push(item);
    }
  }
  const sequence = parts.slice(0, 40).join("→") + (parts.length > 40 ? "→…" : "");
  const patterns: string[] = [];
  const snap = actions.snapshot ?? 0;
  const drag = actions.drag ?? 0;
  const click = actions.click ?? 0;
  const esc = actions.escape ?? 0;
  if (snap >= 6 && drag === 0) {
    patterns.push(`反复 snapshot（${snap}次）却从未 drag——卡在"找工具/看界面"没真正动手`);
  }
  if (esc >= 3) patterns.push(`连续 escape（${esc}次）——反复打开又关闭菜单/对话框`);
  if (click >= 10 && drag === 0) patterns.push(`点击 ${click} 次但无拖拽——只点控件没执行绘图动作`);
  if (undos >= 3) patterns.push(`撤销 ${undos} 次——画了又取消的循环`);
  if (oversizedBatch > 0) patterns.push(`超批量被拒 ${oversizedBatch} 次——整批命令未执行`);
  return { steps: steps.length, errors, undos, oversizedBatch, actions, sequence, patterns };
}

const FRICTION_GUARD_CODES = new Set(["SKILL_WRAPPER_PREFERRED", "SKILL_SCRIPT_PREFERRED"]);

/** 客观摩擦证据：同一工具+错误码重复失败、守卫拒绝累计或错误总数过高。 */
function hasFriction(
  tools: readonly TurnView["tools"][number][],
  toolErrors: number,
): boolean {
  if (toolErrors >= 4) return true;
  const failedByKey = new Map<string, number>();
  const guardCounts = new Map<string, number>();
  for (const tool of tools) {
    if (tool.errorCode && FRICTION_GUARD_CODES.has(tool.errorCode)) {
      guardCounts.set(tool.errorCode, (guardCounts.get(tool.errorCode) ?? 0) + 1);
      if ((guardCounts.get(tool.errorCode) ?? 0) >= 2) return true;
    }
    if (tool.state !== "error") continue;
    const key = tool.name + "\0" + (tool.errorCode ?? "");
    const count = (failedByKey.get(key) ?? 0) + 1;
    failedByKey.set(key, count);
    if (count >= 2) return true;
  }
  return false;
}

function skillNameFromGuardEvidence(preview: string | undefined): string {
  const firstLine = /(?:^|\n)技能：([^\n]+)/.exec(preview ?? "")?.[1];
  if (firstLine) {
    const name = firstLine.split(/[,，、]/)[0]?.trim();
    if (name) return name.slice(0, 64);
  }
  const legacy = /已加载技能「([^」]+)」/.exec(preview ?? "")?.[1];
  if (legacy?.trim()) return legacy.trim().slice(0, 64);
  // 旧文案没有技能名：保留空技能名，仍计入门禁拒绝总数。
  return "";
}

function collectSkillGuardFriction(turn: TurnView): SkillGuardFrictionEvent[] {
  const events: SkillGuardFrictionEvent[] = [];
  const add = (code: string | undefined, preview: string | undefined): void => {
    if (!code || !FRICTION_GUARD_CODES.has(code)) return;
    events.push({
      skill: skillNameFromGuardEvidence(preview),
      code,
      evidence: clip(preview ?? "", 800),
    });
  };
  for (const tool of turn.tools) {
    add(tool.errorCode, tool.preview);
    for (const step of tool.steps ?? []) {
      add(step.errorCode, step.preview);
    }
  }
  return events;
}

function aggregateSkillGuardFriction(
  events: readonly SkillGuardFrictionEvent[],
): Array<{ skill: string; code: string; count: number }> {
  const byKey = new Map<string, { skill: string; code: string; count: number }>();
  for (const event of events) {
    if (!event.skill) continue;
    const key = event.skill + "\0" + event.code;
    const existing = byKey.get(key);
    if (existing) existing.count += 1;
    else byKey.set(key, { skill: event.skill, code: event.code, count: 1 });
  }
  return [...byKey.values()];
}

function signalsOf(
  turn: TurnView,
  toolErrors: number,
  corrections: readonly string[],
  subagentFailed = false,
  skillGuardRejections = 0,
): LearningSignal[] {
  const signals: LearningSignal[] = [];
  if (turn.status === "failed") signals.push("failed");
  if (turn.status === "aborted") signals.push("aborted");
  if (toolErrors > 0) signals.push("tool_error");
  if (turn.errorCode === "MAX_STEPS") signals.push("budget_steps");
  if (turn.errorCode === "TOOL_BUDGET") signals.push("budget_tools");
  if (turn.tools.length >= COMPLEX_TOOL_CALLS) signals.push("complex");
  if (turn.endedAt && turn.endedAt - turn.startedAt >= LONG_TURN_MS) signals.push("long");
  if ((turn.userMessages?.length ?? 0) > 0) signals.push("user_steer");
  if (corrections.length > 0) signals.push("user_correction");
  if (turn.forwardedBy) signals.push("delegated");
  if (turn.clientTurnId.startsWith("sched-")) signals.push("scheduled");
  if (subagentFailed) signals.push("subagent_failure");
  if (hasFriction(turn.tools, toolErrors) || skillGuardRejections >= 2) signals.push("friction");
  return [...new Set(signals)];
}

/**
 * 学习轨迹存储：~/.hl/bots/<id>/learning/{traces,feedback.jsonl}。
 * 只做采集，不调用模型、不改会话；失败也只写宿主日志。
 */
export class LearningStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly maxTraces: number;
  private readonly retentionDays: number;
  private readonly chains = new Map<string, Promise<unknown>>();
  /** 剪枝会扫描整个 traces 目录；按 Bot 节流，避免每轮都做 O(n) 遍历 */
  private readonly prunedAt = new Map<string, number>();

  constructor(botsRoot: string, options: LearningStoreOptions = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
    this.maxTraces = Math.max(1, options.maxTraces ?? 200);
    this.retentionDays = Math.max(1, options.retentionDays ?? 30);
  }

  learningDir(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "learning");
  }

  tracePath(botId: string, turnId: string): string {
    assertSafe(turnId, "turn id");
    return path.join(this.learningDir(botId), "traces", turnId + ".json");
  }

  feedbackPath(botId: string): string {
    return path.join(this.learningDir(botId), "feedback.jsonl");
  }

  fixturesPath(botId: string): string {
    return path.join(this.learningDir(botId), "fixtures.json");
  }

  capabilityGapsPath(botId: string): string {
    return path.join(this.learningDir(botId), "capability-gaps.json");
  }

  skillDraftsPath(botId: string): string {
    return path.join(this.learningDir(botId), "skill-drafts.json");
  }

  skillFrictionPath(botId: string): string {
    return path.join(this.learningDir(botId), "skill-friction.json");
  }

  private async readSkillFriction(botId: string): Promise<SkillFrictionFile> {
    try {
      const raw = JSON.parse(await readFile(this.skillFrictionPath(botId), "utf8")) as Partial<SkillFrictionFile>;
      if (raw && raw.version === 1 && raw.skills && typeof raw.skills === "object" && !Array.isArray(raw.skills)) {
        return {
          version: 1,
          skills: raw.skills as SkillFrictionFile["skills"],
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次或损坏：从空记录开始
    }
    return { version: 1, skills: {}, updatedAt: this.now().toISOString() };
  }

  /**
   * 记录技能门禁拒绝；同一技能累计 >=2 次时生成待确认的技能改进草稿。
   * 只写草稿，不改动任何已有技能文件；用户可在学习页查看证据后决定是否应用。
   */
  private async recordSkillGuardFriction(
    botId: string,
    turnId: string,
    events: readonly SkillGuardFrictionEvent[],
  ): Promise<void> {
    assertSafe(botId, "bot id");
    assertSafe(turnId, "turn id");
    const at = this.now().toISOString();
    const touched = await this.serial(botId, async () => {
      const file = await this.readSkillFriction(botId);
      const changed = new Map<string, SkillFrictionFile["skills"][string]>();
      for (const event of events) {
        if (!event.skill) continue;
        const key = event.skill.toLowerCase();
        const existing =
          file.skills[key] ?? {
            skill: event.skill,
            count: 0,
            wrapper: 0,
            script: 0,
            lastCode: event.code,
            evidence: "",
            turnId,
            updatedAt: at,
          };
        existing.skill = event.skill;
        existing.count += 1;
        if (event.code === "SKILL_WRAPPER_PREFERRED") existing.wrapper += 1;
        else if (event.code === "SKILL_SCRIPT_PREFERRED") existing.script += 1;
        existing.lastCode = event.code;
        if (event.evidence) existing.evidence = event.evidence;
        existing.turnId = turnId;
        existing.updatedAt = at;
        file.skills[key] = existing;
        changed.set(key, existing);
      }
      if (changed.size > 0) {
        file.updatedAt = at;
        await atomicWriteJson(this.skillFrictionPath(botId), file);
      }
      return [...changed.values()];
    });
    if (touched.length === 0) return;
    const existingDrafts = await this.listSkillDrafts(botId, 100).catch(() => []);
    for (const item of touched) {
      if (item.count < 2) continue;
      const gapId = `skill-friction:${item.skill}`;
      if (existingDrafts.some((draft) => draft.gapId === gapId && draft.status !== "dismissed")) continue;
      const slug =
        item.skill
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^[^a-z0-9]+/, "")
          .slice(0, 30) || "skill";
      const name = `${slug}-improve`.slice(0, 40);
      const codeSummary =
        [
          item.wrapper > 0 ? `SKILL_WRAPPER_PREFERRED ${item.wrapper} 次` : "",
          item.script > 0 ? `SKILL_SCRIPT_PREFERRED ${item.script} 次` : "",
        ]
          .filter(Boolean)
          .join("、") || item.lastCode;
      const body = [
        "## 触发条件",
        `技能「${item.skill}」在任务中被技能门禁反复拒绝（累计 ${item.count} 次：${codeSummary}），造成额外回合与 token 消耗。`,
        "",
        "## 前置检查",
        "核对技能 SKILL.md 的 avoid / commands 与项目工作区 scripts/aliases.sh 约定，确认是 avoid 误伤合法别名、封装命令说明不足，还是缺少批量执行入口。",
        "",
        "## 步骤",
        `1. 打开技能「${item.skill}」的 SKILL.md，对照最近一次拒绝证据定位冲突写法或缺失命令。`,
        "2. 若 avoid 中的写法属于项目约定的合法别名/入口，从 avoid 移除或补充“项目工作区别名优先”的说明。",
        "3. 若批处理任务反复被拦，补充对应封装命令或推荐脚本写法（批量脚本放工作区 scripts/，不要写进技能目录）。",
        "4. 保留 `# custom: 原因` 作为技能确实未覆盖时的显式放行方式，不要直接绕过门禁。",
        "",
        "## 验证",
        "用同类命令重跑，确认不再触发 SKILL_WRAPPER_PREFERRED / SKILL_SCRIPT_PREFERRED，并检查技能正文与 commands/avoid 保持自洽。",
        "",
        "## 已知坑",
        `- 门禁拒绝证据摘要：${safeClip(item.evidence.replace(/\s+/g, " ").trim(), 400) || codeSummary}`,
        "- 不要自动修改用户已有技能文件；确认后再更新技能元数据。",
      ].join("\n");
      await this.upsertSkillDraft(botId, {
        gapId,
        kind: "improve",
        targetSkill: item.skill,
        name,
        description: `改进技能「${item.skill}」：减少技能门禁误拦（${item.count} 次）`,
        triggers: [item.skill],
        body,
      }).catch(() => undefined);
    }
  }

  private async readSkillDrafts(botId: string): Promise<SkillDraftsFile> {
    try {
      const raw = JSON.parse(await readFile(this.skillDraftsPath(botId), "utf8")) as Partial<SkillDraftsFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.drafts)) {
        const drafts: SkillDraftRecord[] = [];
        for (const item of raw.drafts) {
          if (!item || typeof item !== "object") continue;
          const draft = item as Partial<SkillDraftRecord>;
          if (
            typeof draft.id !== "string" ||
            typeof draft.gapId !== "string" ||
            typeof draft.name !== "string" ||
            typeof draft.description !== "string" ||
            typeof draft.body !== "string" ||
            (draft.status !== "pending" && draft.status !== "approved" && draft.status !== "dismissed")
          ) {
            continue;
          }
          drafts.push({
            id: draft.id,
            gapId: draft.gapId,
            name: draft.name,
            description: draft.description,
            triggers: Array.isArray(draft.triggers)
              ? draft.triggers.filter((trigger): trigger is string => typeof trigger === "string")
              : [],
            body: draft.body,
            ...(Array.isArray(draft.assets)
              ? {
                  assets: draft.assets
                    .filter(
                      (asset): asset is SkillDraftAssetRecord =>
                        Boolean(asset) &&
                        typeof asset === "object" &&
                        typeof asset.name === "string" &&
                        typeof asset.content === "string",
                    )
                    .map((asset) => ({
                      name: asset.name,
                      ...(asset.kind === "script" || asset.kind === "template"
                        ? { kind: asset.kind }
                        : {}),
                      content: asset.content,
                    })),
                }
              : {}),
            status: draft.status,
            createdAt:
              typeof draft.createdAt === "string" ? draft.createdAt : this.now().toISOString(),
            updatedAt:
              typeof draft.updatedAt === "string" ? draft.updatedAt : this.now().toISOString(),
            ...(typeof draft.skill === "string" && draft.skill ? { skill: draft.skill } : {}),
            ...(draft.kind === "improve" || draft.kind === "create" ? { kind: draft.kind } : {}),
            ...(typeof draft.targetSkill === "string" && draft.targetSkill
              ? { targetSkill: draft.targetSkill }
              : {}),
          });
        }
        return {
          version: 1,
          drafts,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次或损坏：从空集合开始
    }
    return { version: 1, drafts: [], updatedAt: this.now().toISOString() };
  }

  async listSkillDrafts(botId: string, limit = 30): Promise<SkillDraftRecord[]> {
    const file = await this.readSkillDrafts(botId);
    return [...file.drafts]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, Math.max(0, Math.floor(limit)))
      .map((draft) => ({
        ...draft,
        triggers: [...draft.triggers],
        ...(draft.assets ? { assets: draft.assets.map((asset) => ({ ...asset })) } : {}),
      }));
  }

  /** 为某个能力缺口创建待确认技能草稿；同一缺口已有草稿时直接返回已有记录。 */
  async upsertSkillDraft(botId: string, input: SkillDraftInput): Promise<SkillDraftRecord> {
    assertSafe(botId, "bot id");
    return await this.serial(botId, async () => {
      const file = await this.readSkillDrafts(botId);
      const existing = file.drafts.find(
        (draft) => draft.gapId === input.gapId && draft.status !== "dismissed",
      );
      if (existing) return { ...existing };
      const at = this.now().toISOString();
      const draft: SkillDraftRecord = {
        id: "draft-" + createHash("sha256").update(input.gapId + "\0" + input.name + "\0" + at).digest("hex").slice(0, 12),
        gapId: input.gapId,
        name: input.name,
        description: safeClip(input.description, 200),
        triggers: input.triggers.slice(0, 6).map((trigger) => safeClip(trigger, 80)),
        body: safeClip(input.body, 8_000),
        ...(input.assets && input.assets.length > 0
          ? {
              assets: input.assets.slice(0, 5).map((asset) => ({
                name: safeClip(asset.name, 64),
                ...(asset.kind ? { kind: asset.kind } : {}),
                content: safeClip(asset.content, 16 * 1024),
              })),
            }
          : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.targetSkill ? { targetSkill: safeClip(input.targetSkill, 64) } : {}),
        status: "pending",
        createdAt: at,
        updatedAt: at,
      };
      file.drafts = [draft, ...file.drafts].slice(0, 50);
      file.updatedAt = at;
      await atomicWriteJson(this.skillDraftsPath(botId), file);
      return { ...draft };
    });
  }

  /** 修订待确认草稿（只允许修改 pending 状态）。 */
  async updateSkillDraft(
    botId: string,
    id: string,
    patch: Partial<Pick<SkillDraftInput, "name" | "description" | "triggers" | "body" | "assets">>,
  ): Promise<SkillDraftRecord | null> {
    assertSafe(botId, "bot id");
    return await this.serial(botId, async () => {
      const file = await this.readSkillDrafts(botId);
      const draft = file.drafts.find((item) => item.id === id);
      if (!draft || draft.status !== "pending") return null;
      if (patch.name !== undefined) draft.name = safeClip(patch.name.trim(), 64);
      if (patch.description !== undefined) draft.description = safeClip(patch.description.trim(), 200);
      if (patch.triggers !== undefined) {
        draft.triggers = patch.triggers
          .filter((trigger) => typeof trigger === "string" && trigger.trim())
          .slice(0, 6)
          .map((trigger) => safeClip(trigger.trim(), 80));
      }
      if (patch.body !== undefined) draft.body = safeClip(patch.body, 8_000);
      if (patch.assets !== undefined) draft.assets = patch.assets.slice(0, 5);
      draft.updatedAt = this.now().toISOString();
      file.updatedAt = draft.updatedAt;
      await atomicWriteJson(this.skillDraftsPath(botId), file);
      return { ...draft };
    });
  }

  async setSkillDraftStatus(
    botId: string,
    id: string,
    status: SkillDraftStatus,
    skill?: string,
  ): Promise<SkillDraftRecord | null> {
    assertSafe(botId, "bot id");
    return await this.serial(botId, async () => {
      const file = await this.readSkillDrafts(botId);
      const draft = file.drafts.find((item) => item.id === id);
      if (!draft) return null;
      draft.status = status;
      if (skill) draft.skill = skill;
      draft.updatedAt = this.now().toISOString();
      file.updatedAt = draft.updatedAt;
      await atomicWriteJson(this.skillDraftsPath(botId), file);
      return { ...draft };
    });
  }

  private async readCapabilityGaps(botId: string): Promise<CapabilityGapsFile> {
    try {
      const raw = JSON.parse(
        await readFile(this.capabilityGapsPath(botId), "utf8"),
      ) as Partial<CapabilityGapsFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.gaps)) {
        const gaps: CapabilityGapRecord[] = [];
        for (const item of raw.gaps) {
          if (!item || typeof item !== "object") continue;
          const gap = item as Partial<CapabilityGapRecord>;
          if (
            typeof gap.id !== "string" ||
            typeof gap.summary !== "string" ||
            typeof gap.missingCapability !== "string" ||
            typeof gap.evidence !== "string" ||
            typeof gap.turnId !== "string" ||
            typeof gap.firstSeenAt !== "string" ||
            typeof gap.lastSeenAt !== "string" ||
            typeof gap.count !== "number" ||
            (gap.status !== "open" && gap.status !== "dismissed")
          ) {
            continue;
          }
          gaps.push({
            id: gap.id,
            summary: gap.summary,
            missingCapability: gap.missingCapability,
            ...(typeof gap.suggestedSkill === "string" && gap.suggestedSkill
              ? { suggestedSkill: gap.suggestedSkill }
              : {}),
            evidence: gap.evidence,
            turnId: gap.turnId,
            firstSeenAt: gap.firstSeenAt,
            lastSeenAt: gap.lastSeenAt,
            count: Math.max(1, Math.floor(gap.count)),
            status: gap.status,
            ...(typeof gap.draftedSkill === "string" && gap.draftedSkill
              ? { draftedSkill: gap.draftedSkill }
              : {}),
          });
        }
        return {
          version: 1,
          gaps,
          updatedAt:
            typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次或损坏：从空集合开始
    }
    return { version: 1, gaps: [], updatedAt: this.now().toISOString() };
  }

  /** 记录复盘识别到的能力缺口；相同 missingCapability/summary 累加次数并刷新最近出现时间。 */
  async recordCapabilityGaps(
    botId: string,
    turnId: string,
    drafts: readonly CapabilityGapDraft[],
  ): Promise<CapabilityGapRecord[]> {
    assertSafe(botId, "bot id");
    assertSafe(turnId, "turn id");
    if (drafts.length === 0) return [];
    return await this.serial(botId, async () => {
      const file = await this.readCapabilityGaps(botId);
      const at = this.now().toISOString();
      const touched: CapabilityGapRecord[] = [];
      for (const draft of drafts) {
        const summary = safeClip(draft.summary.replace(/\s+/g, " ").trim(), 200);
        const missingCapability = safeClip(
          draft.missingCapability.replace(/\s+/g, " ").trim(),
          300,
        );
        const evidence = safeClip(draft.evidence.replace(/\s+/g, " ").trim(), 300);
        if (!summary || !missingCapability || !evidence) continue;
        const skillRaw = typeof draft.suggestedSkill === "string" ? draft.suggestedSkill.trim() : "";
        const suggestedSkill = CAPABILITY_GAP_SKILL_NAME.test(skillRaw) ? skillRaw : undefined;
        const key = normalizeGapKey(missingCapability) + "\0" + normalizeGapKey(summary);
        const existing = file.gaps.find(
          (gap) =>
            normalizeGapKey(gap.missingCapability) + "\0" + normalizeGapKey(gap.summary) === key,
        );
        if (existing) {
          existing.summary = summary;
          existing.missingCapability = missingCapability;
          if (suggestedSkill) existing.suggestedSkill = suggestedSkill;
          existing.evidence = evidence;
          existing.turnId = turnId;
          existing.lastSeenAt = at;
          existing.count += 1;
          touched.push(existing);
          continue;
        }
        const record: CapabilityGapRecord = {
          id: "gap-" + createHash("sha256").update(key).digest("hex").slice(0, 12),
          summary,
          missingCapability,
          ...(suggestedSkill ? { suggestedSkill } : {}),
          evidence,
          turnId,
          firstSeenAt: at,
          lastSeenAt: at,
          count: 1,
          status: "open",
        };
        file.gaps.push(record);
        touched.push(record);
      }
      if (touched.length > 0) {
        file.gaps = file.gaps
          .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt))
          .slice(0, MAX_CAPABILITY_GAPS_TOTAL);
        file.updatedAt = at;
        await atomicWriteJson(this.capabilityGapsPath(botId), file);
      }
      return touched.map((gap) => ({ ...gap }));
    });
  }

  /** 能力缺口列表；按最近出现时间倒序。 */
  async listCapabilityGaps(botId: string, limit = 30): Promise<CapabilityGapRecord[]> {
    const file = await this.readCapabilityGaps(botId);
    return [...file.gaps]
      .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt))
      .slice(0, Math.max(0, Math.floor(limit)))
      .map((gap) => ({ ...gap }));
  }

  /** 忽略某条能力缺口；不删除记录，保留历史供排查。 */
  async dismissCapabilityGap(
    botId: string,
    id: string,
  ): Promise<CapabilityGapRecord | null> {
    assertSafe(botId, "bot id");
    return await this.serial(botId, async () => {
      const file = await this.readCapabilityGaps(botId);
      const gap = file.gaps.find((item) => item.id === id);
      if (!gap) return null;
      if (gap.status !== "dismissed") {
        gap.status = "dismissed";
        file.updatedAt = this.now().toISOString();
        await atomicWriteJson(this.capabilityGapsPath(botId), file);
      }
      return { ...gap };
    });
  }

  /** 记录某条能力缺口已自动沉淀出的技能草稿，避免同一缺口反复创建。 */
  async markCapabilityGapSkillDrafted(
    botId: string,
    id: string,
    skill: string,
  ): Promise<CapabilityGapRecord | null> {
    assertSafe(botId, "bot id");
    return await this.serial(botId, async () => {
      const file = await this.readCapabilityGaps(botId);
      const gap = file.gaps.find((item) => item.id === id);
      if (!gap) return null;
      if (gap.draftedSkill !== skill) {
        gap.draftedSkill = skill;
        file.updatedAt = this.now().toISOString();
        await atomicWriteJson(this.capabilityGapsPath(botId), file);
      }
      return { ...gap };
    });
  }

  /** 自动积累的纠正回放样本（最近在前）；旧数据迁移时为空，新纠正会持续写入。 */
  async listCorrectionFixtures(botId: string, limit = 20): Promise<CorrectionFixture[]> {
    const file = await this.readFixtures(botId);
    return file.fixtures.slice(0, Math.max(0, Math.floor(limit)));
  }

  private async readFixtures(botId: string): Promise<CorrectionFixturesFile> {
    try {
      const raw = JSON.parse(await readFile(this.fixturesPath(botId), "utf8")) as Partial<CorrectionFixturesFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.fixtures)) {
        const fixtures: CorrectionFixture[] = [];
        for (const item of raw.fixtures) {
          if (!item || typeof item !== "object") continue;
          const f = item as Partial<CorrectionFixture>;
          if (typeof f.id !== "string" || typeof f.turnId !== "string") continue;
          if (typeof f.query !== "string" || typeof f.correction !== "string") continue;
          fixtures.push({
            id: f.id,
            turnId: f.turnId,
            query: f.query,
            correction: f.correction,
            createdAt: typeof f.createdAt === "string" ? f.createdAt : new Date().toISOString(),
            updatedAt: typeof f.updatedAt === "string" ? f.updatedAt : new Date().toISOString(),
          });
        }
        return {
          version: 1,
          fixtures: fixtures.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
        };
      }
    } catch {
      // 首次或损坏：从空集合开始
    }
    return { version: 1, fixtures: [], updatedAt: this.now().toISOString() };
  }

  private async updateFixture(botId: string, trace: TurnTrace): Promise<void> {
    const correction = (trace.correctionInstructions ?? trace.corrections ?? [])
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!correction) return;
    const at = this.now().toISOString();
    const file = await this.readFixtures(botId);
    const query = trace.user.replace(/\s+/g, " ").trim().slice(0, 1_000);
    const existing = file.fixtures.find((item) => item.id === trace.turnId);
    if (existing) {
      existing.query = query;
      existing.correction = correction.slice(0, 1_200);
      existing.updatedAt = at;
    } else {
      file.fixtures.push({
        id: trace.turnId,
        turnId: trace.turnId,
        query,
        correction: correction.slice(0, 1_200),
        createdAt: at,
        updatedAt: at,
      });
    }
    file.fixtures = file.fixtures
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_FIXTURES);
    file.updatedAt = at;
    await atomicWriteJson(this.fixturesPath(botId), file);
  }

  /** 记录一轮已结束的 Turn；内部 Turn、影子 Turn 和排队占位不产生轨迹。 */
  async recordTurn(
    botId: string,
    turn: TurnView,
    options: TurnTraceOptions = {},
  ): Promise<TurnTrace | null> {
    if (turn.internal || turn.forwardedTo || turn.queued) return null;
    // 压缩命令不是任务，不产生学习轨迹。
    if (/^\/(compact|压缩)$/.test(turn.user.content.trim())) return null;
    assertSafe(botId, "bot id");
    assertSafe(turn.id, "turn id");
    const toolErrors = turn.tools.filter((tool) => tool.state === "error").length;
    const corrections = correctionsOf(turn);
    const correctionInstructions = correctionInstructionsOf(turn);
    const verification = extractVerificationFromTools(
      turn.tools.map((tool) => ({
        name: tool.name,
        state: tool.state,
        summary: tool.summary,
        preview: tool.preview,
      })),
    );
    // 从 computer_task 的子代理步骤里提炼客观失败特征（含动作分布/序列/失败模式），
    // 让复盘能看到主对话背后子代理真正的卡点，而不是只看到"一个工具失败"。
    const subagentOf = (tool: TurnView["tools"][number]): LearningToolTrace["subagent"] =>
      analyzeSubagentSteps(tool.steps ?? []);
    const subagentFailed = turn.tools.some((tool) => {
      if (tool.name !== "computer_task") return false;
      const info = subagentOf(tool);
      return Boolean(
        info &&
          (info.errors > 0 ||
            info.undos >= 2 ||
            info.oversizedBatch > 0 ||
            info.patterns.length > 0),
      );
    });
    const skillGuardEvents = collectSkillGuardFriction(turn);
    const skillGuardRejections = skillGuardEvents.length;
    const skillGuardFriction = aggregateSkillGuardFriction(skillGuardEvents);
    const trace: TurnTrace = {
      version: 1,
      turnId: turn.id,
      botId,
      status: turn.status,
      errorCode: turn.errorCode,
      source: sourceOf(turn),
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      durationMs: turn.endedAt ? Math.max(0, turn.endedAt - turn.startedAt) : 0,
      ...(turn.usage
        ? {
            inputTokens: Math.max(0, turn.usage.inputTokens ?? 0),
            outputTokens: Math.max(0, turn.usage.outputTokens ?? 0),
          }
        : {}),
      ...(typeof turn.cost === "number" ? { cost: turn.cost } : {}),
      steps: turn.steps ?? 0,
      toolCalls: turn.tools.length,
      toolErrors,
      steerCount: turn.userMessages?.length ?? 0,
      corrections,
      ...(correctionInstructions.length > 0 ? { correctionInstructions } : {}),
      ...(verification ? { verification } : {}),
      ...(skillGuardRejections > 0 ? { skillGuardRejections } : {}),
      ...(skillGuardFriction.length > 0 ? { skillGuardFriction } : {}),
      signals: signalsOf(turn, toolErrors, corrections, subagentFailed, skillGuardRejections),
      user: safeClip(turn.user.content, MAX_USER_CHARS),
      assistant: safeClip(turn.assistant?.content, MAX_ASSISTANT_CHARS),
      tools: sampleTools(turn.tools, MAX_TOOLS).map((tool) => ({
        callId: tool.callId,
        name: tool.name,
        state: tool.state,
        skill: tool.skill,
        summary: tool.summary ? safeClip(tool.summary, 500) : undefined,
        errorCode: tool.errorCode,
        preview: tool.preview ? safeClip(tool.preview, MAX_TOOL_PREVIEW_CHARS) : undefined,
        subagent: subagentOf(tool),
      })),
      files: (turn.files ?? []).slice(0, MAX_FILES).map((file) => file.path),
      lessons: (options.lessons ?? []).slice(0, 5).map((hit) => ({ ...hit })),
      rules: (options.rules ?? []).slice(0, 5),
      preferences: (options.preferences ?? []).slice(0, 5),
      ...(options.delegated || turn.forwardedBy ? { delegated: true } : {}),
    };
    await atomicWriteJson(this.tracePath(botId, turn.id), trace);
    if (skillGuardEvents.length > 0) {
      await this.recordSkillGuardFriction(botId, turn.id, skillGuardEvents).catch(() => undefined);
    }
    if (correctionInstructions.length > 0) {
      await this.serial(botId, () => this.updateFixture(botId, trace)).catch(() => undefined);
    }
    // 剪枝由整合 Worker 统一触发，因为它知道哪些轨迹还在复盘队列里。
    return trace;
  }

  /** 用户重跑 / 中止等显式反馈；这些信号比工具报错更能说明“做错了”。 */
  async feedback(
    botId: string,
    input: {
      turnId: string;
      type: LearningFeedbackType;
      code?: string;
      text?: string;
    },
  ): Promise<TurnTrace | null> {
    assertSafe(botId, "bot id");
    assertSafe(input.turnId, "turn id");
    const record: LearningFeedback = {
      at: this.now().toISOString(),
      botId,
      turnId: input.turnId,
      type: input.type,
      ...(input.code ? { code: input.code } : {}),
      ...(input.text ? { text: safeClip(input.text, 2_000) } : {}),
    };
    let updated: TurnTrace | null = null;
    await this.serial(botId, async () => {
      await mkdir(this.learningDir(botId), { recursive: true, mode: 0o700 });
      await appendFile(this.feedbackPath(botId), JSON.stringify(record) + "\n", {
        mode: 0o600,
      });
      // 重做：既保留否定短语（兼容旧逻辑），也保存用户改写后的完整纠正指令；
      // 没有“不对/重做”等触发词时，重跑本身也说明上一轮没满足要求。
      if (input.type === "replayed" && input.text) {
        updated = await this.appendCorrection(
          botId,
          input.turnId,
          negativeFeedbackOf(input.text) || undefined,
          input.text,
        );
      }
    });
    return updated;
  }

  /** 紧邻上一轮的纠正性追问（未点重跑）：把完整纠正指令挂到上一轮轨迹并返回更新后的轨迹。 */
  async recordCorrection(
    botId: string,
    turnId: string,
    text: string,
  ): Promise<TurnTrace | null> {
    assertSafe(botId, "bot id");
    assertSafe(turnId, "turn id");
    const safe = safeClip(text.replace(/\s+/g, " ").trim(), 600);
    if (!safe) return null;
    let updated: TurnTrace | null = null;
    await this.serial(botId, async () => {
      await mkdir(this.learningDir(botId), { recursive: true, mode: 0o700 });
      const record: LearningFeedback = {
        at: this.now().toISOString(),
        botId,
        turnId,
        type: "corrected",
        text: safe,
      };
      await appendFile(this.feedbackPath(botId), JSON.stringify(record) + "\n", {
        mode: 0o600,
      });
      updated = await this.appendCorrection(
        botId,
        turnId,
        negativeFeedbackOf(text) || undefined,
        text,
      );
    });
    return updated;
  }

  /** 把否定短语与完整纠正指令追加到已落盘的轨迹；返回更新后的轨迹（供重新入队复盘）。 */
  private async appendCorrection(
    botId: string,
    turnId: string,
    phrase?: string,
    instruction?: string,
  ): Promise<TurnTrace | null> {
    const trace = await this.readTrace(botId, turnId);
    if (!trace) return null;
    let changed = false;
    if (phrase && !trace.corrections.includes(phrase)) {
      trace.corrections = [...trace.corrections, phrase].slice(-3);
      changed = true;
    }
    const text = instruction ? safeClip(instruction.replace(/\s+/g, " ").trim(), 600) : "";
    if (text) {
      const current = trace.correctionInstructions ?? [];
      if (!current.includes(text)) {
        trace.correctionInstructions = [...current, text].slice(-3);
        changed = true;
      }
    }
    if (!changed) return trace;
    if (!trace.signals.includes("user_correction")) trace.signals.push("user_correction");
    await atomicWriteJson(this.tracePath(botId, turnId), trace);
    await this.updateFixture(botId, trace).catch(() => undefined);
    return trace;
  }

  /**
   * 按数量和天数裁剪；只动 traces 目录，不碰 feedback。
   * protectedTurnIds 来自尚未处理的复盘队列，避免删掉待学习轨迹。
   * 每 Bot 30 秒内最多扫描一次，避免每个回合都做 O(n) 遍历。
   */
  async prune(botId: string, protectedTurnIds: readonly string[] = []): Promise<void> {
    const nowMs = this.now().getTime();
    if ((this.prunedAt.get(botId) ?? 0) + 30_000 > nowMs) return;
    this.prunedAt.set(botId, nowMs);
    const dir = path.join(this.learningDir(botId), "traces");
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const protectedIds = new Set(protectedTurnIds);
    const files: Array<{ file: string; turnId: string; at: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const turnId = entry.name.slice(0, -".json".length);
      const file = path.join(dir, entry.name);
      const info = await stat(file).catch(() => null);
      if (info) files.push({ file, turnId, at: info.mtimeMs });
    }
    const cutoff = nowMs - this.retentionDays * 24 * 60 * 60 * 1000;
    const sorted = files.sort((left, right) => right.at - left.at);
    const stale = sorted.filter(
      (entry, index) =>
        !protectedIds.has(entry.turnId) && (index >= this.maxTraces || entry.at < cutoff),
    );
    await Promise.all(stale.map((entry) => rm(entry.file, { force: true }).catch(() => undefined)));
  }

  async readTrace(botId: string, turnId: string): Promise<TurnTrace | null> {
    try {
      const raw = await readFile(this.tracePath(botId, turnId), "utf8");
      return JSON.parse(raw) as TurnTrace;
    } catch {
      return null;
    }
  }

  statsPath(botId: string): string {
    return path.join(this.learningDir(botId), "stats.json");
  }

  auditPath(botId: string): string {
    return path.join(this.learningDir(botId), "audit.jsonl");
  }

  budgetPath(botId: string): string {
    return path.join(this.learningDir(botId), "budget.json");
  }

  /** 学习审计：只记动作和证据，不记正文；用于排查坏经验。 */
  async audit(
    botId: string,
    record: Omit<LearningAuditRecord, "at" | "botId">,
  ): Promise<void> {
    assertSafe(botId, "bot id");
    assertSafe(record.turnId, "turn id");
    const line: LearningAuditRecord = {
      ...record,
      at: this.now().toISOString(),
      botId,
    };
    await this.serial(botId, async () => {
      await mkdir(this.learningDir(botId), { recursive: true, mode: 0o700 });
      await appendFile(this.auditPath(botId), JSON.stringify(line) + "\n", { mode: 0o600 });
    });
  }

  /** 最近若干条学习审计；倒序返回，只供设置页排查。 */
  async readAudit(botId: string, limit = 30): Promise<LearningAuditRecord[]> {
    try {
      const raw = await readFile(this.auditPath(botId), "utf8");
      const records: LearningAuditRecord[] = [];
      for (const line of raw.split("\n").reverse()) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as LearningAuditRecord;
          if (
            parsed &&
            typeof parsed === "object" &&
            typeof parsed.at === "string" &&
            typeof parsed.action === "string"
          ) {
            records.push(parsed);
          }
        } catch {
          // 损坏的一行不影响其他审计记录
        }
        if (records.length >= Math.max(1, limit)) break;
      }
      return records;
    } catch {
      return [];
    }
  }

  async readStats(botId: string): Promise<LearningStats> {
    try {
      const raw = JSON.parse(await readFile(this.statsPath(botId), "utf8")) as Partial<LearningStats>;
      if (
        raw &&
        raw.version === 1 &&
        raw.docs &&
        typeof raw.docs === "object" &&
        !Array.isArray(raw.docs)
      ) {
        return { version: 1, docs: raw.docs as LearningStats["docs"] };
      }
    } catch {
      // 首次使用或文件损坏：从空统计开始
    }
    return { version: 1, docs: {} };
  }

  /**
   * 记录一次主动召回之后的结果。同一 Turn 对同一文档只计一次；
   * 这是粗粒度的“召回是否伴随成功”，不是因果证明。
   */
  async recordRecallOutcome(
    botId: string,
    turnId: string,
    hits: readonly LearningRecallHit[],
    outcome: "success" | "failure",
  ): Promise<LearningStats> {
    if (hits.length === 0) return await this.readStats(botId);
    return await this.serial(botId, async () => {
      const stats = await this.readStats(botId);
      const at = this.now().toISOString();
      for (const hit of hits) {
        const current = stats.docs[hit.id] ?? { recalls: 0, successes: 0, failures: 0 };
        if (current.lastTurnId === turnId) continue;
        const next: LearningDocStat = {
          recalls: current.recalls + 1,
          successes: current.successes + (outcome === "success" ? 1 : 0),
          failures: current.failures + (outcome === "failure" ? 1 : 0),
          lastTurnId: turnId,
          lastAt: at,
        };
        stats.docs[hit.id] = next;
      }
      await atomicWriteJson(this.statsPath(botId), stats);
      return stats;
    });
  }

  /** 当天外环预算；跨天自动归零，两个上限由调用方按配置覆盖。 */
  async readBudget(
    botId: string,
    callLimit = DEFAULT_LEARNING_CALL_BUDGET,
    tokenLimit = DEFAULT_LEARNING_TOKEN_BUDGET,
  ): Promise<LearningBudget> {
    const today = localDay(this.now());
    try {
      const raw = JSON.parse(await readFile(this.budgetPath(botId), "utf8")) as {
        date?: unknown;
        count?: unknown;
        tokens?: unknown;
      };
      const fresh = raw.date === today;
      return {
        date: today,
        count:
          fresh && typeof raw.count === "number" && Number.isFinite(raw.count) ? raw.count : 0,
        tokens:
          fresh && typeof raw.tokens === "number" && Number.isFinite(raw.tokens) ? raw.tokens : 0,
        callLimit,
        tokenLimit,
      };
    } catch {
      return { date: today, count: 0, tokens: 0, callLimit, tokenLimit };
    }
  }

  /** 复盘前检查次数与 token 双预算；次数在这里先占用，token 等调用结束后按实际用量补记。 */
  async consumeReflectBudget(
    botId: string,
    callLimit = DEFAULT_LEARNING_CALL_BUDGET,
    tokenLimit = DEFAULT_LEARNING_TOKEN_BUDGET,
  ): Promise<boolean> {
    return await this.serial(botId, async () => {
      const budget = await this.readBudget(botId, callLimit, tokenLimit);
      const callsExceeded = callLimit >= 0 && budget.count >= callLimit;
      const tokensExceeded = tokenLimit >= 0 && budget.tokens >= tokenLimit;
      if (callsExceeded || tokensExceeded) return false;
      await atomicWriteJson(this.budgetPath(botId), {
        date: budget.date,
        count: budget.count + 1,
        tokens: budget.tokens,
      });
      return true;
    });
  }

  /** 复盘调用结束后按 provider 报告的实际 token 记账。 */
  async recordReflectUsage(
    botId: string,
    usage: { inputTokens: number; outputTokens: number },
  ): Promise<void> {
    return await this.serial(botId, async () => {
      const budget = await this.readBudget(botId);
      const delta = Math.max(0, (usage.inputTokens || 0) + (usage.outputTokens || 0));
      await atomicWriteJson(this.budgetPath(botId), {
        date: budget.date,
        count: budget.count,
        tokens: budget.tokens + delta,
      });
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 测试与后续复盘共用：按修改时间读出某个 Bot 的最近轨迹。 */
export async function listTraces(
  store: LearningStore,
  botId: string,
  limit = 50,
): Promise<TurnTrace[]> {
  const dir = path.join(store.learningDir(botId), "traces");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: Array<{ file: string; at: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(dir, entry.name);
    const info = await stat(file).catch(() => null);
    if (info) files.push({ file, at: info.mtimeMs });
  }
  const recent = files
    .sort((left, right) => right.at - left.at)
    .slice(0, Math.max(1, limit));
  const traces: TurnTrace[] = [];
  for (const entry of recent) {
    try {
      traces.push(JSON.parse(await readFile(entry.file, "utf8")) as TurnTrace);
    } catch {
      // 损坏的轨迹跳过，不影响其他记录
    }
  }
  return traces;
}