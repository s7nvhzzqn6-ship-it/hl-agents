import { randomUUID } from "node:crypto";
import type { Message, Provider } from "@hl/ai";
import type { AgentRuntime, RunEvent } from "@hl/agent-core";
import { createHarness } from "@hl/harness";
import type { AppConfig } from "@hl/harness";
import type {
  BotDetail,
  BotSummary,
  SessionMeta,
  SessionSnapshot,
  ServerEvent,
  StartTurnResult,
  TurnView,
  WebMeta,
} from "./protocol.ts";
import { SessionStore, type SessionRecord } from "./store.ts";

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
  store: SessionStore;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
}

interface SessionState {
  record: SessionRecord;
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

export class SessionManager {
  private readonly config: AppConfig;
  private readonly provider: Provider;
  private readonly allowBash: boolean;
  private readonly store: SessionStore;
  private readonly epoch: string;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly states = new Map<string, SessionState>();
  private readonly metaHarness: ReturnType<typeof createHarness>;
  private readonly createdAt = new Date().toISOString();
  private lastActiveAt = this.createdAt;

  constructor(options: ManagerOptions) {
    this.config = options.config;
    this.provider = options.provider;
    this.allowBash = options.allowBash;
    this.store = options.store;
    this.epoch = options.epoch;
    this.logger = options.logger;
    this.metaHarness = createHarness({
      config: this.config,
      provider: this.provider,
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger,
    });
  }

  async init(): Promise<void> {
    const metas = await this.store.list();
    for (const meta of metas) {
      await this.getState(meta.id);
    }
  }

  botSummary(): BotSummary {
    const active = this.findActiveTurn();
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
      lastActiveAt: active ? new Date().toISOString() : this.lastActiveAt,
    };
  }

  botDetail(): BotDetail {
    return {
      ...this.botSummary(),
      model: this.config.model,
      workspace: this.config.workspace,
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
      model: this.config.model,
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

  async listSessions(botId = DEFAULT_BOT_ID): Promise<SessionMeta[]> {
    const metas = await this.store.list(botId);
    for (const state of this.states.values()) {
      const index = metas.findIndex((meta) => meta.id === state.record.meta.id);
      if (index >= 0) metas[index] = state.record.meta;
      else if (state.record.meta.botId === botId) metas.push(state.record.meta);
    }
    return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createSession(title = "New chat"): Promise<SessionMeta> {
    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id: `sess-${randomUUID()}`,
      botId: DEFAULT_BOT_ID,
      title: title.slice(0, 120) || "New chat",
      surface: "web",
      status: "idle",
      createdAt: now,
      updatedAt: now,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
    const record: SessionRecord = {
      schemaVersion: 1,
      epoch: this.epoch,
      meta,
      messages: [],
      turns: [],
      clientTurns: {},
    };
    await this.store.save(record);
    return meta;
  }

  async getState(id: string): Promise<SessionState | null> {
    const existing = this.states.get(id);
    if (existing) return existing;
    const record = await this.store.read(id);
    if (!record) return null;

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
    }
    if (record.meta.status === "running") {
      record.meta.status = "idle";
      changed = true;
    }
    if (changed) await this.store.save(record);

    const harness = createHarness({
      config: this.config,
      provider: this.provider,
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger
        ? (event) => this.logger?.({ ...event, sessionId: id, botId: DEFAULT_BOT_ID })
        : undefined,
    });
    harness.runtime.restoreMessages(record.messages);
    const state: SessionState = {
      record,
      runtime: harness.runtime,
      activeController: null,
      activeTurnId: null,
      activeRun: null,
      seq: 0,
      ring: [],
      subscribers: new Set(),
      saveTimer: null,
      saveChain: Promise.resolve(),
    };
    this.states.set(id, state);
    return state;
  }

  async snapshot(id: string, limit = 50, before?: string): Promise<SessionSnapshot> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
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
      session: state.record.meta,
      turns,
      activeTurn,
      lastSeq: state.seq,
      epoch: this.epoch,
      hasMore: start > 0,
      nextBefore: start > 0 ? turns[0]?.id : undefined,
    };
  }

