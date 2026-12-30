/**
 * 动作门禁与待确认动作（ActionRequest）。
 *
 * - open：全部放开（默认，用户可按需切到 standard）；仍记录请求用于审计。
 * - standard：按 Bot 自主级别与动作分级决定是否先问；L2/L3 生成持久化的待确认动作。
 * - 授权一次性、绑定工具+规范化参数哈希+Bot+过期时间；参数变化必须重新确认。
 */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import type { BotAutonomyLevel, ToolRiskClass } from "@hl/contracts";
import { describeToolAction } from "./action-summary.ts";

export type ActionGateMode = "open" | "standard";

export interface ActionRequestRecord {
  id: string;
  botId: string;
  turnId: string;
  matterId?: string;
  toolName: string;
  input: unknown;
  argsHash: string;
  riskClass: ToolRiskClass;
  riskLabel: string;
  preview: string;
  displayTitle?: string;
  displayDetail?: string;
  status: "pending" | "approved" | "denied" | "expired" | "executed" | "failed";
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  executedAt?: number;
  consumedAt?: number;
  resultSummary?: string;
}

interface ActionGateState {
  mode: ActionGateMode;
  requests: ActionRequestRecord[];
  updatedAt: number;
}

const MAX_REQUESTS = 500;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map((entry) => stableStringify(entry)).join(",") + "]";
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(object[key])).join(",") + "}";
}

export function actionArgsHash(toolName: string, input: unknown): string {
  return createHash("sha256").update(toolName + "\n" + stableStringify(input ?? {})).digest("hex").slice(0, 32);
}

const READ_TOOL_PREFIXES = [
  "read", "browser", "browser_read", "browser_snapshot", "browser_screenshot", "browser_observe", "browser_wait",
  "browser_tabs", "web_search", "workspace_search", "image_view", "video_probe", "video_frames", "video_open",
  "video_transcribe", "history_search", "knowledge_search", "knowledge_read",
  "knowledge_list", "knowledge_view", "vault_list", "note_read", "note_list", "matter_list", "matter_get", "bot_list",
  "schedule_list", "workflow_list", "gateway_friends", "mcp_list", "mcp_test", "list", "get", "search", "find", "query",
  "status", "profile_read",
];
const HIGH_RISK_PATTERNS = /(delete|remove|drop|destroy|wipe|purge|truncate|pay|payment|transfer|refund|withdraw|purchase|checkout|order|subscribe|credential|password|secret|token|permission|admin|grant|revoke|ssh|vault_accept|exec)/i;
const EXTERNAL_PATTERNS = /(send|post|publish|submit|comment|reply|message|email|mail|upload|share|invite|book|reserve|schedule|calendar|update|edit|create|write|insert|add|modify|patch|put|set|move|rename|run_script|bash|code_task|computer|browser_act|browser_script|http_request|matter_create|matter_update|matter_ask|matter_comment)/i;

/** 将工具名与已有 risk 粗分为 L0–L3；开放式工具/MCP/连接器无法精确判定时按 L2 处理。 */
export function classifyToolAction(toolName: string, toolRisk?: string): {
  riskClass: ToolRiskClass;
  riskLabel: string;
} {
  const name = toolName.trim();
  const lower = name.toLowerCase();
  const exactRead = name === "read" || name === "http_request" && false;
  if (exactRead || READ_TOOL_PREFIXES.includes(lower) || /^(mcp\.)?[^.]*(_list|_get|_search|_read|_status|_find|_query)$/.test(lower)) {
    return { riskClass: "L0", riskLabel: "只读" };
  }
  const localWrites = new Set([
    "write", "edit", "image_generate", "memory_append", "note_write", "note_delete",
    "matter_create", "matter_update", "matter_comment", "matter_ask", "daily_record",
    "knowledge_write", "profile_update", "schedule_create", "schedule_update",
  ]);
  if (localWrites.has(lower)) return { riskClass: "L1", riskLabel: "本地可逆写入" };
  if (name === "http_request") return { riskClass: "L2", riskLabel: "对外请求（需确认方法/目标）" };
  if (name === "bash" || name === "run_script" || name === "code_task" || name === "computer_task" || name.startsWith("computer_")) {
    return { riskClass: "L2", riskLabel: "本机/远端命令或桌面操作" };
  }
  if (HIGH_RISK_PATTERNS.test(name)) return { riskClass: "L3", riskLabel: "高风险动作（删除/支付/权限等）" };
  if (EXTERNAL_PATTERNS.test(name)) {
    return { riskClass: "L2", riskLabel: "会产生副作用或对外影响" };
  }
  if (toolRisk === "read") return { riskClass: "L0", riskLabel: "只读" };
  if (toolRisk === "destructive") return { riskClass: "L3", riskLabel: "破坏性操作" };
  return { riskClass: "L2", riskLabel: "未声明动作（保守处理）" };
}

