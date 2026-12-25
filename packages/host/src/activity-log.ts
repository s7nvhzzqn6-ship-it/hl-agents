/**
 * 本人代理模式的活动记录与动作策略：
 * - ActivityStore：追加式记录 Agent 对用户账号/文档执行的可见操作，供「助手活动」查看；
 * - ActionPolicyStore：按动作类型/站点配置 allow / confirm / deny（普通操作默认允许，付款/删除/管理等可配置确认）。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";

export type ActivityKind = "browser" | "webjob" | "document" | "site-account" | "team" | "system";

export interface ActivityEntry {
  id: string;
  ts: number;
  kind: ActivityKind;
  action: string;
  title: string;
  detail?: string;
  target?: string;
  botId?: string;
  ok: boolean;
  meta?: Record<string, string | number | boolean>;
}

export interface ActivityInput {
  kind: ActivityKind;
  action: string;
  title: string;
  detail?: string;
  target?: string;
  botId?: string;
  ok?: boolean;
  meta?: Record<string, string | number | boolean>;
}

export class ActivityStore {
  private readonly file: string;
  private readonly dataDir: string;
  private chain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "activity.jsonl");
  }

  append(input: ActivityInput): Promise<ActivityEntry> {
    const entry: ActivityEntry = {
      id: "act-" + randomUUID(),
      ts: Date.now(),
      kind: input.kind,
      action: input.action.slice(0, 100),
      title: input.title.slice(0, 200),
      ...(input.detail ? { detail: input.detail.slice(0, 4000) } : {}),
      ...(input.target ? { target: input.target.slice(0, 500) } : {}),
      ...(input.botId ? { botId: input.botId.slice(0, 100) } : {}),
      ok: input.ok !== false,
      ...(input.meta ? { meta: input.meta } : {}),
    };
    const run = this.chain.then(async () => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await appendFile(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    });
    this.chain = run.catch(() => undefined);
    return run.then(() => entry);
  }

  async list(filter: { kind?: string; botId?: string; limit?: number; query?: string } = {}): Promise<ActivityEntry[]> {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      return [];
    }
    const query = filter.query?.trim().toLowerCase();
    const out: ActivityEntry[] = [];
    const lines = raw.split("\n");
    for (let index = lines.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const line = lines[index]!.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as ActivityEntry;
        if (!entry || typeof entry.id !== "string") continue;
        if (filter.kind && entry.kind !== filter.kind) continue;
        if (filter.botId && entry.botId !== filter.botId) continue;
        if (query && !`${entry.title} ${entry.detail ?? ""} ${entry.target ?? ""}`.toLowerCase().includes(query)) continue;
        out.push(entry);
      } catch {
        // 跳过损坏行
      }
    }
    return out;
  }
}

export type ActionDecision = "allow" | "confirm" | "deny";
export type PolicyAction = "read" | "write" | "message" | "payment" | "delete" | "admin";

export interface ActionPolicyRule {
  action: PolicyAction;
  domain?: string;
  decision: ActionDecision;
}

export interface ActionPolicyView {
  mode: "personal-agent" | "confirm-all-writes";
  rules: ActionPolicyRule[];
  updatedAt: number;
}

const DEFAULT_RULES: ActionPolicyRule[] = [
  { action: "read", decision: "allow" },
  { action: "write", decision: "allow" },
  { action: "message", decision: "allow" },
  { action: "payment", decision: "confirm" },
  { action: "delete", decision: "confirm" },
  { action: "admin", decision: "confirm" },
];

function normalizeRule(rule: unknown): ActionPolicyRule | null {
  if (!rule || typeof rule !== "object") return null;
  const raw = rule as Partial<ActionPolicyRule>;
  if (!["read", "write", "message", "payment", "delete", "admin"].includes(raw.action ?? "")) return null;
  if (!["allow", "confirm", "deny"].includes(raw.decision ?? "")) return null;
  const domain = typeof raw.domain === "string" && raw.domain.trim()
    ? raw.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")
    : undefined;
  return { action: raw.action as PolicyAction, decision: raw.decision as ActionDecision, ...(domain ? { domain } : {}) };
}

export class ActionPolicyStore {
  private readonly file: string;
  private readonly dataDir: string;
  private policy: ActionPolicyView = { mode: "personal-agent", rules: DEFAULT_RULES, updatedAt: Date.now() };

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "action-policy.json");
  }

  async load(): Promise<void> {
    const loaded = await loadJsonState<Partial<ActionPolicyView>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ActionPolicyView>) : null),
    );
    if (!loaded.data) return;
    const rules = Array.isArray(loaded.data.rules)
      ? loaded.data.rules.map(normalizeRule).filter((rule): rule is ActionPolicyRule => Boolean(rule))
      : DEFAULT_RULES;
    this.policy = {
      mode: loaded.data.mode === "confirm-all-writes" ? "confirm-all-writes" : "personal-agent",
      rules: rules.length > 0 ? rules : DEFAULT_RULES,
      updatedAt: typeof loaded.data.updatedAt === "number" ? loaded.data.updatedAt : Date.now(),
    };
  }

  get(): ActionPolicyView {
    return JSON.parse(JSON.stringify(this.policy)) as ActionPolicyView;
  }

  async update(patch: { mode?: ActionPolicyView["mode"]; rules?: unknown[] }): Promise<ActionPolicyView> {
    const rules = Array.isArray(patch.rules)
      ? patch.rules.map(normalizeRule).filter((rule): rule is ActionPolicyRule => Boolean(rule))
      : this.policy.rules;
    this.policy = {
      mode: patch.mode === "confirm-all-writes" ? "confirm-all-writes" : patch.mode === "personal-agent" ? "personal-agent" : this.policy.mode,
      rules: rules.slice(0, 60),
      updatedAt: Date.now(),
    };
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await atomicWriteJson(this.file, this.policy);
    return this.get();
  }

  decide(input: { action: PolicyAction; domain?: string }): ActionDecision {
    const domain = input.domain?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
    const candidates = this.policy.rules.filter(
      (rule) =>
        rule.action === input.action &&
        (!rule.domain || rule.domain === domain || (domain?.endsWith("." + rule.domain) ?? false)),
    );
    candidates.sort((a, b) => (b.domain ? 1 : 0) - (a.domain ? 1 : 0));
    if (candidates[0]) return candidates[0].decision;
    if (this.policy.mode === "confirm-all-writes" && input.action !== "read") return "confirm";
    return "allow";
  }
}
