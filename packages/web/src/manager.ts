import { randomUUID } from "node:crypto";
import type { Message, Provider } from "@hl/ai";
import type { AgentRuntime, RunEvent } from "@hl/agent-core";
import { createHarness } from "@hl/harness";
import type { AppConfig } from "@hl/harness";
import type {
  BotDetail,
  BotSummary,
  ConversationMeta,
  ConversationSnapshot,
  ServerEvent,
  SettingsView,
  StartTurnResult,
  TurnView,
  WebMeta,
} from "./protocol.ts";
import { messagesChars, planCompaction, summarizeHistory } from "./compact.ts";
import {
  normalizeModel,
  resolveWorkspace,
  SettingsStore,
  type WebSettings,
} from "./settings.ts";
import { ConversationStore, type ConversationRecord } from "./store.ts";

const DEFAULT_BOT_ID = "main";
const MAX_RING = 2000;
const MAX_INPUT = 32_000;
const MAX_CLIENT_TURN_ID = 120;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable?: boolean;

  constructor(status: number, code: string, message: string, retryable?: boolean) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

interface ManagerOptions {
  config: AppConfig;
  provider: Provider;
  allowBash: boolean;
  store: ConversationStore;
  settings: SettingsStore;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
}

interface ConversationState {
  record: ConversationRecord;
  runtime: AgentRuntime;
  activeController: AbortController | null;
  activeTurnId: string | null;
  activeRun: Promise<void> | null;
  seq: number;
  ring: ServerEvent[];
  subscribers: Set<(event: ServerEvent) => void>;
  saveTimer: NodeJS.Timeout | null;
  saveChain: Promise<void>;
}

export class BotManager {
  private readonly config: AppConfig;
  private readonly provider: Provider;
  private readonly allowBash: boolean;
  private readonly store: ConversationStore;
  private readonly settings: SettingsStore;
  private readonly epoch: string;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly states = new Map<string, ConversationState>();
  private readonly metaHarness: ReturnType<typeof createHarness>;
  private readonly maxContextChars: number;
  private readonly compactAt: number;
  private readonly keepChars: number;
  private model: string;
  private workspace: string;

  constructor(options: ManagerOptions) {
    this.config = options.config;
    this.provider = options.provider;
    this.allowBash = options.allowBash;
    this.store = options.store;
    this.settings = options.settings;
    this.epoch = options.epoch;
    this.logger = options.logger;
    this.model = options.config.model;
    this.workspace = options.config.workspace;
    this.maxContextChars = options.config.maxContextChars ?? 200_000;
    this.compactAt = Math.floor(this.maxContextChars * 0.7);
    this.keepChars = Math.floor(this.maxContextChars * 0.35);
    this.metaHarness = createHarness({
      config: this.config,
      provider: this.provider,
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger,
    });
  }

  async init(): Promise<void> {
    const saved = await this.settings.load(this.config.model, this.config.workspace);
    this.model = normalizeModel(saved.model, this.config.model);
    this.workspace = saved.workspace;
    this.metaHarness.runtime.setModel(this.model);
    await this.ensureState(DEFAULT_BOT_ID);
  }

  private createRuntime(botId: string): AgentRuntime {
    const harness = createHarness({
      config: { ...this.config, workspace: this.workspace },
      provider: this.provider,
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger
        ? (event) => this.logger?.({ ...event, botId })
        : undefined,
    });
    harness.runtime.setModel(this.model);
    return harness.runtime;
  }

