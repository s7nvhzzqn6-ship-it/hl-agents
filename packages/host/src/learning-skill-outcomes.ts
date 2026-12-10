import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "./settings.ts";
import type { TurnTrace } from "./learning.ts";

/**
 * 技能使用结果：skill_load 成功只说明加载到了正文，真正的问题是加载后有没有把任务做成。
 * 这里按技能名记录回合级成败，不把它当成因果证明；连续失败且从未成功则暂停自动升级。
 */

export interface SkillOutcome {
  skill: string;
  successes: number;
  failures: number;
  status: "active" | "retired";
  lastTurnId?: string;
  lastAt: string;
}

export interface SkillOutcomesFile {
  version: 1;
  skills: Record<string, SkillOutcome>;
  updatedAt: string;
}

const RETIRE_FAILURES = 3;

function emptyFile(now: Date): SkillOutcomesFile {
  return { version: 1, skills: {}, updatedAt: now.toISOString() };
}

function normalizeOutcome(raw: unknown, skill: string, at: string): SkillOutcome | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<SkillOutcome>;
  return {
    skill,
    successes: Math.max(0, Math.floor(item.successes ?? 0)),
    failures: Math.max(0, Math.floor(item.failures ?? 0)),
    status: item.status === "retired" ? "retired" : "active",
    ...(typeof item.lastTurnId === "string" ? { lastTurnId: item.lastTurnId } : {}),
    lastAt: typeof item.lastAt === "string" ? item.lastAt : at,
  };
}

export class SkillOutcomeStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: { now?: () => Date } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  file(botId: string): string {
    return path.join(this.botsRoot, botId, "learning", "skill-outcomes.json");
  }

  async read(botId: string): Promise<SkillOutcomesFile> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<SkillOutcomesFile>;
      if (raw && raw.version === 1 && raw.skills && typeof raw.skills === "object" && !Array.isArray(raw.skills)) {
        const at = this.now().toISOString();
        const skills: Record<string, SkillOutcome> = {};
        for (const [name, value] of Object.entries(raw.skills)) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(name)) continue;
          const outcome = normalizeOutcome(value, name, at);
          if (outcome) skills[name] = outcome;
        }
        return {
          version: 1,
          skills,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : at,
        };
      }
    } catch {
      // 首次使用或文件损坏：从空统计开始
    }
    return emptyFile(this.now());
  }

  async list(botId: string): Promise<SkillOutcome[]> {
    return Object.values((await this.read(botId)).skills);
  }

  /** 本轮加载过的技能；skill_load 失败不算“用过技能”。 */
  skillsUsed(trace: TurnTrace): string[] {
    return [
      ...new Set(
        trace.tools
          .filter((tool) => tool.name === "skill_load" && tool.state === "done" && tool.skill)
          .map((tool) => tool.skill!),
      ),
    ].slice(0, 5);
  }

  /** 记录一次技能使用后的回合结果；同一 Turn 对同一技能只计一次。 */
  async recordOutcome(
    botId: string,
    turnId: string,
    skills: readonly string[],
    outcome: "success" | "failure",
  ): Promise<SkillOutcomesFile> {
    if (skills.length === 0) return await this.read(botId);
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      for (const skill of skills) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(skill)) continue;
        const current = file.skills[skill] ?? {
          skill,
          successes: 0,
          failures: 0,
          status: "active" as const,
          lastAt: at,
        };
        if (current.lastTurnId === turnId) continue;
        const next: SkillOutcome = {
          ...current,
          successes: current.successes + (outcome === "success" ? 1 : 0),
          failures: current.failures + (outcome === "failure" ? 1 : 0),
          lastTurnId: turnId,
          lastAt: at,
        };
        if (next.failures >= RETIRE_FAILURES && next.successes === 0) next.status = "retired";
        file.skills[skill] = next;
      }
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return file;
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 供复盘 prompt 使用：本轮加载的技能及其后是否失败。 */
export function skillUsageDigest(
  trace: TurnTrace,
  outcomes: Readonly<Record<string, SkillOutcome>>,
): string {
  const used = [
    ...new Set(
      trace.tools
        .filter((tool) => tool.name === "skill_load" && tool.skill)
        .map((tool) => (tool.state === "done" ? "加载 " + tool.skill : "加载失败 " + tool.skill)),
    ),
  ];
  if (used.length === 0) return "";
  const failed = trace.status !== "done" || trace.toolErrors > 0 || trace.steerCount > 0;
  const lines = ["技能使用：" + used.join("、"), "本轮技能使用后结果：" + (failed ? "失败" : "成功")];
  for (const item of used) {
    const name = item.replace(/^加载(失败)? /, "");
    const stat = outcomes[name];
    if (stat && stat.status === "retired") lines.push(name + "：历史失败过多，已暂停自动升级");
  }
  return lines.join("\n");
}

/** 审计与统计共用的结果判定；和规则/偏好口径一致。 */
export function skillTurnOutcome(trace: TurnTrace): "success" | "failure" {
  return trace.status === "done" && trace.toolErrors === 0 && trace.steerCount === 0
    ? "success"
    : "failure";
}

/** 供升级链判断：退役或失败多于成功的技能不再自动改写。 */
export function canAutoUpgrade(stat: SkillOutcome | undefined): boolean {
  return Boolean(stat && stat.status === "active" && stat.failures < stat.successes);
}
