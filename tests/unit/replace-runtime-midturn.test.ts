import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer, type RunningWebServer } from "@hl/host";

const USER_TOKEN = "keep-turn-context-token";
const ASSISTANT_TOKEN = "kept-reply-token";
const FOLLOW_UP = "what did I just say";

type LiveState = {
  record: {
    botId: string;
    messages: Array<{ role: string; content: string }>;
    turns: Array<{ status: string; forwardedTo?: string }>;
  };
  profile: { maxSteps: number };
  runtime: {
    snapshotMessages(): Array<{ role: string; content: string }>;
  };
};

/** 卡住第一轮模型调用，让 replaceRuntime 发生在 Turn 进行中。不访问真实模型。 */
class GateProvider implements Provider {
  readonly id = "gate";
  readonly seen: string[][] = [];
  private held = false;
  private releaseHold: (() => void) | null = null;
  private resolveEntered: (() => void) | null = null;
  readonly entered = new Promise<void>((resolve) => {
    this.resolveEntered = resolve;
  });

  unlock(): void {
    const release = this.releaseHold;
    this.releaseHold = null;
    release?.();
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
    if (
      system.includes("fact proposals") ||
      system.includes("跨 Bot 委托") ||
      system.includes("structured session state") ||
      system.includes("long-term summary") ||
      system.includes("踩坑记录员")
    ) {
      yield { type: "text", delta: system.includes("fact proposals") ? '{"facts":[]}' : "ok" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const contents = request.messages.map((message) => message.content);
    this.seen.push(contents);
    const user = [...request.messages].reverse().find((message) => message.role === "user");
    const holdThis = !this.held && (user?.content ?? "").includes(USER_TOKEN);
    if (!holdThis) {
      yield { type: "text", delta: "next-reply" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.held = true;
    this.resolveEntered?.();
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error("aborted"));
      if (request.signal?.aborted) {
        abort();
        return;
      }
      this.releaseHold = () => {
        request.signal?.removeEventListener("abort", abort);
        resolve();
      };
      request.signal?.addEventListener("abort", abort, { once: true });
    });
    yield { type: "text", delta: ASSISTANT_TOKEN };
    yield { type: "done", stopReason: "end" };
  }
}

function containsToken(messages: Array<{ content: string }>, token: string): boolean {
  return messages.some((message) => message.content.includes(token));
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.ok(cookie);
  return cookie;
}

async function waitForTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    assert.equal(response.status, 200);
    const snap = (await response.json()) as {
      turns: Array<{ status: string }>;
    };
    const last = snap.turns[snap.turns.length - 1];
    if (snap.turns.length >= count && last && last.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

test("replaceRuntime：自己的 Turn 进行中不换 runtime，结束后用跑完的消息重建", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-runtime-defer-"));
  const dataDir = path.join(root, "data");
  const provider = new GateProvider();
  let server: RunningWebServer | null = null;
  try {
    server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: root,
        maxSteps: 4,
        maxToolCalls: 4,
        maxContextChars: 200_000,
        configPath: null,
      },
      provider,
      allowBash: false,
      dataDir,
      botsDir: path.join(root, "bots"),
      skillsDir: path.join(root, "skills"),
      skillLocalDirs: [],
      skillsWslSupported: () => false,
      codeAgentViews: [],
      port: 0,
    });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const manager = server.manager as unknown as {
      states: Map<string, LiveState>;
      replaceRuntime(state: LiveState, options?: unknown): void;
    };
    const state = manager.states.get("main");
    assert.ok(state, "main Bot 应在启动时加载");

    const beforeShadow = state.runtime;
    const shadow = { status: "running", forwardedTo: "helper" };
    state.record.turns.push(shadow);
    manager.replaceRuntime(state);
    assert.notEqual(state.runtime, beforeShadow, "只有 forwardedTo 的影子 Turn 不算自己的 Turn，应立刻重建");
    const shadowIndex = state.record.turns.indexOf(shadow);
    assert.ok(shadowIndex >= 0);
    state.record.turns.splice(shadowIndex, 1);

    const started = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: USER_TOKEN, clientTurnId: "ct-defer" }),
    });
    assert.equal(started.status, 202);
    await provider.entered;

    const runtimeDuring = state.runtime;
    assert.equal(
      containsToken(state.record.messages, USER_TOKEN),
      false,
      "进行中的用户消息还只在 runtime 里，record.messages 尚未写回",
    );
    assert.equal(containsToken(runtimeDuring.snapshotMessages(), USER_TOKEN), true);

    const patched = await fetch(server.url + "/api/bots/main/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxSteps: 3 }),
    });
    assert.equal(patched.status, 200);
    assert.equal(state.profile.maxSteps, 3);
    assert.equal(state.runtime, runtimeDuring, "设置保存触发的 replaceRuntime 不应换掉正在跑的实例");

    const shadowDuring = { status: "running", forwardedTo: "helper" };
    state.record.turns.push(shadowDuring);
    manager.replaceRuntime(state);
    assert.equal(state.runtime, runtimeDuring, "影子 Turn 与自己的 Turn 并存时，仍不能换掉正在跑的实例");
    state.record.turns.splice(state.record.turns.indexOf(shadowDuring), 1);

    provider.unlock();
    await waitForTurn(server, headers, 1);

    assert.notEqual(state.runtime, runtimeDuring, "自己的 Turn 结束后应应用挂起的重建");
    assert.equal(containsToken(state.record.messages, USER_TOKEN), true);
    assert.equal(containsToken(state.record.messages, ASSISTANT_TOKEN), true);
    assert.equal(containsToken(state.runtime.snapshotMessages(), USER_TOKEN), true);
    assert.equal(containsToken(state.runtime.snapshotMessages(), ASSISTANT_TOKEN), true);

    const conversationFile = path.join(dataDir, "bots", "main", "conversation.json");
    let savedMessages: Array<{ content: string }> | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const saved = JSON.parse(await readFile(conversationFile, "utf8")) as {
          messages: Array<{ content: string }>;
        };
        if (
          containsToken(saved.messages, USER_TOKEN) &&
          containsToken(saved.messages, ASSISTANT_TOKEN)
        ) {
          savedMessages = saved.messages;
          break;
        }
      } catch {
        // 落盘还没完成
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(savedMessages, "conversation.json 应保留这一轮的用户消息和回复");

    const followUp = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: FOLLOW_UP, clientTurnId: "ct-next" }),
    });
    assert.equal(followUp.status, 202);
    await waitForTurn(server, headers, 2);

    const continued = provider.seen.find(
      (contents, index) =>
        index > 0 &&
        contents.some((text) => text.includes(USER_TOKEN)) &&
        contents.some((text) => text.includes(ASSISTANT_TOKEN)),
    );
    assert.ok(continued, "下一轮请求应带上这一轮的用户消息和回复");
  } finally {
    provider.unlock();
    await server?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