  /** 每个 Bot 只有一条持续线程；没有 session id，也没有多会话 */
  private async ensureState(botId: string): Promise<ConversationState> {
    if (botId !== DEFAULT_BOT_ID) {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const existing = this.states.get(botId);
    if (existing) return existing;

    let record = await this.store.read(botId);
    if (!record) {
      record = this.createRecord(botId);
      await this.store.save(record);
    }
    let changed = false;
    for (const turn of record.turns) {
      if (turn.status !== "running") continue;
      turn.status = "interrupted";
      turn.endedAt = Date.now();
      turn.retryable = true;
      if (turn.assistant) turn.assistant.deliveryStatus = "failed";
      const mapping = record.clientTurns[turn.clientTurnId];
      if (mapping) mapping.status = "interrupted";
      changed = true;
      void this.store
        .appendLog(botId, { type: "turn.end", at: Date.now(), turn })
        .catch(() => undefined);
    }
    if (record.status === "running") {
      record.status = "idle";
      changed = true;
    }
    if (changed) await this.store.save(record);

    const runtime = this.createRuntime(botId);
    runtime.restoreMessages(record.messages);
    runtime.setContextSummary(record.summary);
    const state: ConversationState = {
      record,
      runtime,
      activeController: null,
      activeTurnId: null,
      activeRun: null,
      seq: 0,
      ring: [],
      subscribers: new Set(),
      saveTimer: null,
      saveChain: Promise.resolve(),
    };
    this.states.set(botId, state);
    return state;
  }

  private createRecord(botId: string): ConversationRecord {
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

  private metaOf(state: ConversationState): ConversationMeta {
    return {
      botId: state.record.botId,
      status: state.record.status,
      createdAt: state.record.createdAt,
      updatedAt: state.record.updatedAt,
      usage: state.record.usage,
    };
  }

  botSummary(): BotSummary {
    const state = this.states.get(DEFAULT_BOT_ID);
    const active = state?.record.turns.find((turn) => turn.status === "running");
    return {
      id: DEFAULT_BOT_ID,
      name: "hl",
      alias: "main",
      kind: "main",
      roleId: "principal",
      purpose: "Personal assistant",
      status: "active",
      runtime: active ? "running" : "sleeping",
      unread: 0,
      currentActivity: active
        ? { kind: "turn", id: active.id, title: active.user.content.slice(0, 80) }
        : undefined,
      lastActiveAt: state?.record.updatedAt ?? new Date().toISOString(),
    };
  }

  botDetail(): BotDetail {
    return {
      ...this.botSummary(),
      model: this.model,
      workspace: this.workspace,
      configPath: this.config.configPath,
      trust: "owner",
      tools: this.metaHarness.registry.list().map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: tool.description,
      })),
    };
  }

  meta(): WebMeta {
    return {
      apiVersion: 1,
      model: this.model,
      host: {
        id: "local",
        name: "hl",
        version: "0.0.0",
        os: process.platform,
      },
      tools: this.metaHarness.registry.list().map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: tool.description,
      })),
    };
  }

  settingsView(): SettingsView {
    return {
      model: this.model,
      provider: this.provider.id,
      workspace: this.workspace,
      maxSteps: this.config.maxSteps,
      maxToolCalls: this.config.maxToolCalls,
      context: "auto-summary",
    };
  }

  async updateSettings(input: { model?: unknown; workspace?: unknown }): Promise<SettingsView> {
    let nextModel = this.model;
    if (input.model !== undefined) {
      if (
        typeof input.model !== "string" ||
        !input.model.trim() ||
        input.model.trim().length > 120
      ) {
        throw new HttpError(422, "INVALID_INPUT", "model must be a non-empty string");
      }
      nextModel = input.model.trim();
    }

    let nextWorkspace = this.workspace;
    if (input.workspace !== undefined) {
      try {
        nextWorkspace = await resolveWorkspace(input.workspace);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_WORKSPACE",
          error instanceof Error ? error.message : "invalid workspace",
        );
      }
    }

    const workspaceChanged = nextWorkspace !== this.workspace;
    if (workspaceChanged && this.findActiveTurn()) {
      throw new HttpError(409, "TURN_BUSY", "cannot change workspace while a turn is running");
    }

    this.model = nextModel;
    this.workspace = nextWorkspace;
    this.metaHarness.runtime.setModel(this.model);
    for (const [botId, state] of this.states) {
      if (workspaceChanged) {
        const messages = state.record.messages;
        const summary = state.record.summary;
        state.runtime = this.createRuntime(botId);
        state.runtime.restoreMessages(messages);
        state.runtime.setContextSummary(summary);
      } else {
        state.runtime.setModel(this.model);
      }
    }

    const settings: WebSettings = {
      schemaVersion: 1,
      model: this.model,
      workspace: this.workspace,
    };
    await this.settings.save(settings);
    return this.settingsView();
  }

  async snapshot(botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> {
    const state = await this.ensureState(botId);
    const completed = state.record.turns.filter((turn) => turn.status !== "running");
    let end = completed.length;
    if (before) {
      const index = completed.findIndex((turn) => turn.id === before);
      if (index >= 0) end = index;
    }
    const size = Math.max(1, Math.min(limit, 200));
    const start = Math.max(0, end - size);
    const turns = completed.slice(start, end);
    const activeTurn = state.record.turns.find((turn) => turn.status === "running") ?? null;
    return {
      conversation: this.metaOf(state),
      turns,
      activeTurn,
      lastSeq: state.seq,
      epoch: this.epoch,
      hasMore: start > 0,
      nextBefore: start > 0 ? turns[0]?.id : undefined,
    };
  }

  async startTurn(botId: string, input: string, clientTurnId: string): Promise<StartTurnResult> {
    const state = await this.ensureState(botId);
    const text = typeof input === "string" ? input.trim() : "";
    if (!text || text.length > MAX_INPUT) {
      throw new HttpError(422, "INVALID_INPUT", "input must be 1.." + MAX_INPUT + " characters");
    }
    if (!clientTurnId || clientTurnId.length > MAX_CLIENT_TURN_ID) {
      throw new HttpError(422, "INVALID_INPUT", "clientTurnId is required");
    }

    const existing = state.record.clientTurns[clientTurnId];
    if (existing) {
      if (existing.status === "running" || existing.status === "done") {
        return { turnId: existing.turnId, reused: true };
      }
      if (existing.status === "failed") {
        throw new HttpError(
          409,
          "TURN_FAILED",
          "previous turn failed; retry with a new clientTurnId",
          existing.retryable ?? false,
        );
      }
      throw new HttpError(
        409,
        "TURN_INTERRUPTED",
        "previous turn was interrupted; retry with a new clientTurnId",
        true,
      );
    }

    if (this.findActiveTurn()) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }

    await this.maybeCompact(state);

    const now = Date.now();
    const turnId = "turn-" + randomUUID();
    const turn: TurnView = {
      id: turnId,
      botId,
      clientTurnId,
      status: "running",
      startedAt: now,
      user: {
        id: "msg-" + randomUUID(),
        role: "user",
        content: text,
        createdAt: now,
      },
      assistant: {
        id: "msg-" + randomUUID(),
        role: "assistant",
        content: "",
        thinking: "",
        deliveryStatus: "streaming",
        createdAt: now,
      },
      tools: [],
    };
    state.record.turns.push(turn);
    state.record.clientTurns[clientTurnId] = { turnId, status: "running" };
    state.record.status = "running";
    state.record.updatedAt = new Date().toISOString();
    state.activeTurnId = turnId;
    const baseMessages = state.runtime.snapshotMessages();
    const controller = new AbortController();
    state.activeController = controller;
    await this.store
      .appendLog(botId, {
        type: "turn.start",
        at: now,
        turnId,
        clientTurnId,
        user: turn.user,
      })
      .catch((error) => {
        this.logger?.({
          event: "web.log.error",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({
      type: "turn.start",
      turnId,
      clientTurnId,
      userContent: text,
      ts: now,
      seq,
    }));

    state.activeRun = this.runTurn(state, turn, text, baseMessages, controller);
    return { turnId };
  }

  async cancel(botId: string): Promise<string> {
    const state = await this.ensureState(botId);
    const turn = state.record.turns.find((entry) => entry.status === "running");
    if (!turn || !state.activeController) {
      throw new HttpError(409, "TURN_BUSY", "no running turn");
    }
    state.activeController.abort();
    return turn.id;
  }

  async subscribe(
    botId: string,
    after: number | undefined,
    send: (event: ServerEvent) => void,
  ): Promise<() => void> {
    const state = await this.ensureState(botId);
    send({
      type: "conversation",
      conversation: this.metaOf(state),
      activeTurn: state.record.turns.find((turn) => turn.status === "running") ?? null,
      lastSeq: state.seq,
      epoch: this.epoch,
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

  async toolOutput(botId: string, callId: string): Promise<string | null> {
    const state = await this.ensureState(botId);
    return this.store.readToolOutput(state.record.botId, callId);
  }

  async close(): Promise<void> {
    const states = [...this.states.values()];
    const runs = states
      .map((state) => state.activeRun)
      .filter((run): run is Promise<void> => run !== null);
    for (const state of states) {
      state.activeController?.abort();
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
    }
    await Promise.all(runs.map((run) => run.catch(() => undefined)));
    for (const state of states) {
      await state.saveChain.catch(() => undefined);
    }
  }

  /** 超预算时把最早的整轮压成摘要，保留最近 35% 的原文 */
  private async maybeCompact(state: ConversationState): Promise<void> {
    const before = messagesChars(state.record.messages);
    if (before < this.compactAt) return;
    const plan = planCompaction(state.record.messages, this.keepChars);
    if (!plan) return;
    const system =
      state.record.messages[0]?.role === "system" ? state.record.messages[0] : undefined;
    try {
      const summary = await summarizeHistory(
        this.provider,
        this.model,
        state.record.summary ?? "",
        plan.head,
        AbortSignal.timeout(60_000),
      );
      state.record.summary = summary;
      state.record.messages = system ? [system, ...plan.tail] : [...plan.tail];
      state.runtime.restoreMessages(state.record.messages);
      state.runtime.setContextSummary(summary);
      await this.saveNow(state);
      this.logger?.({
        event: "web.conversation.compacted",
        botId: state.record.botId,
        before,
        after: messagesChars(state.record.messages),
        summaryChars: summary.length,
      });
    } catch (error) {
      this.logger?.({
        event: "web.conversation.compact_error",
        botId: state.record.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private findActiveTurn(): TurnView | null {
    for (const state of this.states.values()) {
      const turn = state.record.turns.find((entry) => entry.status === "running");
      if (turn) return turn;
    }
    return null;
  }

  private async runTurn(
    state: ConversationState,
    turn: TurnView,
    input: string,
    baseMessages: Message[],
    controller: AbortController,
  ): Promise<void> {
    let terminal = false;
    try {
      for await (const event of state.runtime.run(input, controller.signal)) {
        if (event.type === "tool_result" && event.result.content) {
          await this.store
            .writeToolOutput(turn.botId, event.call.id, event.result.content)
            .catch(() => undefined);
        }
        this.applyEvent(state, turn, event);
        if (event.type === "done") {
          terminal = true;
          const usage = event.usage;
          turn.status = "done";
          turn.endedAt = Date.now();
          turn.usage = usage;
          if (turn.assistant) turn.assistant.deliveryStatus = "provisional";
          if (usage) {
            state.record.usage.inputTokens += usage.inputTokens;
            state.record.usage.outputTokens += usage.outputTokens;
          }
          state.record.messages = state.runtime.snapshotMessages();
          state.record.status = "idle";
          state.record.updatedAt = new Date().toISOString();
          state.record.clientTurns[turn.clientTurnId] = { turnId: turn.id, status: "done" };
          state.activeTurnId = null;
          await this.saveNow(state);
          await this.appendTurnEnd(state, turn);
          this.broadcast(state, (seq) => ({
            type: "turn.end",
            turnId: turn.id,
            status: "done",
            usage,
            seq,
          }));
          return;
        }
        if (event.type === "error") {
          terminal = true;
          await this.failTurn(
            state,
            turn,
            baseMessages,
            event.code ?? "PROVIDER_ERROR",
            event.message,
            event.retryable ?? false,
            controller.signal.aborted,
          );
          return;
        }
      }
      if (!terminal) {
        await this.failTurn(
          state,
          turn,
          baseMessages,
          "INTERNAL",
          "turn ended without a terminal event",
          false,
          controller.signal.aborted,
        );
      }
    } catch (error) {
      await this.failTurn(
        state,
        turn,
        baseMessages,
        controller.signal.aborted ? "ABORTED" : "INTERNAL",
        error instanceof Error ? error.message : String(error),
        false,
        controller.signal.aborted,
      );
    } finally {
      if (state.activeTurnId === turn.id) state.activeTurnId = null;
      state.activeController = null;
      state.activeRun = null;
    }
  }

  private async appendTurnEnd(state: ConversationState, turn: TurnView): Promise<void> {
    await this.store
      .appendLog(state.record.botId, { type: "turn.end", at: Date.now(), turn })
      .catch((error) => {
        this.logger?.({
          event: "web.log.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private applyEvent(state: ConversationState, turn: TurnView, event: RunEvent): void {
    if (event.type === "text" && turn.assistant) {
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
      }
    }
    this.scheduleSave(state);
    this.broadcast(state, (seq) => ({ type: "run", turnId: turn.id, event, seq }));
  }

  private async failTurn(
    state: ConversationState,
    turn: TurnView,
    baseMessages: Message[],
    code: string,
    message: string,
    retryable: boolean,
    aborted: boolean,
  ): Promise<void> {
    turn.status = aborted ? "aborted" : "failed";
    turn.endedAt = Date.now();
    turn.errorCode = code;
    turn.retryable = retryable;
    if (turn.assistant) turn.assistant.deliveryStatus = "failed";
    state.record.messages = baseMessages;
    state.runtime.restoreMessages(baseMessages);
    state.record.status = aborted ? "interrupted" : "failed";
    state.record.updatedAt = new Date().toISOString();
    state.record.clientTurns[turn.clientTurnId] = {
      turnId: turn.id,
      status: turn.status,
      retryable,
    };
    state.activeTurnId = null;
    await this.saveNow(state);
    await this.appendTurnEnd(state, turn);
    this.broadcast(state, (seq) => ({
      type: "turn.end",
      turnId: turn.id,
      status: turn.status,
      errorCode: code,
      seq,
    }));
    if (!aborted) {
      this.logger?.({
        event: "web.turn.error",
        botId: state.record.botId,
        turnId: turn.id,
        code,
        message,
      });
    }
  }

  private broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void {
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

  private scheduleSave(state: ConversationState): void {
    if (state.saveTimer) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void this.saveNow(state);
    }, 200);
    state.saveTimer.unref?.();
  }

  private saveNow(state: ConversationState): Promise<void> {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    state.saveChain = state.saveChain
      .then(() => this.store.save(state.record))
      .catch((error) => {
        this.logger?.({
          event: "web.store.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return state.saveChain;
  }
}

function eventSeq(event: ServerEvent): number {
  return "seq" in event ? event.seq : 0;
}

function summarizeTool(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      return parsed.command.replace(/\s+/g, " ").slice(0, 120);
    }
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).slice(0, 120);
    }
  } catch {
    return args.slice(0, 120);
  }
  return "";
}

function preview(content: string): string {
  const lines = content.trim().split("\n");
  return lines.slice(0, 6).join("\n").slice(0, 2000);
}
