import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CompletionRequest, Message, Provider, ProviderEvent } from "@hl/ai";
import { INJECTED_CONTEXT_PREFIX } from "@hl/agent-core";
import { startWebServer } from "@hl/host";
import type { RunningWebServer, WebServerOptions } from "@hl/host";
import type { ServerEvent } from "@hl/contracts";
import type { AppConfig } from "@hl/harness";
import {
  emptyMaintenanceEvents,
  isBackgroundMaintenancePrompt,
  textReplyEvents,
} from "./scripted-provider.ts";

export const BOT = "/api/bots/main";

/** 注入的动态上下文只追加在请求末尾，不写入历史；测试按真实消息/工具结果判断。 */
export function isInjectedContextMessage(message: Pick<Message, "role" | "content">): boolean {
  return message.role === "user" && message.content.startsWith(INJECTED_CONTEXT_PREFIX);
}

export function lastRealMessage(messages: readonly Message[]): Message | undefined {
  return [...messages].reverse().find((message) => !isInjectedContextMessage(message));
}

export function lastRealUser(messages: readonly Message[]): Message | undefined {
  return [...messages]
    .reverse()
    .find((message) => message.role === "user" && !isInjectedContextMessage(message));
}



export function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

export interface StartOptions {
  allowBash?: boolean;
  port?: number;
  logger?: (event: Record<string, unknown>) => void;
  /** 覆盖默认的 `${dataDir}/bots-registry`。 */
  botsDir?: string;
  /** 覆盖默认 skills 目录。 */
  skillsDir?: string;
  /** 透传给 startWebServer 的其他选项；config/provider/dataDir/botsDir/port 仍由 harness 控制。 */
  extra?: Partial<Omit<WebServerOptions, "config" | "provider" | "dataDir" | "botsDir" | "port" | "logger">>;
}

export interface HarnessServerMeta {
  workspace: string;
  dataDir: string;
  overrides: Partial<AppConfig>;
  allowBash: boolean;
  port: number;
  startedAt: number;
  logs: Array<Record<string, unknown>>;
}

const serverMeta = new WeakMap<RunningWebServer, HarnessServerMeta>();

/** 读取 start() 挂载的弱引用元信息（日志/临时目录等），不会修改 server 返回值。 */
export function getHarnessMeta(server: RunningWebServer): HarnessServerMeta | undefined {
  return serverMeta.get(server);
}

/** 生成可用于失败诊断的 server 状态与日志摘要。 */
export function describeHarnessServer(server: RunningWebServer): string {
  const meta = serverMeta.get(server);
  const lines = [
    `url=${server.url} port=${server.port}` +
      (meta ? ` uptimeMs=${Date.now() - meta.startedAt}` : ""),
  ];
  if (!meta) {
    lines.push("meta=<unavailable: server was not started via web-harness>");
    return lines.join("\n");
  }
  lines.push(`workspace=${meta.workspace} dataDir=${meta.dataDir} allowBash=${meta.allowBash}`);
  const recent = meta.logs.slice(-20);
  const logText = recent.length ? JSON.stringify(recent) : "[]";
  lines.push(
    `logs(total=${meta.logs.length}, shown=${recent.length})=${logText.length > 4000 ? logText.slice(0, 4000) + "…" : logText}`,
  );
  return lines.join("\n");
}

