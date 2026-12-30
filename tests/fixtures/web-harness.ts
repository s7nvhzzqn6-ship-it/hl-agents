import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Message, Provider, ProviderEvent } from "@hl/ai";
import { INJECTED_CONTEXT_PREFIX } from "@hl/agent-core";
import { FactStore, startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { ServerEvent } from "@hl/contracts";
import { FakeProvider, isBackgroundMaintenancePrompt } from "../fixtures/fake-provider.ts";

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

export async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
  overrides: Partial<ReturnType<typeof config>> = {},
  options: { allowBash?: boolean } = {},
): Promise<RunningWebServer> {
  return await startWebServer({
    config: { ...config(workspace), ...overrides },
    provider,
    allowBash: options.allowBash ?? false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    port: 0,
  });
}

export async function authCookie(_server: RunningWebServer): Promise<string> {
  return "";
}

export async function conversation(
  server: RunningWebServer,
  headers: Record<string, string>,
  botPath = BOT,
) {
  const response = await fetch(server.url + botPath + "/conversation", { headers });
  assert.equal(response.status, 200);
  return (await response.json()) as {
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
  };
}

export async function waitForTurns(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
  botPath = BOT,
) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const snap = await conversation(server, headers, botPath);
    const last = snap.turns[snap.turns.length - 1];
    if (snap.turns.length >= count && last && last.status !== "running") {
      // 内存里先标 done，落盘 saveNow / turn.end 日志紧随其后；读文件或日志的测试需要等它们完成。
      await new Promise((resolve) => setTimeout(resolve, 100));
      return snap;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

export async function waitForFile(
  file: string,
  label: string,
  predicate: (text: string) => boolean,
): Promise<string> {
  // 空闲整合里可能有一次模型调用；system prompt 增大后全量测试整体变慢，
  // 并发跑时 20 秒偶发不够，放宽到 60 秒吸收负载抖动（正常情况 predicate 很快满足）。
  for (let attempt = 0; attempt < 3_000; attempt += 1) {
    try {
      const text = await readFile(file, "utf8");
      if (predicate(text)) return text;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(label + " was not written");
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
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    // 后台记忆整理等维护调用不是脚本回合，不消耗脚本
    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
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
    const system = request.messages[0]?.content ?? "";
    if (system.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta:
          '{"currentTopic":"测试","openCommitments":[],"constraints":[],"decisions":[],"pendingQuestions":[],"corrections":[],"nextAction":""}',
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("CompactProvider: no scripted turn left");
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
    const system = request.messages[0]?.content ?? "";
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "整理记忆方案",
          openCommitments: [{ text: "周五前交评审稿" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "补 C1 测试",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("CheckpointProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
export class RebuildProvider implements Provider {
  readonly id = "rebuild";
  rebuiltSystem = "";

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.content ?? "";
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "准备周五评审",
          openCommitments: [{ text: "周五前交评审稿", due: "2026-11-28" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "整理评审稿",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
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
    const system = request.messages[0]?.content ?? "";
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
      yield { type: "text", delta: JSON.stringify({ facts }) };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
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
    const system = request.messages[0]?.content ?? "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "历史检索",
          openCommitments: [],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }

    if (isBackgroundMaintenancePrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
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
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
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
    const turn = this.script.shift();
    if (!turn) throw new Error("PrefixProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