function requiresConfirm(riskClass: ToolRiskClass, autonomy: BotAutonomyLevel): boolean {
  if (riskClass === "L0") return false;
  if (autonomy === "cautious") return true;
  return riskClass === "L2" || riskClass === "L3";
}

function normalizeRecord(raw: unknown): ActionRequestRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Partial<ActionRequestRecord>;
  if (typeof entry.id !== "string" || typeof entry.botId !== "string" || typeof entry.toolName !== "string") return null;
  const status = entry.status;
  const described = describeToolAction(entry.toolName, entry.input);
  const displayTitle = typeof entry.displayTitle === "string" && entry.displayTitle ? entry.displayTitle : described.title;
  const displayDetail =
    typeof entry.displayDetail === "string" && entry.displayDetail ? entry.displayDetail : described.detail;
  return {
    id: entry.id,
    botId: entry.botId,
    turnId: typeof entry.turnId === "string" ? entry.turnId : "",
    ...(typeof entry.matterId === "string" && entry.matterId ? { matterId: entry.matterId } : {}),
    toolName: entry.toolName,
    input: entry.input,
    argsHash: typeof entry.argsHash === "string" ? entry.argsHash : actionArgsHash(entry.toolName, entry.input),
    riskClass: entry.riskClass === "L0" || entry.riskClass === "L1" || entry.riskClass === "L2" || entry.riskClass === "L3" ? entry.riskClass : "L2",
    riskLabel: typeof entry.riskLabel === "string" ? entry.riskLabel : "未声明动作",
    preview: displayDetail ?? displayTitle,
    displayTitle,
    ...(displayDetail ? { displayDetail } : {}),
    status: status === "pending" || status === "approved" || status === "denied" || status === "expired" || status === "executed" || status === "failed" ? status : "pending",
    createdAt: typeof entry.createdAt === "number" ? entry.createdAt : Date.now(),
    expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : Date.now() + DEFAULT_TTL_MS,
    ...(typeof entry.decidedAt === "number" ? { decidedAt: entry.decidedAt } : {}),
    ...(typeof entry.executedAt === "number" ? { executedAt: entry.executedAt } : {}),
    ...(typeof entry.consumedAt === "number" ? { consumedAt: entry.consumedAt } : {}),
    ...(typeof entry.resultSummary === "string" ? { resultSummary: entry.resultSummary } : {}),
  };
}

export interface ActionGateDecision {
  decision: "allow" | "pending";
  request?: ActionRequestRecord;
}