  async startTurn(id: string, input: string, clientTurnId: string): Promise<StartTurnResult> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    const text = typeof input === "string" ? input.trim() : "";
    if (!text || text.length > MAX_INPUT) {
      throw new HttpError(422, "INVALID_INPUT", `input must be 1..${MAX_INPUT} characters`);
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

    const active = this.findActiveTurn();
    if (active) throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");

    const now = Date.now();
    const turnId = `turn-${randomUUID()}`;
    const turn: TurnView = {
      id: turnId,
      botId: DEFAULT_BOT_ID,
      clientTurnId,
      status: "running",
      startedAt: now,
      user: {
        id: `msg-${randomUUID()}`,
        role: "user",
        content: text,
        createdAt: now,
      },
      assistant: {
        id: `msg-${randomUUID()}`,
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
    state.record.meta.status = "running";
    state.record.meta.updatedAt = new Date().toISOString();
    if (state.record.meta.title === "New chat") {
      state.record.meta.title = text.replace(/\s+/g, " ").slice(0, 60);
    }
    this.lastActiveAt = state.record.meta.updatedAt;
    state.activeTurnId = turnId;
    const baseMessages = state.runtime.snapshotMessages();
    const controller = new AbortController();
    state.activeController = controller;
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

  async cancel(id: string): Promise<string> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    const turn = state.record.turns.find((entry) => entry.status === "running");
    if (!turn || !state.activeController) {
      throw new HttpError(409, "TURN_BUSY", "no running turn");
    }
    state.activeController.abort();
    return turn.id;
  }

  async rename(id: string, title: string): Promise<SessionMeta> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    const next = title.trim().slice(0, 120);
    if (!next) throw new HttpError(422, "INVALID_INPUT", "title is required");
    state.record.meta.title = next;
    state.record.meta.updatedAt = new Date().toISOString();
    await this.saveNow(state);
    return state.record.meta;
  }

  async delete(id: string): Promise<void> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    const running = state.activeRun;
    state.activeController?.abort();
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    // 先等被中止的 Turn 落盘，避免删除后又被 failTurn 重新写回
    await running?.catch(() => undefined);
    await state.saveChain.catch(() => undefined);
    await this.store.delete(state.record);
    this.states.delete(id);
  }

  async subscribe(
    id: string,
    after: number | undefined,
    send: (event: ServerEvent) => void,
  ): Promise<() => void> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    send({
      type: "session",
      session: state.record.meta,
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

  async toolOutput(id: string, callId: string): Promise<string | null> {
    const state = await this.getState(id);
    if (!state) throw new HttpError(404, "SESSION_NOT_FOUND", "session not found");
    return this.store.readToolOutput(state.record.meta.botId, id, callId);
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

  private findActiveTurn(): TurnView | null {
    for (const state of this.states.values()) {
      const turn = state.record.turns.find((entry) => entry.status === "running");
      if (turn) return turn;
    }
    return null;
  }

  private async runTurn(
    state: SessionState,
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
            .writeToolOutput(turn.botId, state.record.meta.id, event.call.id, event.result.content)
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
            state.record.meta.usage.inputTokens += usage.inputTokens;
            state.record.meta.usage.outputTokens += usage.outputTokens;
          }
          state.record.messages = state.runtime.snapshotMessages();
          state.record.meta.status = "idle";
          state.record.meta.updatedAt = new Date().toISOString();
          state.record.clientTurns[turn.clientTurnId] = { turnId: turn.id, status: "done" };
          state.activeTurnId = null;
          await this.saveNow(state);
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

  private applyEvent(state: SessionState, turn: TurnView, event: RunEvent): void {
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
    state: SessionState,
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
    state.record.meta.status = aborted ? "interrupted" : "failed";
    state.record.meta.updatedAt = new Date().toISOString();
    state.record.clientTurns[turn.clientTurnId] = {
      turnId: turn.id,
      status: turn.status,
      retryable,
    };
    state.activeTurnId = null;
    await this.saveNow(state);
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
        sessionId: state.record.meta.id,
        turnId: turn.id,
        code,
        message,
      });
    }
  }

  private broadcast(state: SessionState, make: (seq: number) => ServerEvent): void {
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

  private scheduleSave(state: SessionState): void {
    if (state.saveTimer) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void this.saveNow(state);
    }, 200);
    state.saveTimer.unref?.();
  }

  private saveNow(state: SessionState): Promise<void> {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    state.saveChain = state.saveChain
      .then(() => this.store.save(state.record))
      .catch((error) => {
        this.logger?.({
          event: "web.store.error",
          sessionId: state.record.meta.id,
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

