import type { AgentRuntime, RunEvent } from "@hl/agent-core";
import type { ReasoningEffort } from "@hl/ai";
import type { SkillRegistry } from "@hl/harness";
import type {
  ConversationMeta,
  ConversationSnapshot,
  ContextUsageView,
  HostEvent,
  ServerEvent,
  TurnFileView,
  TurnView,
  WorkspaceEnvironment,
} from "@hl/protocol";
import { normalizePlan, parseToolData, summarizePlanArgs } from "@hl/protocol";
import type { BotRegistry } from "../bots.ts";
import { HttpError } from "./errors.ts";
import { BotSettingsStore, type BotSettings } from "../settings.ts";
import type { ModelEntry } from "../settings.ts";
import { FactStore, type FactRecord } from "../facts.ts";
import type { MemoryStore } from "../memory.ts";
import type { SessionStateStore } from "../session-state.ts";
import {
  ConversationStore,
  trimConversationTurns,
  type ConversationRecord,
} from "../store.ts";
import type { ConversationState, RuntimeOptions } from "../manager.ts";

const MAX_RING = 2000;

/** 会真正写工作区文件的工具；是否有资格算产物还要看用户是否点名或是否生成了下载链接 */
const WRITE_TOOL_NAMES = new Set(["write", "edit", "image_generate"]);

/** Bot 主动交付文件时才调用的工具：调用即视为本轮产物 */
const DELIVERY_TOOL_NAME = "workspace_file_link";

function normalizeArtifactPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 用户在本轮输入里点名了该文件（全路径或文件名） */
function requestedByUser(rel: string, text: string): boolean {
  if (!text.trim()) return false;
  const haystack = text.replace(/\\/g, "/").toLowerCase();
  const target = rel.toLowerCase();
  if (haystack.includes(target)) return true;
  const name = target.split("/").pop() ?? "";
  return name.length >= 3 && haystack.includes(name);
}

/**
 * 产物只收用户明确要的东西：
 * - workspace_file_link 成功生成链接，说明 Bot 在把它当交付物；
 * - 用户在本轮输入里点名了该文件。
 * 为了完成任务顺手写的脚本、配置、中间文件不算产物。
 */
function isExplicitArtifact(toolName: string, rel: string, userText: string): boolean {
  if (toolName === DELIVERY_TOOL_NAME) return true;
  return WRITE_TOOL_NAMES.has(toolName) && requestedByUser(rel, userText);
}

export interface ConversationCtx {
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  store: ConversationStore;
  turnRetention: number;
  defaults: {
    workspace: string;
    workspaceEnv: WorkspaceEnvironment;
    maxSteps: number;
    maxToolCalls: number;
  };
  model: string;
  maxContextChars: number;
  memory: MemoryStore;
  memoryCache: Map<string, string>;
  sessionState: SessionStateStore;
  facts: FactStore;
  runtimeFingerprints: Map<string, string>;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
  loadIdentity(botId: string): Promise<void>;
  prepareBotSkillRegistry(profile: BotSettings, env: WorkspaceEnvironment): Promise<SkillRegistry>;
  reasoningEffortFor(settings: BotSettings): ReasoningEffort | undefined;
  enabledSkillsFor(profile: BotSettings, env?: WorkspaceEnvironment, botId?: string): string[];
  enabledMcpServersFor(profile: BotSettings): string[];
  enabledMcpToolsFor(profile: BotSettings): string[];
  enabledConnectorsFor(profile: BotSettings): string[];
  codeAgentCapabilitiesFor(
    profile: BotSettings,
    env: WorkspaceEnvironment,
  ): RuntimeOptions["codeAgentCapabilities"];
  createRuntime(options: RuntimeOptions): AgentRuntime;
  runtimeFingerprint(options: RuntimeOptions): string;
  refreshRuntimeContext(state: ConversationState, query?: string, extraSections?: string[]): void;
  activeTurnOf(state: ConversationState): TurnView | null;
  activeTurnsOf(state: ConversationState): TurnView[];
  metaOf(state: ConversationState): ConversationMeta;
  contextUsageOf(state: ConversationState): ContextUsageView;
  broadcastHost(event: HostEvent): void;
}

