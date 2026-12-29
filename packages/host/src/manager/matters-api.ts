/**
 * Matter / 今天 门面：把事项、待你决定、跟进列表与现有审批/提案/建议/收件箱聚合起来。
 * 聚合层只读现有域，不复制其状态；写操作仍回到各自接口。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Tool, ToolResult } from "@hl/agent-core";
import { HttpError } from "@hl/contracts";
import type {
  ActionRequestView,
  BotCapabilityPack,
  DigestSettingsView,
  FactProposalView,
  HostEvent,
  ProfileProposalView,
  InboxView,
  Matter,
  MatterActor,
  MatterAnswerInput,
  MatterAnswerResult,
  MatterAssignee,
  MatterCreateInput,
  MatterDetailView,
  MatterEvent,
  MatterListView,
  MatterPatchInput,
  MatterQuestionInput,
  MatterStatus,
  NeedsYouEntry,
  ProactiveSuggestionView,
  ProactiveView,
  TodayDigest,
  TodayView,
  VaultProposalView,
} from "@hl/contracts";
import { MATTER_STATUSES } from "@hl/contracts";
import type { BotRegistry } from "@hl/domain-bots";
import type { ConversationState } from "@hl/domain-bots";
import {
  MATTER_TITLE_MAX,
  MatterStore,
  decorateMatter,
  matterCounts,
  matterScopeKey,
} from "../matters.ts";
import { describeToolAction, summarizeWorkflowContext } from "../action-summary.ts";

export interface MatterPulse {
  needsYou: number;
  following: number;
  currentMatter?: { id: string; title: string; status: MatterStatus };
}

interface PendingApprovalLike {
  id: string;
  botId: string;
  tool: string;
  risk: string;
  input: string;
  createdAt: number;
  source?: string;
  title?: string;
  context?: string;
  workflowRunId?: string;
}

interface BotProfileLike {
  purpose?: string;
  specialties?: string[];
  capability?: BotCapabilityPack;
}

interface MatterCtx {
  registry: BotRegistry;
  store: { root: string };
  states: Map<string, ConversationState>;
  botProfileCache: Map<string, BotProfileLike>;
  matterStores: Map<string, MatterStore>;
  matterPulse: Map<string, MatterPulse>;
  getBotOwner(botId: string): Promise<string | undefined>;
  isPrimaryBot(botId: string): boolean;
  broadcastHost(event: HostEvent): void;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: {
      forceNew?: boolean;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      displayInput?: string;
    },
  ): Promise<{ turnId: string }>;
  inboxView(allowedBotIds?: string[]): Promise<InboxView>;
  proactiveView(botId: string): Promise<ProactiveView>;
  factProposalList(filter: { status?: string; limit?: number }): Promise<{ proposals: FactProposalView[] }>;
  vaultProposals(): Promise<{ proposals: VaultProposalView[] }>;
  pendingApprovalViews(): PendingApprovalLike[];
  digestSettingsStore: {
    get(ownerKey?: string): DigestSettingsView;
    getState(ownerKey?: string): DigestSettingsView & {
      lastSentDate?: string;
      digestCache?: { date: string; summary: string; generatedAt: number; narrative?: boolean };
    };
    update(ownerKey: string, patch: Partial<DigestSettingsView>): Promise<DigestSettingsView>;
    ownerKeys(): string[];
    markSent(ownerKey: string, date: string, summary: string, narrative?: boolean): Promise<void>;
    cacheSummary(ownerKey: string, date: string, summary: string, narrative: boolean): Promise<void>;
  };
  digestSettingsView(ownerKey?: string): DigestSettingsView;
  actionRequestViews?(botIds?: string[]): ActionRequestView[];
  profileProposalViews?(botIds?: string[]): Promise<ProfileProposalView[]>;
  matterStoreForOwner(ownerUserId?: string): Promise<MatterStore>;
  matterStoreForBot(botId: string): Promise<MatterStore>;
  matterStoresAll(): Promise<Array<{ key: string; store: MatterStore }>>;
  afterMatterMutation(matter: Matter, action: "created" | "updated" | "deleted"): Promise<void>;
  _resolveWritableMatter(
    id: string,
    actor: MatterActor,
    allowedBotIds?: string[],
  ): Promise<{ store: MatterStore; matter: Matter }>;
  refreshMatterPulse(): Promise<void>;
}

const OWNER_ACTOR: MatterActor = { kind: "owner" };

function localDateKey(ts: number): string {
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function startOfLocalDay(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function parseTimeInput(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

async function botNamesOf(ctx: MatterCtx): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const def of await ctx.registry.list()) names.set(def.id, def.name);
  for (const [botId, state] of ctx.states) names.set(botId, state.profile.name);
  return names;
}

function assigneeBotId(matter: Matter): string | undefined {
  return matter.assignee.kind === "bot" ? matter.assignee.botId : undefined;
}

function involvesBot(matter: Matter, botId: string): boolean {
  return matter.ownerBotId === botId || assigneeBotId(matter) === botId;
}

function visibleToAllowed(matter: Matter, allowed?: Set<string>): boolean {
  if (!allowed) return true;
  if (allowed.has(matter.ownerBotId)) return true;
  const assignee = assigneeBotId(matter);
  return Boolean(assignee && allowed.has(assignee));
}

function responsibleBotId(item: Matter): string {
  return item.assignee.kind === "bot" ? item.assignee.botId : item.ownerBotId;
}

function matterPulseOfItems(items: readonly Matter[], botId: string): MatterPulse {
  // 每个事项只归属一个负责助理，避免主助理 + 专长助理重复计数导致“今天”徽标翻倍。
  const related = items.filter((item) => responsibleBotId(item) === botId);
  const open = related.filter((item) => item.status === "needs_you" || item.status === "working" || item.status === "waiting" || item.status === "planned");
  const visible = open.filter((item) => item.visibility === "listed" || item.status === "needs_you");
  const priority = (item: Matter): number =>
    item.status === "needs_you" ? 0 : item.status === "working" ? 1 : item.status === "waiting" ? 2 : 3;
  const current = visible
    .slice()
    .sort((a, b) => priority(a) - priority(b) || b.lastActivityAt - a.lastActivityAt)[0];
  return {
    needsYou: visible.filter((item) => item.status === "needs_you").length,
    following: visible.filter((item) => item.status === "planned" || item.status === "working" || item.status === "waiting").length,
    ...(current ? { currentMatter: { id: current.id, title: current.title, status: current.status } } : {}),
  };
}

function answerSummary(matter: Matter): string {
  const answers = matter.question?.answers ?? {};
  const lines: string[] = [];
  for (const item of matter.question?.questions ?? []) {
    const answer = answers[item.id];
    if (!answer) continue;
    const picks = answer.picks.map((index) => item.options[index]?.label).filter((label): label is string => Boolean(label));
    const parts = [...picks, ...(answer.text ? [answer.text] : [])];
    if (parts.length > 0) lines.push(`- ${item.prompt} → ${parts.join("；")}`);
  }
  return lines.join("\n");
}

function buildWakeInput(matter: Matter): string {
  const lines = [
    `[事项 #${matter.number} · ${matter.title}]`,
    "用户回答了你之前的问题：",
    ...(answerSummary(matter) ? [answerSummary(matter)] : []),
    "",
    "请基于用户回答继续推进这件事；如果还需要新的决定，用 matter_ask 提问；完成后更新事项状态并简要汇报。",
  ];
  return lines.join("\n");
}

function buildWakeDisplay(matter: Matter): string {
  const summary = answerSummary(matter)
    .split("\n")
    .map((line) => line.replace(/^-\s*/, "").replace(/\s*→\s*/g, " → ").trim())
    .filter(Boolean)
    .join("；");
  return summary
    ? `你回答了「${matter.title}」的问题：${summary}`
    : `你回答了「${matter.title}」的问题`;
}