/** 带超时的 server.close()，防止 SSE/长连接让 teardown 永久挂起。 */
export async function closeServerWithTimeout(
  server: Pick<RunningWebServer, "close">,
  timeoutMs = 5_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => server.close()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`server.close() timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
  overrides: Partial<AppConfig> = {},
  options: StartOptions = {},
): Promise<RunningWebServer> {
  const meta: HarnessServerMeta = {
    workspace,
    dataDir,
    overrides,
    allowBash: options.allowBash ?? false,
    port: options.port ?? 0,
    startedAt: Date.now(),
    logs: [],
  };
  const logger = (event: Record<string, unknown>) => {
    meta.logs.push({ at: Date.now(), ...event });
    if (meta.logs.length > 200) meta.logs.splice(0, meta.logs.length - 200);
    options.logger?.(event);
  };
  const botsDir = options.botsDir ?? path.join(dataDir, "bots-registry");
  const server = await startWebServer({
    ...options.extra,
    config: { ...config(workspace), ...overrides },
    provider,
    allowBash: options.allowBash ?? false,
    dataDir,
    botsDir,
    ...(options.skillsDir ? { skillsDir: options.skillsDir } : {}),
    port: options.port ?? 0,
    logger,
  });
  serverMeta.set(server, meta);
  return server;
}

export async function authCookie(_server: RunningWebServer): Promise<string> {
  return "";
}

export interface ConversationSnapshot {
  conversation: { botId: string; status: string };
  turns: Array<{
    id: string;
    status: string;
    retryable?: boolean;
    forwardedBy?: string;
    forwardedTask?: string;
    forwardedContext?: string;
    user: { content: string; attachments?: Array<{ name: string; path: string }> };
    userMessages?: Array<{ id: string; content: string }>;
    assistant?: { content: string; deliveryStatus: string };
    usage?: { inputTokens: number };
    cost?: number | null;
    tools: Array<{ state: string; preview?: string }>;
  }>;
  activeTurn: {
    assistant?: { content: string };
    userMessages?: Array<{ id: string; content: string }>;
  } | null;
  activeTurns?: Array<{
    id: string;
    queued?: boolean;
    forwardedBy?: string;
    forwardedTask?: string;
    forwardedContext?: string;
    user: { content: string };
    userMessages?: Array<{ id: string; content: string }>;
  }>;
  lastSeq: number;
}

export async function conversation(
  server: RunningWebServer,
  headers: Record<string, string>,
  botPath = BOT,
): Promise<ConversationSnapshot> {
  const response = await fetch(server.url + botPath + "/conversation", { headers });
  assert.equal(response.status, 200);
  return (await response.json()) as ConversationSnapshot;
}

export interface WaitForTurnsOptions {
  /** 总超时，默认 6000ms（保持原有 120 × 50ms 行为）。 */
  timeoutMs?: number;
  /** 轮询间隔，默认 50ms。 */
  pollMs?: number;
  /** 满足条件后的落盘等待，默认 100ms。 */
  settleMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 生成 conversation 快照的单行摘要，用于 waitForTurns 超时错误。 */
export function summarizeConversation(snapshot: ConversationSnapshot | undefined): string {
  if (!snapshot) return "no conversation snapshot available";
  const statuses =
    snapshot.turns.map((turn, index) => `${index + 1}:${turn.status}`).join(",") || "none";
  const last = snapshot.turns[snapshot.turns.length - 1];
  const raw = last?.user?.content ?? "";
  const clean = raw.replace(/\s+/g, " ").trim();
  const preview = clean.length > 40 ? clean.slice(0, 40) + "…" : clean;
  return [
    `turns=${snapshot.turns.length}`,
    `statuses=[${statuses}]`,
    `last=${last ? `${last.status}("${preview}")` : "none"}`,
    `activeTurn=${snapshot.activeTurn ? "yes" : "no"}`,
    `activeTurns=${snapshot.activeTurns?.length ?? 0}`,
    `lastSeq=${snapshot.lastSeq}`,
  ].join(" ");
}

export async function waitForTurns(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
  botPath = BOT,
  options: WaitForTurnsOptions = {},
): Promise<ConversationSnapshot> {
  const timeoutMs = options.timeoutMs ?? 6_000;
  const pollMs = options.pollMs ?? 50;
  const settleMs = options.settleMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let snapshot: ConversationSnapshot | undefined;
  let lastError: unknown;
  for (;;) {
    try {
      snapshot = await conversation(server, headers, botPath);
      lastError = undefined;
      const last = snapshot.turns[snapshot.turns.length - 1];
      if (snapshot.turns.length >= count && last && last.status !== "running") {
        // 内存里先标 done，落盘 saveNow / turn.end 日志紧随其后；读文件或日志的测试需要等它们完成。
        if (settleMs > 0) await sleep(settleMs);
        return snapshot;
      }
    } catch (error) {
      lastError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  const errorText =
    lastError instanceof Error ? lastError.message : lastError ? String(lastError) : "";
  throw new Error(
    `turn did not finish within ${timeoutMs}ms (botPath=${botPath}, expected at least ${count} turn(s)): ` +
      `${summarizeConversation(snapshot)}` +
      (errorText ? `; last error: ${errorText}` : ""),
  );
}

export interface WaitForFileOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export async function waitForFile(
  file: string,
  label: string,
  predicate: (text: string) => boolean,
  options: WaitForFileOptions = {},
): Promise<string> {
  // 空闲整合里可能有一次模型调用；system prompt 增大后全量测试整体变慢，
  // 并发跑时 20 秒偶发不够，放宽到 60 秒吸收负载抖动（正常情况 predicate 很快满足）。
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = await readFile(file, "utf8");
      if (predicate(text)) return text;
    } catch {
      // not written yet
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  throw new Error(`${label} was not written within ${timeoutMs}ms: ${file}`);
}

export async function collectUntilTurnEnd(url: string, cookie: string): Promise<ServerEvent[]> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Cookie: cookie, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          const event = JSON.parse(data) as ServerEvent;
          events.push(event);
          if (event.type === "turn.end") return events;
        }
        index = buffer.indexOf("\n\n");
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  return events;
}

function systemTextOf(request: CompletionRequest): string {
  return request.messages[0]?.content ?? "";
}

function takeScriptedTurn(turns: ProviderEvent[][], label: string): ProviderEvent[] {
  const turn = turns.shift();
  if (!turn) throw new Error(`${label}: no scripted turn left`);
  return turn;
}

export class SlowProvider implements Provider {
  readonly id = "slow";
  private readonly delayMs: number;

  constructor(delayMs = 300) {
    this.delayMs = delayMs;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "partial answer" };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      request.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
    yield { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } };
    yield { type: "done", stopReason: "end" };
  }
}

export class PhaseProvider implements Provider {
  readonly id = "phase";
  private calls = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield* textReplyEvents('{"facts":[]}');
      return;
    }
    // 后台记忆整理等维护调用不是脚本回合，不消耗脚本
    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    this.calls += 1;
    if (this.calls === 1) {
      yield {
        type: "tool_call",
        call: {
          id: "call_phase",
          name: "bash",
          arguments: JSON.stringify({ command: "sleep 0.4" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "完成了" };
    yield { type: "usage", usage: { inputTokens: 2, outputTokens: 1 } };
    yield { type: "done", stopReason: "end" };
  }
}

export class CompactProvider implements Provider {
  readonly id = "compact";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemTextOf(request);
    if (system.includes("long-term summary")) {
      yield* textReplyEvents("compacted summary");
      return;
    }
    if (system.includes("fact proposals")) {
      yield* textReplyEvents('{"facts":[]}');
      return;
    }
    if (system.includes("structured session state")) {
      yield* textReplyEvents(
        '{"currentTopic":"测试","openCommitments":[],"constraints":[],"decisions":[],"pendingQuestions":[],"corrections":[],"nextAction":""}',
      );
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    const turn = takeScriptedTurn(this.turns, "CompactProvider");
    for (const event of turn) yield event;
  }
}
export class CheckpointProvider implements Provider {
  readonly id = "checkpoint";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemTextOf(request);
    if (system.includes("structured session state")) {
      yield* textReplyEvents(
        JSON.stringify({
          currentTopic: "整理记忆方案",
          openCommitments: [{ text: "周五前交评审稿" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "补 C1 测试",
        }),
      );
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    const turn = takeScriptedTurn(this.turns, "CheckpointProvider");
    for (const event of turn) yield event;
  }
}
export class RebuildProvider implements Provider {
  readonly id = "rebuild";
  rebuiltSystem = "";

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemTextOf(request);
    if (system.includes("structured session state")) {
      yield* textReplyEvents(
        JSON.stringify({
          currentTopic: "准备周五评审",
          openCommitments: [{ text: "周五前交评审稿", due: "2026-11-28" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "整理评审稿",
        }),
      );
      return;
    }
    if (system.includes("long-term summary")) {
      yield* textReplyEvents("compacted summary");
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    const input = lastRealUser(request.messages)?.content ?? "";
    if (input.includes("接下来做什么")) {
      this.rebuiltSystem = request.messages.map((message) => message.content).join("\n");
      const known = this.rebuiltSystem.includes("周五前交评审稿");
      yield { type: "text", delta: known ? "接着整理评审稿" : "没有相关记忆" };
    } else {
      yield { type: "text", delta: "A".repeat(600) };
    }
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
    yield { type: "done", stopReason: "end" };
  }
}
export class RememberProvider implements Provider {
  readonly id = "remember";
  factCalls = 0;
  systems: string[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemTextOf(request);
    if (system.includes("fact proposals")) {
      this.factCalls += 1;
      const prompt = request.messages.map((message) => message.content).join("\n");
      const facts: Array<{ key: string; body: string; volatility: string }> = [];
      if (prompt.includes("产品经理")) {
        facts.push({ key: "user.job", body: "产品经理", volatility: "evolving" });
      } else if (prompt.includes("做产品")) {
        facts.push({ key: "user.job", body: "做产品", volatility: "evolving" });
      }
      if (prompt.includes("喜欢用中文")) {
        facts.push({ key: "user.preferred_language", body: "中文", volatility: "persistent" });
      }
      yield* textReplyEvents(JSON.stringify({ facts }));
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    // 只记录当前回合的 user 消息与追加在尾部的动态上下文（不含更早历史）
    const messages = request.messages;
    let lastRealUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role === "user" && !isInjectedContextMessage(message)) {
        lastRealUserIndex = index;
        break;
      }
    }
    this.systems.push(
      (lastRealUserIndex >= 0 ? messages.slice(lastRealUserIndex) : messages)
        .map((message) => message.content)
        .join("\n"),
    );
    yield { type: "text", delta: "好的" };
    yield { type: "done", stopReason: "end" };
  }
}
export class HistoryProvider implements Provider {
  readonly id = "history";
  historyCalls = 0;
  answers: string[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemTextOf(request);
    if (system.includes("fact proposals")) {
      yield* textReplyEvents('{"facts":[]}');
      return;
    }
    if (system.includes("long-term summary")) {
      yield* textReplyEvents("compacted summary");
      return;
    }
    if (system.includes("structured session state")) {
      yield* textReplyEvents(
        JSON.stringify({
          currentTopic: "历史检索",
          openCommitments: [],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "",
        }),
      );
      return;
    }

    if (isBackgroundMaintenancePrompt(system)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    const last = lastRealMessage(request.messages);
    if (last?.role === "tool") {
      const content = last.content;
      let answer = "没有相关记录";
      if (content.includes("No matching history")) answer = "我不知道";
      else if (content.includes("ABC-42")) answer = "项目代号是 ABC-42";
      else if (content.includes("100") && content.includes("120")) answer = "先 100 万，后来 120 万";
      else if (content.includes("做方案") && content.includes("做原型")) answer = "先做方案";
      this.answers.push(answer);
      yield { type: "text", delta: answer };
      yield { type: "done", stopReason: "end" };
      return;
    }

    const lastUser = lastRealUser(request.messages)?.content ?? "";
    let query = "";
    if (lastUser.includes("代号") && /什么|？|\?/.test(lastUser)) query = "项目代号";
    else if (lastUser.includes("护照")) query = "护照号";
    else if (lastUser.includes("哪个高")) query = "预算";
    else if (lastUser.includes("哪件事")) query = "做方案 做原型";
    if (query) {
      this.historyCalls += 1;
      yield {
        type: "tool_call",
        call: {
          id: "call-history-" + this.historyCalls,
          name: "history_search",
          arguments: JSON.stringify({ query }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }

    yield { type: "text", delta: "A".repeat(600) };
    yield { type: "done", stopReason: "end" };
  }
}
export class PrefixProvider implements Provider {
  readonly id = "prefix";
  readonly requests: Array<{
    system: string;
    tools: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  private readonly script: ProviderEvent[][];

  constructor(script: ProviderEvent[][]) {
    this.script = script;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const requestSystem = request.messages.find((message) => message.role === "system")?.content ?? "";
    // 后台维护调用不是 Bot 对话：不记录也不消耗脚本
    if (isBackgroundMaintenancePrompt(requestSystem)) {
      yield* emptyMaintenanceEvents();
      return;
    }
    this.requests.push({
      system: requestSystem,
      tools: JSON.stringify(request.tools),
      messages: request.messages.map((message) => ({
        role: message.role,
        content:
          message.content +
          (message.toolCalls?.length
            ? " [tool:" + message.toolCalls.map((call) => call.name).join(",") + "]"
            : ""),
      })),
    });
    const turn = takeScriptedTurn(this.script, "PrefixProvider");
    for (const event of turn) yield event;
  }
}