const stateLoads = new WeakMap<ConversationCtx, Map<string, Promise<ConversationState>>>();

/** 同一 Bot 同时只有一次冷加载。并行的快照读取和委派回填必须拿到同一个状态对象。 */
export function ensureState(ctx: ConversationCtx, botId: string): Promise<ConversationState> {
  const existing = ctx.states.get(botId);
  if (existing) return Promise.resolve(existing);
  let loads = stateLoads.get(ctx);
  if (!loads) {
    loads = new Map();
    stateLoads.set(ctx, loads);
  }
  const pending = loads.get(botId);
  if (pending) return pending;
  const task = loadConversationState(ctx, botId).finally(() => {
    if (loads.get(botId) === task) loads.delete(botId);
  });
  loads.set(botId, task);
  return task;
}

async function loadConversationState(ctx: ConversationCtx, botId: string): Promise<ConversationState> {
    const definition = await ctx.registry.get(botId);
    if (!definition || definition.status === "retired") {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const existing = ctx.states.get(botId);
    if (existing) return existing;

    let record = await ctx.store.read(botId);
    if (!record) {
      record = createRecord(botId);
      await ctx.store.save(record);
    }
    let changed = false;
    // 旧版本可能留下超大的 turns：首次加载就收缩，后续启动才更快
    if (trimConversationTurns(record, ctx.turnRetention)) changed = true;
    for (const turn of record.turns) {
      if (turn.status !== "running") continue;
      turn.status = "interrupted";
      turn.endedAt = Date.now();
      turn.retryable = true;
      // 排队标记随进程丢失，不能再让客户端显示“排队中”等待一个不存在的队列
      delete turn.queued;
      if (turn.assistant) turn.assistant.deliveryStatus = "failed";
      const mapping = record.clientTurns[turn.clientTurnId];
      if (mapping) mapping.status = "interrupted";
      changed = true;
      void ctx.store
        .appendLog(botId, { type: "turn.end", at: Date.now(), turn })
        .catch(() => undefined);
    }
    if (record.status === "running") {
      record.status = "idle";
      changed = true;
    }
    if (changed) await ctx.store.save(record);

    const botSettings = new BotSettingsStore(ctx.store.root, botId);
    const profile = await botSettings.load({
      schemaVersion: 1,
      name: definition.name,
      workspace: ctx.defaults.workspace,
      workspaceEnv: ctx.defaults.workspaceEnv,
      model: ctx.model,
      maxSteps: ctx.defaults.maxSteps,
      maxToolCalls: ctx.defaults.maxToolCalls,
      contextChars: ctx.maxContextChars,
      reasoningEffort: "auto",
      autoOpenRemoteDesktop: false,
    });
    await ctx.loadIdentity(botId);
    await ctx.memory.ensure(botId).catch(() => undefined);
    ctx.memoryCache.set(botId, await ctx.registry.readMemory(botId));
    const sessionState = await ctx.sessionState.read(botId).catch(() => null);
    const facts = await ctx.facts.active(botId).catch(() => [] as FactRecord[]);
    const botEnv = profile.workspaceEnv ?? "windows";
    const skillRegistry = await ctx.prepareBotSkillRegistry(profile, botEnv);
    const runtimeOptions: RuntimeOptions = {
      botId,
      workspace: profile.workspace,
      model: profile.model,
      maxSteps: profile.maxSteps,
      maxToolCalls: profile.maxToolCalls,
      enabledTools: profile.enabledTools,
      reasoningEffort: ctx.reasoningEffortFor(profile),
      contextChars: profile.contextChars,
      enabledSkills: ctx.enabledSkillsFor(profile, botEnv, botId),
      enabledMcpServers: ctx.enabledMcpServersFor(profile),
      enabledMcpTools: ctx.enabledMcpToolsFor(profile),
      enabledConnectors: ctx.enabledConnectorsFor(profile),
      codeAgent: profile.codeAgent,
      codeAgentCapabilities: ctx.codeAgentCapabilitiesFor(profile, botEnv),
      workspaceEnv: profile.workspaceEnv,
      workspaceConnectionId: profile.workspaceConnectionId,
      skillRegistry,
    };
    const runtime = ctx.createRuntime(runtimeOptions);
    ctx.runtimeFingerprints.set(botId, ctx.runtimeFingerprint(runtimeOptions));
    runtime.restoreMessages(record.messages);
    const state: ConversationState = {
      record,
      group: definition.group,
      status: definition.status,
      profile,
      botSettings,
      runtime,
      activeController: null,
      activeTurnId: null,
      activeRun: null,
      seq: 0,
      ring: [],
      subscribers: new Set(),
      saveTimer: null,
      saveChain: Promise.resolve(),
      sessionState,
      facts,
      consolidationTimer: null,
      consolidation: null,
      consolidationController: null,
      consolidationPending: false,
      learningPhases: new Map(),
      pendingSteer: [],
      steerTurns: new Map(),
      queuedTurns: [],
      queuedLaunching: false,
      recallByTurn: new Map(),
      rulesByTurn: new Map(),
      preferencesByTurn: new Map(),
    };
    ctx.states.set(botId, state);
    ctx.refreshRuntimeContext(state);
    return state;
  }

export function createRecord(botId: string): ConversationRecord {
    const now = new Date().toISOString();
    return {
      schemaVersion: 1,
      botId,
      createdAt: now,
      updatedAt: now,
      status: "idle",
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [],
      turns: [],
      clientTurns: {},
    };
  }

/** 同一 Bot 当前可见的任务块：真正执行的 + 排队的；@ 委托影子 Turn 不算 */
export function activeTurnsOf(state: ConversationState): TurnView[] {
  return state.record.turns
    .filter((turn) => turn.status === "running" && !turn.forwardedTo && !turn.silent)
    .sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * 快照里不携带 thinking：它是历史体积的主要来源，而执行详情默认不展示。
 * 详情弹窗打开时走 /turns/:id/thinking 按需读取。
 */
function withoutThinking(turn: TurnView | null): TurnView | null {
  if (!turn?.assistant?.thinking) return turn;
  return { ...turn, assistant: { ...turn.assistant, thinking: undefined } };
}

export async function snapshot(ctx: ConversationCtx, botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> {
    const state = await ensureState(ctx, botId);
    // 运行中的 @ 委托影子 Turn 不是来源 Bot 的 activeTurn，但要留在 turns 里显示“处理中”卡片。
    // 静默 Turn（如开启静默运行的定时任务）完全不进入对话，只保留在运行记录里。
    const visible = state.record.turns.filter(
      (turn) =>
        !turn.silent &&
        (turn.status !== "running" || Boolean(turn.forwardedTo)),
    );
    let end = visible.length;
    if (before) {
      const index = visible.findIndex((turn) => turn.id === before);
      // 游标已不在保留窗口：更早历史由 /history 提供，这里返回空页避免重复最新页
      end = index >= 0 ? index : 0;
    }
    const size = Math.max(1, Math.min(limit, 200));
    const start = Math.max(0, end - size);
    const turns = visible.slice(start, end).map((turn) => withoutThinking(turn)!);
    const activeTurn = withoutThinking(ctx.activeTurnOf(state));
    return {
      conversation: ctx.metaOf(state),
      turns,
      activeTurn,
      activeTurns: ctx.activeTurnsOf(state).map((turn) => withoutThinking(turn)!),
      lastSeq: state.seq,
      epoch: ctx.epoch,
      // 只表示保留窗口内还有更早；完整历史请走 /history
      hasMore: start > 0,
      nextBefore: start > 0 ? turns[0]?.id : undefined,
      contextUsage: ctx.contextUsageOf(state),
    };
  }

  /** 新建对话：归档旧对话并清空当前上下文；进行中的 Turn 不允许重置。 */
export async function resetConversation(ctx: ConversationCtx, botId: string, archive = true): Promise<ConversationSnapshot> {
    const state = await ensureState(ctx, botId);
    if (state.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_RUNNING", "conversation has a running turn");
    }
    if (archive) await ctx.store.archive(botId);
    const now = new Date().toISOString();
    state.record = {
      schemaVersion: 1,
      botId,
      createdAt: now,
      updatedAt: now,
      status: "idle",
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [],
      turns: [],
      clientTurns: {},
    };
    state.seq += 1;
    state.ring = [];
    state.activeTurnId = null;
    state.activeController = null;
    state.pendingSteer = [];
    state.sessionState = null;
    state.recallByTurn.clear();
    state.rulesByTurn.clear();
    state.preferencesByTurn.clear();
    state.record.summary = undefined;
    state.runtime.reset();
    await saveNow(ctx, state);
    ctx.broadcastHost({ type: "bot.changed", id: botId, action: "conversation.reset" });
    return snapshot(ctx, botId);
  }

export async function subscribe(ctx: ConversationCtx, 
    botId: string,
    after: number | undefined,
    send: (event: ServerEvent) => void,
  ): Promise<() => void> {
    const state = await ensureState(ctx, botId);
    send({
      type: "conversation",
      conversation: ctx.metaOf(state),
      activeTurn: ctx.activeTurnOf(state),
      activeTurns: ctx.activeTurnsOf(state),
      lastSeq: state.seq,
      epoch: ctx.epoch,
    });
    if (after !== undefined && Number.isFinite(after)) {
      for (const event of state.ring) {
        if (eventSeq(event) > after) send(event);
      }
    }
    state.subscribers.add(send);
    return () => {
      state.subscribers.delete(send);
    };
  }

export function applyEvent(ctx: ConversationCtx, state: ConversationState, turn: TurnView, event: RunEvent): void {
    if (event.type === "step") {
      turn.steps = (turn.steps ?? 0) + 1;
    } else if (event.type === "text" && turn.assistant) {
      turn.assistant.content += event.delta;
    } else if (event.type === "thinking" && turn.assistant) {
      turn.assistant.thinking = (turn.assistant.thinking ?? "") + event.delta;
    } else if (event.type === "tool_call") {
      turn.tools.push({
        callId: event.call.id,
        name: event.call.name,
        state: "running",
        summary: summarizeTool(event.call.name, event.call.arguments),
      });
    } else if (event.type === "tool_result") {
      const tool = turn.tools.find((entry) => entry.callId === event.call.id);
      if (tool) {
        tool.state = event.result.ok ? "done" : "error";
        tool.preview = preview(event.result.content);
        tool.errorCode = event.result.error?.code;
        tool.data = event.result.ok ? parseToolData(event.result.content) : undefined;
        const loadedSkill = event.result.meta?.skill;
        if (typeof loadedSkill === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(loadedSkill)) {
          tool.skill = loadedSkill;
        }
        // update_plan 写入的计划快照：整体覆盖，界面据此展示分步进度
        const plan = normalizePlan(event.result.meta?.plan);
        if (plan) turn.plan = plan;
      }
      // 执行手会返回本轮改动的文件列表；只对委托产生的 Turn 记录，
      // 委托回填时可直接给下载链接，不依赖目标 Bot 是否主动调用 workspace_file_link。
      const changed = event.result.meta?.filesChanged;
      if (turn.forwardedBy && Array.isArray(changed)) {
        turn.files = mergeTurnFiles(
          turn.files,
          changed.filter((item): item is string => typeof item === "string"),
          turn.botId,
        );
      }
      // 只有「明确交付」的文件才算产物：本轮生了下载链接，或用户点名要它。
      // read 的 meta.path 只是读取；write 出来的中间脚本如果不交付也不展示。
      const produced = event.result.meta?.path;
      if (event.result.ok && typeof produced === "string" && produced.trim()) {
        const rel = normalizeArtifactPath(produced);
        if (isExplicitArtifact(event.call.name, rel, turn.user.content)) {
          turn.files = mergeTurnFiles(turn.files, [rel], turn.botId);
          const size = event.result.meta?.size ?? event.result.meta?.bytes;
          if (typeof size === "number" && Number.isFinite(size)) {
            const entry = turn.files?.find((file) => file.path === rel);
            if (entry) entry.size = size;
          }
        }
      }
    }
    scheduleSave(ctx, state);
    broadcast(ctx, state, (seq) => ({ type: "run", turnId: turn.id, event, seq }));
    if (event.type === "tool_call" || event.type === "tool_result") {
      // 侧栏所有 Bot 都要在「思考」和「跑工具」之间切换，不能只靠当前对话的 SSE。
      ctx.broadcastHost({ type: "bot.changed", id: turn.botId, action: "phase" });
    }
  }

export function broadcast(ctx: ConversationCtx, state: ConversationState, make: (seq: number) => ServerEvent): void {
    const seq = ++state.seq;
    const event = make(seq);
    state.ring.push(event);
    if (state.ring.length > MAX_RING) state.ring.shift();
    for (const subscriber of [...state.subscribers]) {
      try {
        subscriber(event);
      } catch {
        state.subscribers.delete(subscriber);
      }
    }
  }

export function scheduleSave(ctx: ConversationCtx, state: ConversationState): void {
    if (state.saveTimer) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void saveNow(ctx, state);
    }, 1000);
    state.saveTimer.unref?.();
  }

export function saveNow(ctx: ConversationCtx, state: ConversationState): Promise<void> {
    // 这个对象已经不在内存表里（被重新加载替换）时，不能再把旧快照写回去。
    const current = ctx.states.get(state.record.botId);
    if (current && current !== state) return current.saveChain;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    // 热数据只留最近窗口，避免流式期间反复重写全量 turns
    trimConversationTurns(state.record, ctx.turnRetention);
    state.saveChain = state.saveChain
      .then(() => ctx.store.save(state.record))
      .catch((error) => {
        ctx.logger?.({
          event: "web.store.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return state.saveChain;
  }
function eventSeq(event: ServerEvent): number {
  return "seq" in event ? event.seq : 0;
}

function summarizeTool(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      // 保留命令原始换行与完整内容（前端按代码块渲染）
      return parsed.command.trim().slice(0, 800);
    }
    const planSummary = summarizePlanArgs(name, args);
    if (planSummary !== undefined) return planSummary;
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).slice(0, 300);
    }
  } catch {
    return args.slice(0, 120);
  }
  return "";
}

function preview(content: string): string {
  const lines = content.trim().split("\n");
  return lines.slice(0, 12).join("\n").slice(0, 4000);
}

export function workspaceFileUrl(botId: string, rel: string): string {
  return (
    "/api/bots/" +
    encodeURIComponent(botId) +
    "/workspace/file?path=" +
    encodeURIComponent(rel.replace(/\\/g, "/"))
  );
}

/** 把执行手报告的改动文件合并进 Turn（同一路径只保留一次） */
function mergeTurnFiles(
  existing: TurnFileView[] | undefined,
  paths: string[],
  botId: string,
): TurnFileView[] {
  const files = existing ? [...existing] : [];
  const seen = new Set(files.map((file) => file.path));
  for (const raw of paths) {
    const rel = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    files.push({
      name: rel.split("/").pop() || rel,
      path: rel,
      url: workspaceFileUrl(botId, rel),
    });
  }
  return files.slice(0, 12);
}