function defaultPulse(): MatterPulse {
  return { needsYou: 0, following: 0 };
}

function safeQuestionInput(raw: unknown): MatterQuestionInput {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const context = typeof input.context === "string" ? input.context : undefined;
  const questions = Array.isArray(input.questions)
    ? input.questions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          prompt: typeof item.prompt === "string" ? item.prompt : "",
          options: Array.isArray(item.options)
            ? item.options
                .filter((option): option is Record<string, unknown> => Boolean(option && typeof option === "object"))
                .map((option) => ({
                  label: typeof option.label === "string" ? option.label : "",
                  ...(typeof option.detail === "string" ? { detail: option.detail } : {}),
                  ...(option.recommended === true ? { recommended: true } : {}),
                }))
            : [],
          ...(item.multi === true ? { multi: true } : {}),
        }))
    : [];
  return { ...(context ? { context } : {}), questions };
}

const ok = (content: string): ToolResult => ({ ok: true, content });
const toolFail = (error: unknown): ToolResult => {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof HttpError ? error.code : "MATTER_ERROR";
  return { ok: false, content: message, error: { code, message, retryable: false } };
};

export const mattersApi = {
  /** 每个 owner scope 一个 MatterStore；按需加载并缓存。 */
  async matterStoreForOwner(this: MatterCtx, ownerUserId?: string): Promise<MatterStore> {
    const key = matterScopeKey(ownerUserId);
    const cached = this.matterStores.get(key);
    if (cached) return cached;
    const store = new MatterStore(path.join(this.store.root, "matters", key));
    await store.load();
    this.matterStores.set(key, store);
    return store;
  },

  async matterStoreForBot(this: MatterCtx, botId: string): Promise<MatterStore> {
    const def = await this.registry.get(botId);
    if (!def) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    return await this.matterStoreForOwner(def.ownerUserId);
  },

  /** 聚合所有已注册 Bot 所属 owner 的 scope；供管理员/全量列表与脉冲刷新使用。 */
  async matterStoresAll(this: MatterCtx): Promise<Array<{ key: string; store: MatterStore }>> {
    const defs = await this.registry.list();
    const byKey = new Map<string, string | undefined>();
    for (const def of defs) {
      const key = matterScopeKey(def.ownerUserId);
      if (!byKey.has(key)) byKey.set(key, def.ownerUserId);
    }
    if (!byKey.has("local")) byKey.set("local", undefined);
    const out: Array<{ key: string; store: MatterStore }> = [];
    for (const [key, owner] of byKey) {
      out.push({ key, store: await this.matterStoreForOwner(owner) });
    }
    return out;
  },

  async matterList(
    this: MatterCtx,
    filter: {
      allowedBotIds?: string[];
      statuses?: MatterStatus[];
      includeBackground?: boolean;
      includeClosed?: boolean;
      limit?: number;
      cursor?: string;
      botId?: string;
      now?: number;
    } = {},
  ): Promise<MatterListView> {
    const now = filter.now ?? Date.now();
    const allowed = filter.allowedBotIds ? new Set(filter.allowedBotIds) : undefined;
    const stores = filter.botId
      ? [await this.matterStoreForBot(filter.botId)]
      : (await this.matterStoresAll()).map((entry) => entry.store);
    const all: Matter[] = [];
    const seen = new Set<string>();
    for (const store of stores) {
      const listed = await store.list({ includeBackground: true, includeClosed: true, limit: 200, now });
      for (const item of listed.matters) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (!visibleToAllowed(item, allowed)) continue;
        // 专长助理只看到自己创建/负责的事项；主助理可看同 owner 全部。
        if (filter.botId && !this.isPrimaryBot(filter.botId) && !involvesBot(item, filter.botId)) continue;
        if (filter.statuses && !filter.statuses.includes(item.status)) continue;
        all.push(item);
      }
    }
    const counts = matterCounts(all);
    let visible = all.filter((item) => {
      if (!filter.includeBackground && item.visibility === "background" && item.status !== "needs_you") return false;
      if (!filter.includeClosed && (item.status === "done" || item.status === "canceled")) return false;
      return true;
    });
    const priority = (item: Matter): number =>
      item.status === "needs_you" ? 0 : item.status === "waiting" ? 1 : item.followUpAt && item.followUpAt <= now ? 2 : 3;
    visible.sort((a, b) => priority(a) - priority(b) || b.lastActivityAt - a.lastActivityAt);
    if (filter.cursor) {
      const at = visible.findIndex((item) => item.id === filter.cursor);
      if (at >= 0) visible = visible.slice(at + 1);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 200));
    const page = visible.slice(0, limit).map((item) => decorateMatter(item, now));
    const nextCursor = visible.length > limit ? page[page.length - 1]?.id : undefined;
    return { matters: page, counts, ...(nextCursor ? { nextCursor } : {}) };
  },

  async matterDetail(
    this: MatterCtx,
    id: string,
    allowedBotIds?: string[],
    forBotId?: string,
  ): Promise<MatterDetailView> {
    const allowed = allowedBotIds ? new Set(allowedBotIds) : undefined;
    const stores = await this.matterStoresAll();
    for (const { store } of stores) {
      const item = await store.get(id);
      if (!item) continue;
      if (!visibleToAllowed(item, allowed)) break;
      if (forBotId && !this.isPrimaryBot(forBotId) && !involvesBot(item, forBotId)) break;
      return await store.detail(id);
    }
    throw new HttpError(404, "MATTER_NOT_FOUND", "事项不存在");
  },

  async matterCreate(
    this: MatterCtx,
    actor: MatterActor,
    input: MatterCreateInput,
    options: { allowedBotIds?: string[]; fallbackBotId?: string } = {},
  ): Promise<Matter> {
    const ownerBotId = input.ownerBotId?.trim() || (actor.kind === "bot" ? actor.botId : options.fallbackBotId);
    if (!ownerBotId) throw new HttpError(422, "INVALID_INPUT", "ownerBotId is required");
    const ownerDef = await this.registry.get(ownerBotId);
    if (!ownerDef) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (options.allowedBotIds && !options.allowedBotIds.includes(ownerBotId)) {
      throw new HttpError(403, "FORBIDDEN", "bot not visible");
    }
    const assignee = input.assignee ?? { kind: "bot", botId: ownerBotId };
    if (assignee.kind === "bot") {
      const target = await this.registry.get(assignee.botId);
      if (!target) throw new HttpError(404, "BOT_NOT_FOUND", "assignee bot not found");
      if ((target.ownerUserId ?? "") !== (ownerDef.ownerUserId ?? "")) {
        throw new HttpError(403, "FORBIDDEN", "不能跨 owner 分派事项");
      }
    }
    const store = await this.matterStoreForOwner(ownerDef.ownerUserId);
    const item = await store.create({
      ...input,
      title: input.title.slice(0, MATTER_TITLE_MAX),
      ownerBotId,
      assignee,
      ...(input.origin ? {} : { origin: actor.kind === "owner" ? "user" : "assistant" }),
      actor,
    });
    await this.afterMatterMutation(item, "created");
    return decorateMatter(item);
  },

  async _resolveWritableMatter(
    this: MatterCtx,
    id: string,
    actor: MatterActor,
    allowedBotIds?: string[],
  ): Promise<{ store: MatterStore; matter: Matter }> {
    const allowed = allowedBotIds ? new Set(allowedBotIds) : undefined;
    const stores = await this.matterStoresAll();
    for (const { store } of stores) {
      const item = await store.get(id);
      if (!item) continue;
      if (!visibleToAllowed(item, allowed)) break;
      if (actor.kind === "bot") {
        const mayWrite =
          item.ownerBotId === actor.botId ||
          assigneeBotId(item) === actor.botId ||
          this.isPrimaryBot(actor.botId);
        if (!mayWrite) throw new HttpError(403, "FORBIDDEN", "该助理不能修改这件事项");
      }
      return { store, matter: item };
    }
    throw new HttpError(404, "MATTER_NOT_FOUND", "事项不存在");
  },

  /** 委派前获取/创建承载事项：显式 matterId 优先；否则复用来源 Turn 的后台事项或新建一条。 */
  async matterForDelegation(
    this: MatterCtx,
    input: {
      fromBotId: string;
      targetBotId: string;
      task: string;
      turnId?: string;
      explicitMatterId?: string;
    },
  ): Promise<Matter> {
    const actor: MatterActor = {
      kind: "bot",
      botId: input.fromBotId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
    };
    if (input.explicitMatterId) {
      const { store, matter } = await this._resolveWritableMatter(input.explicitMatterId, actor);
      if (matter.status === "done" || matter.status === "canceled") {
        throw new HttpError(409, "MATTER_CLOSED", "已关闭的事项不能再关联委派");
      }
      if (input.turnId && !matter.links.turns.includes(input.turnId)) {
        const linked = await store.link(matter.id, { turnId: input.turnId }, actor);
        await this.afterMatterMutation(linked, "updated");
        return decorateMatter(linked);
      }
      return decorateMatter(matter);
    }
    const store = await this.matterStoreForBot(input.fromBotId);
    if (input.turnId) {
      const listed = await store.list({ includeBackground: true, includeClosed: true, limit: 200 });
      const existing = listed.matters.find(
        (item) =>
          item.visibility === "background" &&
          item.ownerBotId === input.fromBotId &&
          item.links.turns.includes(input.turnId!) &&
          item.status !== "done" &&
          item.status !== "canceled",
      );
      if (existing) return existing;
    }
    const title = input.task.replace(/\s+/g, " ").trim().slice(0, 80) || "后台委派";
    const created = await store.create({
      title,
      ownerBotId: input.fromBotId,
      assignee: { kind: "bot", botId: input.targetBotId },
      visibility: "background",
      origin: this.isPrimaryBot(input.fromBotId) ? "assistant" : "specialist",
      actor,
      ...(input.turnId ? { turnId: input.turnId } : {}),
    });
    await this.afterMatterMutation(created, "created");
    return decorateMatter(created);
  },

  /** 委派结果写入事项时间线（不可信外部内容）；由回填流程调用。 */
  async matterRecordDelegationResult(
    this: MatterCtx,
    input: {
      matterId: string;
      fromBotId: string;
      targetBotId: string;
      targetName: string;
      delegationId?: string;
      targetTurnId?: string;
      summary: string;
      done: boolean;
      files?: Array<{ name: string; url: string }>;
    },
  ): Promise<Matter> {
    const actor: MatterActor = {
      kind: "bot",
      botId: input.targetBotId,
      ...(input.targetTurnId ? { turnId: input.targetTurnId } : {}),
    };
    const { store } = await this._resolveWritableMatter(input.matterId, {
      kind: "bot",
      botId: input.fromBotId,
    });
    const updated = await store.appendTimelineEvent(
      input.matterId,
      "delegation_result",
      actor,
      {
        delegationId: input.delegationId,
        targetBotId: input.targetBotId,
        targetName: input.targetName,
        done: input.done,
        summary: input.summary.slice(0, 4_000),
        ...(input.files?.length ? { files: input.files.slice(0, 10) } : {}),
      },
      true,
    );
    if (input.delegationId) {
      await store.link(input.matterId, { delegationId: input.delegationId }, { kind: "system", reason: "delegation" }).catch(() => undefined);
    }
    for (const file of input.files ?? []) {
      await store
        .link(input.matterId, { artifact: { kind: "file", ref: file.url, label: file.name } }, { kind: "system", reason: "delegation" })
        .catch(() => undefined);
    }
    const latest = (await store.get(input.matterId)) ?? updated;
    await this.afterMatterMutation(latest, "updated");
    return decorateMatter(latest);
  },

  /** 待确认动作创建/裁决时写入事项时间线（不改变事项状态，供详情与回顾）。 */
  async matterActionEvent(
    this: MatterCtx,
    matterId: string,
    event: { phase: "requested" | "approved" | "denied"; actionId: string; toolName: string; riskLabel?: string },
  ): Promise<Matter | null> {
    try {
      const stores = await this.matterStoresAll();
      for (const { store } of stores) {
        const matter = await store.get(matterId);
        if (!matter) continue;
        const updated = await store.appendTimelineEvent(
          matterId,
          event.phase === "requested" ? "action_requested" : "action_resolved",
          event.phase === "requested" ? { kind: "bot", botId: matter.assignee.kind === "bot" ? matter.assignee.botId : matter.ownerBotId } : { kind: "owner" },
          { actionId: event.actionId, toolName: event.toolName, approved: event.phase === "approved" ? true : event.phase === "denied" ? false : undefined, ...(event.riskLabel ? { riskLabel: event.riskLabel } : {}) },
        );
        await this.afterMatterMutation(updated, "updated");
        return decorateMatter(updated);
      }
    } catch {
      // 事项记录失败不影响动作门禁本身
    }
    return null;
  },

  /** 把由事项触发的回合挂到事项时间线（回答/唤醒/汇总）。 */
  async matterAttachTurn(this: MatterCtx, matterId: string, botId: string, turnId: string): Promise<Matter | null> {
    try {
      const store = await this.matterStoreForBot(botId);
      const updated = await store.link(matterId, { turnId }, { kind: "system", reason: "turn" });
      await this.afterMatterMutation(updated, "updated");
      return decorateMatter(updated);
    } catch {
      return null;
    }
  },

  async matterUpdate(
    this: MatterCtx,
    actor: MatterActor,
    id: string,
    patch: MatterPatchInput,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<Matter> {
    const { store, matter } = await this._resolveWritableMatter(id, actor, options.allowedBotIds);
    let nextPatch = patch;
    if (patch.assignee?.kind === "bot") {
      const target = await this.registry.get(patch.assignee.botId);
      if (!target) throw new HttpError(404, "BOT_NOT_FOUND", "assignee bot not found");
      const ownerDef = await this.registry.get(matter.ownerBotId);
      if ((target.ownerUserId ?? "") !== (ownerDef?.ownerUserId ?? "")) {
        throw new HttpError(403, "FORBIDDEN", "不能跨 owner 分派事项");
      }
    }
    if (patch.status === "working" || patch.status === "planned") {
      // 回答后自动进入 working；用户手动重新打开/推进时保持原有问题历史。
      nextPatch = { ...patch, ...(patch.force ? { force: true } : {}) };
    }
    const updated = await store.update(id, nextPatch, actor);
    const reassigned = JSON.stringify(matter.assignee) !== JSON.stringify(updated.assignee);
    await this.afterMatterMutation(updated, reassigned ? "updated" : "updated");
    return decorateMatter(updated);
  },

  async matterComment(
    this: MatterCtx,
    actor: MatterActor,
    id: string,
    text: string,
    options: { allowedBotIds?: string[]; untrusted?: boolean } = {},
  ): Promise<Matter> {
    const { store } = await this._resolveWritableMatter(id, actor, options.allowedBotIds);
    const updated = await store.comment(id, text, actor, options.untrusted === true);
    await this.afterMatterMutation(updated, "updated");
    return decorateMatter(updated);
  },

  async matterAsk(
    this: MatterCtx,
    actor: MatterActor,
    id: string,
    input: MatterQuestionInput,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<Matter> {
    const { store } = await this._resolveWritableMatter(id, actor, options.allowedBotIds);
    const updated = await store.ask(id, input, actor);
    await this.afterMatterMutation(updated, "updated");
    return decorateMatter(updated);
  },

  /** 用户点“问一下进度/让 TA 继续办”：唤醒负责助理，并绑定一个新 Turn。 */
  async matterWake(
    this: MatterCtx,
    id: string,
    options: { allowedBotIds?: string[]; note?: string } = {},
  ): Promise<{ matter: Matter; wakeTurnId?: string; wakeSkipped?: "paused" | "retired" | "owner" | "missing" }> {
    const { store, matter } = await this._resolveWritableMatter(id, { kind: "owner" }, options.allowedBotIds);
    if (matter.status === "done" || matter.status === "canceled") {
      throw new HttpError(409, "MATTER_CLOSED", "事项已关闭，请先重新打开");
    }
    const assignee = matter.assignee;
    if (assignee.kind !== "bot") {
      return { matter: decorateMatter(matter), wakeSkipped: "owner" };
    }
    const def = await this.registry.get(assignee.botId);
    if (!def) return { matter: decorateMatter(matter), wakeSkipped: "missing" };
    if (def.status === "retired") return { matter: decorateMatter(matter), wakeSkipped: "retired" };
    if (def.status === "paused") return { matter: decorateMatter(matter), wakeSkipped: "paused" };
    if (matter.status === "needs_you") {
      throw new HttpError(409, "MATTER_NEEDS_ANSWER", "这件事正在等你决定，请先回答问题");
    }
    const lines = [
      `[事项 #${matter.number} · ${matter.title}]`,
      matter.doneMeans ? `要办成什么样：${matter.doneMeans}` : "",
      matter.description ? `背景：${matter.description.slice(0, 1000)}` : "",
      options.note?.trim() ? `用户补充：${options.note.trim().slice(0, 1000)}` : "用户希望你继续跟进这件事。",
      "",
      "请基于事项当前进展继续处理；需要用户决定时用 matter_ask；完成后更新事项状态并简要汇报。",
    ].filter(Boolean);
    const note = options.note?.trim();
    const started = await this.startTurn(assignee.botId, lines.join("\n"), "matter-wake-" + randomUUID(), {
      forceNew: true,
      matterId: matter.id,
      matterTitle: matter.title,
      matterKind: "wake",
      displayInput: `让「${matter.title}」继续跟进${note ? `：${note.slice(0, 200)}` : ""}`,
    });
    if (matter.status === "planned") {
      await store.update(id, { status: "working", expectedVersion: matter.version, reason: "user-wake" }, { kind: "owner" }).catch(() => undefined);
    }
    await store.link(id, { turnId: started.turnId }, { kind: "system", reason: "user-wake" }).catch(() => undefined);
    const latest = (await store.get(id)) ?? matter;
    await this.afterMatterMutation(latest, "updated");
    return { matter: decorateMatter(latest), wakeTurnId: started.turnId };
  },

  async matterAnswer(
    this: MatterCtx,
    id: string,
    input: MatterAnswerInput,
    actor: MatterActor = OWNER_ACTOR,
    options: { allowedBotIds?: string[] } = {},
  ): Promise<MatterAnswerResult> {
    const { store } = await this._resolveWritableMatter(id, actor, options.allowedBotIds);
    const result = await store.answer(id, input, actor);
    if (!result.newlyCompleted || result.duplicate) {
      await this.afterMatterMutation(result.matter, "updated");
      return { matter: decorateMatter(result.matter), completed: result.completed };
    }
    const assignee = result.matter.assignee;
    let wakeTurnId: string | undefined;
    let wakeSkipped: MatterAnswerResult["wakeSkipped"];
    if (assignee.kind !== "bot") {
      wakeSkipped = "owner";
    } else {
      const def = await this.registry.get(assignee.botId);
      if (!def) wakeSkipped = "missing";
      else if (def.status === "retired") wakeSkipped = "retired";
      else if (def.status === "paused") wakeSkipped = "paused";
      else {
        try {
          const started = await this.startTurn(assignee.botId, buildWakeInput(result.matter), "matter-answer-" + randomUUID(), {
            forceNew: true,
            matterId: result.matter.id,
            matterTitle: result.matter.title,
            matterKind: "answer",
            displayInput: buildWakeDisplay(result.matter),
          });
          wakeTurnId = started.turnId;
          await store.link(id, { turnId: started.turnId }, { kind: "system", reason: "matter-answer" });
        } catch (error) {
          wakeSkipped = "paused";
          await store.comment(id, "已记录回答，但负责助理暂时无法启动：" + (error instanceof Error ? error.message : String(error)), {
            kind: "system",
            reason: "wake-failed",
          }, true).catch(() => undefined);
        }
      }
    }
    if (wakeSkipped) {
      // 没有唤醒时回到 planned，留在“在跟进”里等用户/恢复后的助理继续处理。
      const adjusted = await store
        .update(id, { status: "planned", force: true, reason: "answer-not-woken" }, { kind: "system", reason: "answer-not-woken" })
        .catch(() => result.matter);
      await this.afterMatterMutation(adjusted, "updated");
      return {
        matter: decorateMatter(adjusted),
        completed: true,
        wakeSkipped,
      };
    }
    const latest = (await store.get(id)) ?? result.matter;
    await this.afterMatterMutation(latest, "updated");
    return {
      matter: decorateMatter(latest),
      completed: true,
      ...(wakeTurnId ? { wakeTurnId } : {}),
    };
  },

  async afterMatterMutation(this: MatterCtx, matter: Matter, action: "created" | "updated" | "deleted"): Promise<void> {
    await this.refreshMatterPulse().catch(() => undefined);
    this.broadcastHost({
      type: "matter.changed",
      id: matter.id,
      action,
      botId: matter.ownerBotId,
      version: matter.version,
    });
  },

  /** 重算每个 Bot 的事项计数缓存，供同步的 botSummaries 使用。 */
  async refreshMatterPulse(this: MatterCtx): Promise<void> {
    const defs = await this.registry.list();
    // 确保所有已有 owner 的 scope 已加载（重启后计数缓存可立即恢复）。
    for (const { store } of await this.matterStoresAll()) void store;
    const byOwner = new Map<string, typeof defs>();
    for (const def of defs) {
      const key = matterScopeKey(def.ownerUserId);
      const list = byOwner.get(key) ?? [];
      list.push(def);
      byOwner.set(key, list);
    }
    this.matterPulse.clear();
    for (const [key, group] of byOwner) {
      const store = this.matterStores.get(key);
      if (!store) continue;
      const listed = await store.list({ includeBackground: true, includeClosed: true, limit: 200 });
      for (const def of group) {
        const pulse = matterPulseOfItems(listed.matters, def.id);
        if (pulse.needsYou > 0 || pulse.following > 0 || pulse.currentMatter) {
          this.matterPulse.set(def.id, pulse);
        }
      }
    }
  },

  matterPulseOf(this: MatterCtx, botId: string): MatterPulse {
    return this.matterPulse.get(botId) ?? defaultPulse();
  },

  digestSettingsView(this: MatterCtx, ownerKey = "owner"): DigestSettingsView {
    return this.digestSettingsStore.get(ownerKey);
  },

  async updateDigestSettings(
    this: MatterCtx,
    patch: Partial<DigestSettingsView>,
    ownerKey = "owner",
  ): Promise<DigestSettingsView> {
    return await this.digestSettingsStore.update(ownerKey, patch);
  },

  /** 简报调度用：所有有设置或有 Bot 的 owner 及其可见 Bot。 */
  async digestOwners(this: MatterCtx): Promise<Array<{ ownerKey: string; botIds: string[] }>> {
    const defs = await this.registry.list();
    const keys = new Set<string>(this.digestSettingsStore.ownerKeys());
    keys.add("owner");
    const byOwner = new Map<string, string[]>();
    for (const def of defs) {
      const ownerKey = def.ownerUserId?.trim() || "owner";
      keys.add(ownerKey);
      if (def.status === "active") {
        const list = byOwner.get(ownerKey) ?? [];
        list.push(def.id);
        byOwner.set(ownerKey, list);
      }
    }
    return [...keys].map((ownerKey) => ({ ownerKey, botIds: byOwner.get(ownerKey) ?? [] }));
  },

  digestState(this: MatterCtx, ownerKey = "owner"): DigestSettingsView & {
    lastSentDate?: string;
    digestCache?: { date: string; summary: string; generatedAt: number; narrative?: boolean };
  } {
    return this.digestSettingsStore.getState(ownerKey);
  },

  async markDigestSent(
    this: MatterCtx,
    ownerKey: string,
    date: string,
    summary: string,
    narrative = false,
  ): Promise<void> {
    await this.digestSettingsStore.markSent(ownerKey, date, summary, narrative);
  },

  async todayView(this: MatterCtx, allowedBotIds?: string[], ownerKey = "owner"): Promise<TodayView> {
    const now = Date.now();
    const allowed = allowedBotIds ? new Set(allowedBotIds) : undefined;
    const stores = await this.matterStoresAll();
    const allMatters: Matter[] = [];
    const seen = new Set<string>();
    for (const { store } of stores) {
      const listed = await store.list({ includeBackground: true, includeClosed: true, limit: 200, now });
      for (const item of listed.matters) {
        if (seen.has(item.id) || !visibleToAllowed(item, allowed)) continue;
        seen.add(item.id);
        allMatters.push(item);
      }
    }
    const needsYou: NeedsYouEntry[] = [];
    const names = await botNamesOf(this);
    const botName = (botId?: string): string | undefined => (botId ? names.get(botId) : undefined);
    for (const item of allMatters) {
      if (item.status !== "needs_you") continue;
      if (item.snoozedUntil !== undefined && item.snoozedUntil > now) continue;
      const lastEventBot = item.question?.askedBy?.kind === "bot" ? item.question.askedBy.botId : undefined;
      const botId = assigneeBotId(item) ?? lastEventBot ?? item.ownerBotId;
      needsYou.push({
        id: "matter:" + item.id,
        source: "matter",
        sourceId: item.id,
        botId,
        ...(botName(botId) ? { botName: botName(botId) } : {}),
        matterId: item.id,
        title: item.title,
        ...(item.description ? { summary: item.description.slice(0, 400) } : {}),
        createdAt: item.question?.askedAt ?? item.updatedAt,
        actions: [
          { id: "open", label: "查看详情", kind: "open", tone: "secondary" },
          { id: "snooze", label: "晚点再说", kind: "snooze", tone: "secondary" },
        ],
        ...(item.question ? { question: item.question } : {}),
      });
    }

    // L2/L3 待确认动作（动作门禁）：与工具审批同属“需要你确认才执行”。
    for (const request of this.actionRequestViews?.(allowedBotIds) ?? []) {
      needsYou.push({
        id: "action:" + request.id,
        source: "action",
        sourceId: request.id,
        botId: request.botId,
        ...(botName(request.botId) ? { botName: botName(request.botId) } : {}),
        ...(request.matterId ? { matterId: request.matterId } : {}),
        title: `确认执行：${request.displayTitle ?? request.preview ?? request.toolName}`,
        summary: `${request.riskLabel}${request.displayDetail ? ` · ${request.displayDetail}` : ""}`,
        risk: request.riskClass,
        createdAt: request.createdAt,
        expiresAt: request.expiresAt,
        actions: [
          { id: "approve", label: "确认执行", kind: "approve", tone: "primary" },
          { id: "deny", label: "先不执行", kind: "deny", tone: "secondary" },
        ],
      });
    }

    const approvals = this.pendingApprovalViews().filter((approval) => !allowed || allowed.has(approval.botId));
    for (const approval of approvals) {
      const isWorkflow = approval.source === "workflow";
      let humanSummary: string | undefined;
      if (isWorkflow) {
        humanSummary =
          summarizeWorkflowContext(approval.context ?? approval.input) ??
          "工作流已到人工确认步骤，确认后继续执行下一步。";
      } else {
        let parsedInput: unknown;
        try {
          parsedInput = approval.input ? JSON.parse(approval.input) : undefined;
        } catch {
          parsedInput = undefined;
        }
        const described = parsedInput !== undefined ? describeToolAction(approval.tool, parsedInput) : undefined;
        humanSummary =
          summarizeWorkflowContext(approval.context ?? approval.input) ??
          [described?.title, described?.detail].filter(Boolean).join(" · ") ??
          "确认后继续执行。";
      }
      needsYou.push({
        id: "approval:" + approval.id,
        source: isWorkflow ? "workflow_approval" : "approval",
        sourceId: approval.id,
        botId: approval.botId,
        ...(botName(approval.botId) ? { botName: botName(approval.botId) } : {}),
        title: approval.title || (isWorkflow ? "工作流等待你确认" : `需要确认执行：${describeToolAction(approval.tool, undefined).title}`),
        summary: humanSummary,
        risk: approval.risk,
        createdAt: approval.createdAt,
        ...(isWorkflow ? {} : { expiresAt: approval.createdAt + 120_000 }),
        actions: [
          { id: "approve", label: "同意", kind: "approve", tone: "primary" },
          { id: "deny", label: "拒绝", kind: "deny", tone: "secondary" },
        ],
      });
    }

    let factProposals: FactProposalView[] = [];
    try {
      factProposals = (await this.factProposalList({ status: "pending", limit: 50 })).proposals;
    } catch {
      factProposals = [];
    }
    for (const proposal of factProposals) {
      if (allowed && !allowed.has(proposal.targetBotId) && !allowed.has(proposal.proposerId)) continue;
      needsYou.push({
        id: "fact_proposal:" + proposal.id,
        source: "fact_proposal",
        sourceId: proposal.id,
        botId: proposal.targetBotId,
        ...(botName(proposal.targetBotId) ? { botName: botName(proposal.targetBotId) } : {}),
        title: `建议记住：${proposal.key}`,
        summary: proposal.value.slice(0, 400),
        createdAt: Date.parse(proposal.createdAt) || now,
        actions: [{ id: "open", label: "去审核", kind: "open", tone: "secondary" }],
      });
    }

    let vaultProposals: VaultProposalView[] = [];
    try {
      vaultProposals = (await this.vaultProposals()).proposals;
    } catch {
      vaultProposals = [];
    }
    for (const proposal of vaultProposals) {
      if (allowed && !allowed.has(proposal.botId)) continue;
      needsYou.push({
        id: "vault_proposal:" + proposal.id,
        source: "vault_proposal",
        sourceId: proposal.id,
        botId: proposal.botId,
        ...(botName(proposal.botId) ? { botName: botName(proposal.botId) } : {}),
        title: `保管库条目待确认：${proposal.title}`,
        summary: `${proposal.kind} · ${proposal.fields.length} 个字段`,
        createdAt: Date.parse(proposal.createdAt) || now,
        actions: [{ id: "open", label: "去确认", kind: "open", tone: "secondary" }],
      });
    }

    let profileProposals: ProfileProposalView[] = [];
    try {
      profileProposals = (await this.profileProposalViews?.(allowedBotIds)) ?? [];
    } catch {
      profileProposals = [];
    }
    for (const proposal of profileProposals) {
      needsYou.push({
        id: "profile_proposal:" + proposal.id,
        source: "profile_proposal",
        sourceId: proposal.id,
        botId: proposal.botId,
        ...(botName(proposal.botId) ? { botName: botName(proposal.botId) } : {}),
        title: `建议记住：${proposal.title}`,
        summary: `${proposal.content.slice(0, 300)}${proposal.reason ? `（${proposal.reason}）` : ""}`,
        createdAt: proposal.createdAt,
        actions: [
          { id: "accept", label: "记住", kind: "accept", tone: "primary" },
          { id: "decline", label: "忽略", kind: "dismiss", tone: "secondary" },
        ],
      });
    }

    let inbox: InboxView;
    try {
      inbox = await this.inboxView(allowedBotIds);
    } catch {
      inbox = { entries: [], unread: {}, unreadTotal: 0 };
    }
    for (const entry of inbox.entries) {
      if (entry.read) continue;
      if (entry.type !== "question" && entry.type !== "failure") continue;
      needsYou.push({
        id: "inbox:" + entry.id,
        source: "inbox",
        sourceId: entry.id,
        botId: entry.botId,
        ...(entry.botName ? { botName: entry.botName } : botName(entry.botId) ? { botName: botName(entry.botId) } : {}),
        title: entry.title,
        ...(entry.detail ? { summary: entry.detail.slice(0, 400) } : {}),
        createdAt: entry.createdAt,
        actions: [{ id: "open", label: "查看", kind: "open", tone: "secondary" }],
      });
    }
    needsYou.sort((a, b) => b.createdAt - a.createdAt);

    const following = allMatters
      .filter((item) => {
        if (item.visibility === "background") return false;
        if (item.status !== "planned" && item.status !== "working" && item.status !== "waiting") return false;
        if (item.snoozedUntil !== undefined && item.snoozedUntil > now) return false;
        return true;
      })
      .sort((a, b) => {
        const dueA = a.followUpAt !== undefined && a.followUpAt <= now ? 0 : 1;
        const dueB = b.followUpAt !== undefined && b.followUpAt <= now ? 0 : 1;
        return dueA - dueB || b.lastActivityAt - a.lastActivityAt;
      })
      .map((item) => decorateMatter(item, now));

    const suggestions: ProactiveSuggestionView[] = [];
    const allDefs = await this.registry.list();
    const activeDefs = allDefs.filter((def) => def.status === "active");
    const knownActive = new Set(activeDefs.map((def) => def.id));
    const suggestionBots = (
      allowedBotIds
        ? allowedBotIds
        : [...new Set([...this.states.keys(), ...activeDefs.map((def) => def.id)])]
    ).filter((botId) => knownActive.has(botId) || !allDefs.some((def) => def.id === botId));
    for (const botId of suggestionBots) {
      try {
        const view = await this.proactiveView(botId);
        for (const suggestion of view.suggestions) {
          if (suggestion.status === "pending") suggestions.push(suggestion);
        }
      } catch {
        // 某个 Bot 没有主动配置时忽略
      }
    }
    suggestions.sort((a, b) => b.updatedAt - a.updatedAt);
    const suggestionsTop = suggestions.slice(0, 30);

    const notifications = inbox.entries.slice(0, 40);
    const dayStart = startOfLocalDay(now);
    const completedToday = allMatters.filter((item) => item.closedAt !== undefined && item.closedAt >= dayStart && item.status === "done").length;
    const dueFollowUps = following.filter((item) => item.followUpAt !== undefined && item.followUpAt <= now).length;
    const waiting = following.filter((item) => item.status === "waiting").length;
    const todayDate = localDateKey(now);
    const baseSummary =
      `今天有 ${needsYou.length} 件事等你决定，${following.length} 件在跟进` +
      (dueFollowUps > 0 ? `，其中 ${dueFollowUps} 件该跟进了` : "") +
      (completedToday > 0 ? `；已完成 ${completedToday} 件` : "") + "。";
    const ownerDigestState = this.digestSettingsStore.getState(ownerKey);
    const cachedSummary =
      ownerDigestState.digestCache?.date === todayDate ? ownerDigestState.digestCache.summary : undefined;
    const digest: TodayDigest = {
      date: todayDate,
      generatedAt: now,
      needsYou: needsYou.length,
      dueFollowUps,
      following: following.length,
      completedToday,
      summary: cachedSummary || baseSummary,
    };

    return {
      generatedAt: now,
      digestSettings: this.digestSettingsView(ownerKey),
      counts: {
        needsYou: needsYou.length,
        following: following.length,
        waiting,
        suggestions: suggestionsTop.length,
        unreadNotices: inbox.unreadTotal,
      },
      needsYou,
      following,
      digest,
      suggestions: suggestionsTop,
      notifications,
    };
  },

  /** 给每个 Bot 注入事项工具（只对启用的工具做提示词引导；工具正常受 enabledTools 白名单约束）。 */
  buildMatterTools(this: MatterCtx, botId: string): Tool[] {
    const api = this as unknown as MatterCtx & typeof mattersApi;
    const actorOf = (ctx: { turnId?: string }): MatterActor => ({
      kind: "bot",
      botId,
      ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
    });
    const parseAssignee = (raw: unknown): MatterAssignee | undefined => {
      if (raw === "owner") return { kind: "owner" };
      if (typeof raw === "string" && raw.trim()) return { kind: "bot", botId: raw.trim() };
      if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "owner") return { kind: "owner" };
      if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "bot") {
        const id = String((raw as { botId?: unknown }).botId ?? "").trim();
        return id ? { kind: "bot", botId: id } : undefined;
      }
      return undefined;
    };
    return [
      {
        name: "matter_create",
        description:
          "创建一条“事项/待跟进”，用于跨多轮、需要等结果、需要用户决定或答应过用户要跟进的事。普通问答和瞬间能完成的小事不要建事项；同一件事只建一条并复用。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "一句话说清这件事，≤200 字" },
            description: { type: "string", description: "背景/范围（可选）" },
            doneMeans: { type: "string", description: "要办成什么样（用户可感知的完成标准）" },
            assignee: {
              type: "string",
              description: "负责这件事的助理 id；填 owner 表示交给用户自己处理；默认是本 Bot",
            },
            followUpAt: { type: "string", description: "下次跟进时间，ISO 时间或 YYYY-MM-DD HH:mm（可选）" },
            visible: { type: "boolean", description: "是否出现在用户的“在跟进”列表，默认 true" },
          },
          required: ["title"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const title = typeof input.title === "string" ? input.title.trim() : "";
            if (!title) return toolFail(new Error("title 不能为空"));
            const assignee = parseAssignee(input.assignee) ?? { kind: "bot", botId };
            const followUpAt = parseTimeInput(input.followUpAt);
            const item = await api.matterCreate(
              actorOf(ctx),
              {
                title,
                ownerBotId: botId,
                assignee,
                origin: botId === "main" || api.isPrimaryBot(botId) ? "assistant" : "specialist",
                visibility: input.visible === false ? "background" : "listed",
                ...(typeof input.description === "string" ? { description: input.description } : {}),
                ...(typeof input.doneMeans === "string" ? { doneMeans: input.doneMeans } : {}),
                ...(followUpAt !== undefined ? { followUpAt } : {}),
              },
              { fallbackBotId: botId },
            );
            return ok(JSON.stringify({ ok: true, matter: item }));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
      {
        name: "matter_list",
        description: "列出本 Bot 可见的事项/待跟进，按需要你决定、等待、最近活动排序。用于回答“那件事怎么样了”或接手前查上下文。",
        risk: "read",
        idempotent: true,
        parallelSafe: true,
        inputSchema: {
          type: "object",
          properties: {
            status: { type: "string", enum: [...MATTER_STATUSES] },
            includeClosed: { type: "boolean" },
            includeBackground: { type: "boolean" },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const status = typeof input.status === "string" && (MATTER_STATUSES as readonly string[]).includes(input.status)
              ? [input.status as MatterStatus]
              : undefined;
            const listed = await api.matterList({
              botId,
              ...(status ? { statuses: status } : {}),
              includeClosed: input.includeClosed === true,
              includeBackground: input.includeBackground === true,
              limit: typeof input.limit === "number" ? Math.max(1, Math.min(50, Math.floor(input.limit))) : 20,
            });
            return ok(JSON.stringify(listed));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
      {
        name: "matter_get",
        description: "读取一条事项的详情、问题、最近事件与链接。",
        risk: "read",
        idempotent: true,
        parallelSafe: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "事项 id" } },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const id = typeof input.id === "string" ? input.id.trim() : "";
            if (!id) return toolFail(new Error("id 不能为空"));
            const detail = await api.matterDetail(id, undefined, botId);
            return ok(JSON.stringify(detail));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
      {
        name: "matter_update",
        description:
          "更新事项：改标题/说明/完成标准、推进状态、填写等待原因、设置下次跟进、改负责人或先放下。状态：planned/working/waiting/needs_you/done/canceled；进入 waiting 必须填 waitReason；进入 needs_you 请用 matter_ask；有关联工作在进行时不要强行 done。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            doneMeans: { type: "string" },
            status: { type: "string", enum: [...MATTER_STATUSES] },
            waitReason: { type: "string", description: "status=waiting 时必填：在等什么/等谁" },
            followUpAt: { type: "string", description: "下次跟进时间；传 null 清除" },
            assignee: { type: "string", description: "新的负责助理 id，或 owner" },
            snoozeUntil: { type: "string", description: "休眠到什么时候；传 null 取消休眠" },
            expectedVersion: { type: "number" },
            force: { type: "boolean", description: "强制撤回未答问题或关闭仍有在途工作的事项，需说明 reason" },
            reason: { type: "string" },
          },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const id = typeof input.id === "string" ? input.id.trim() : "";
            if (!id) return toolFail(new Error("id 不能为空"));
            const patch: MatterPatchInput = {};
            if (typeof input.title === "string") patch.title = input.title;
            if (typeof input.description === "string") patch.description = input.description;
            if (typeof input.doneMeans === "string") patch.doneMeans = input.doneMeans;
            if (typeof input.status === "string" && (MATTER_STATUSES as readonly string[]).includes(input.status)) {
              patch.status = input.status as MatterStatus;
            }
            if (typeof input.waitReason === "string") patch.waitReason = input.waitReason;
            if (typeof input.reason === "string") patch.reason = input.reason;
            if (input.force === true) patch.force = true;
            if (typeof input.expectedVersion === "number") patch.expectedVersion = input.expectedVersion;
            if (input.followUpAt !== undefined) {
              if (input.followUpAt === null) patch.followUpAt = null;
              else {
                const ts = parseTimeInput(input.followUpAt);
                if (ts === undefined) throw new Error("followUpAt 时间无法解析");
                patch.followUpAt = ts;
              }
            }
            if (input.snoozeUntil !== undefined) {
              if (input.snoozeUntil === null) patch.snoozedUntil = null;
              else {
                const ts = parseTimeInput(input.snoozeUntil);
                if (ts === undefined) throw new Error("snoozeUntil 时间无法解析");
                patch.snoozedUntil = ts;
              }
            }
            if (input.assignee !== undefined) {
              const assignee = parseAssignee(input.assignee);
              if (!assignee) throw new Error("assignee 无效");
              patch.assignee = assignee;
            }
            const updated = await api.matterUpdate(actorOf(ctx), id, patch);
            return ok(JSON.stringify({ ok: true, matter: updated }));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
      {
        name: "matter_comment",
        description: "在事项时间线追加一条说明/进展/委派结果摘要。评论不会唤醒别人；需要用户决定请用 matter_ask。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" }, text: { type: "string" } },
          required: ["id", "text"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const id = typeof input.id === "string" ? input.id.trim() : "";
            const text = typeof input.text === "string" ? input.text : "";
            if (!id || !text.trim()) return toolFail(new Error("id 和 text 不能为空"));
            const updated = await api.matterComment(actorOf(ctx), id, text, { untrusted: true });
            return ok(JSON.stringify({ ok: true, matter: updated }));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
      {
        name: "matter_ask",
        description:
          "就一条事项向用户提出需要拍板的问题（可带选项和推荐项），事项进入“等你决定”。调用后应结束本轮，用一句话告诉用户在“今天”里回答；不要等待或轮询，用户的回答会以新回合唤醒负责助理。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            context: { type: "string", description: "给用户的一两句背景" },
            questions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  prompt: { type: "string" },
                  options: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        label: { type: "string" },
                        detail: { type: "string" },
                        recommended: { type: "boolean" },
                      },
                      required: ["label"],
                      additionalProperties: false,
                    },
                  },
                  multi: { type: "boolean" },
                },
                required: ["prompt"],
                additionalProperties: false,
              },
            },
          },
          required: ["id", "questions"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const id = typeof input.id === "string" ? input.id.trim() : "";
            if (!id) return toolFail(new Error("id 不能为空"));
            const updated = await api.matterAsk(actorOf(ctx), id, safeQuestionInput(input));
            return ok(JSON.stringify({ ok: true, matter: updated, note: "问题已进入“等你决定”；请用一句话收尾，不要等待。" }));
          } catch (error) {
            return toolFail(error);
          }
        },
      },
    ];
  },
};

export type MattersApi = {
  [K in keyof typeof mattersApi]: (...args: Parameters<(typeof mattersApi)[K]>) => ReturnType<(typeof mattersApi)[K]>;
};

export type { MatterEvent };