export class ActionGateStore {
  private readonly file: string;
  private state: ActionGateState = { mode: "open", requests: [], updatedAt: Date.now() };
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "action-gate.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<ActionGateState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ActionGateState>) : null),
    );
    this.state = {
      mode: loaded.data?.mode === "standard" ? "standard" : "open",
      requests: Array.isArray(loaded.data?.requests)
        ? loaded.data!.requests.map(normalizeRecord).filter((entry): entry is ActionRequestRecord => Boolean(entry))
        : [],
      updatedAt: typeof loaded.data?.updatedAt === "number" ? loaded.data.updatedAt : Date.now(),
    };
    await this.expire(Date.now());
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, {
      ...this.state,
      requests: this.state.requests.slice(0, MAX_REQUESTS),
      updatedAt: Date.now(),
    } satisfies ActionGateState);
  }

  getMode(): ActionGateMode {
    return this.state.mode;
  }

  async setMode(mode: ActionGateMode): Promise<ActionGateMode> {
    await this.load();
    return await this.enqueue(async () => {
      this.state.mode = mode === "standard" ? "standard" : "open";
      await this.persist();
      return this.state.mode;
    });
  }

  private async expire(now: number): Promise<boolean> {
    let changed = false;
    for (const request of this.state.requests) {
      if (request.status === "pending" && request.expiresAt <= now) {
        request.status = "expired";
        changed = true;
      }
    }
    return changed;
  }

  list(filter: { status?: ActionRequestRecord["status"]; botIds?: string[]; now?: number } = {}): ActionRequestRecord[] {
    const now = filter.now ?? Date.now();
    const allowed = filter.botIds ? new Set(filter.botIds) : null;
    return this.state.requests
      .filter((request) => {
        if (filter.status && request.status !== filter.status) return false;
        if (request.status === "pending" && request.expiresAt <= now) return false;
        if (allowed && !allowed.has(request.botId)) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): ActionRequestRecord | null {
    const request = this.state.requests.find((entry) => entry.id === id);
    return request ? { ...request } : null;
  }

  async gate(input: {
    botId: string;
    turnId: string;
    matterId?: string;
    toolName: string;
    toolRisk?: string;
    args: unknown;
    autonomy: BotAutonomyLevel;
    /** 宿主显式开启的危险操作审批（历史 requireToolApproval）：即使 open 模式也必须确认。 */
    forceConfirm?: boolean;
    now?: number;
  }): Promise<ActionGateDecision> {
    await this.load();
    return await this.enqueue(async () => {
      const now = input.now ?? Date.now();
      if (await this.expire(now)) await this.persist();
      const { riskClass, riskLabel } = classifyToolAction(input.toolName, input.toolRisk);
      const argsHash = actionArgsHash(input.toolName, input.args);
      const mode = this.state.mode;
      // open 模式全部放开；standard 模式按动作分级与 Bot 自主级别判断；
      // 宿主显式开启的 requireToolApproval 对危险工具始终确认（不依赖内存态阻塞审批）。
      if (mode === "open" && !input.forceConfirm) return { decision: "allow" };
      if (!input.forceConfirm && !requiresConfirm(riskClass, input.autonomy)) return { decision: "allow" };

      // 匹配一次性授权（工具 + 参数 + Bot + 事项一致且未过期/未消费）
      const grant = this.state.requests.find(
        (request) =>
          request.status === "approved" &&
          request.botId === input.botId &&
          request.toolName === input.toolName &&
          request.argsHash === argsHash &&
          (request.matterId ?? "") === (input.matterId ?? "") &&
          request.expiresAt > now,
      );
      if (grant) {
        grant.consumedAt = now;
        grant.status = "executed";
        grant.executedAt = now;
        await this.persist();
        return { decision: "allow", request: { ...grant } };
      }
      // 同一 Turn/工具/参数已有待确认请求时不重复创建。
      const existing = this.state.requests.find(
        (request) =>
          request.status === "pending" &&
          request.botId === input.botId &&
          request.toolName === input.toolName &&
          request.argsHash === argsHash &&
          request.expiresAt > now &&
          (request.matterId ?? "") === (input.matterId ?? ""),
      );
      if (existing) return { decision: "pending", request: { ...existing } };
      const described = describeToolAction(input.toolName, input.args);
      const request: ActionRequestRecord = {
        id: "action-" + randomUUID(),
        botId: input.botId,
        turnId: input.turnId,
        ...(input.matterId ? { matterId: input.matterId } : {}),
        toolName: input.toolName,
        input: input.args,
        argsHash,
        riskClass,
        riskLabel,
        preview: described.detail ?? described.title,
        displayTitle: described.title,
        ...(described.detail ? { displayDetail: described.detail } : {}),
        status: "pending",
        createdAt: now,
        expiresAt: now + DEFAULT_TTL_MS,
      };
      this.state.requests.unshift(request);
      if (this.state.requests.length > MAX_REQUESTS) this.state.requests.length = MAX_REQUESTS;
      await this.persist();
      return { decision: "pending", request: { ...request } };
    });
  }

  async decide(id: string, approved: boolean): Promise<ActionRequestRecord> {
    await this.load();
    return await this.enqueue(async () => {
      const now = Date.now();
      await this.expire(now);
      const request = this.state.requests.find((entry) => entry.id === id);
      if (!request) throw new HttpError(404, "ACTION_REQUEST_NOT_FOUND", "待确认动作不存在");
      if (request.status !== "pending") {
        throw new HttpError(409, "ACTION_REQUEST_RESOLVED", "该动作已处理或已过期");
      }
      request.status = approved ? "approved" : "denied";
      request.decidedAt = now;
      // 批准后授权有效期最多 1 小时，且只能消费一次。
      if (approved) request.expiresAt = Math.min(request.expiresAt, now + 60 * 60 * 1000);
      await this.persist();
      return { ...request };
    });
  }

  async markResult(id: string, summary: string, ok: boolean): Promise<void> {
    await this.load();
    await this.enqueue(async () => {
      const request = this.state.requests.find((entry) => entry.id === id);
      if (!request) return;
      request.status = ok ? "executed" : "failed";
      request.executedAt = Date.now();
      request.resultSummary = summary.slice(0, 500);
      await this.persist();
    });
  }
}
