import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider } from "@hl/ai";
import type { ServerEvent } from "@hl/contracts";
import type { RunningWebServer } from "@hl/host";
import type { AppConfig } from "@hl/harness";
import { onTestFailed, onTestFinished, type TestContext } from "vitest";
import { FakeProvider } from "./fake-provider.ts";
import {
  BOT,
  authCookie as readAuthCookie,
  closeServerWithTimeout,
  conversation as readConversation,
  describeHarnessServer,
  getHarnessMeta,
  start,
  summarizeConversation,
  waitForFile as waitForFileWithOptions,
  waitForTurns as waitForTurnsOnServer,
  type ConversationSnapshot,
  type StartOptions,
  type WaitForFileOptions,
  type WaitForTurnsOptions,
} from "./web-harness.ts";

export interface TestHostOptions {
  /** 临时工作区；缺省自动 mkdtemp。 */
  workspace?: string;
  /** 数据目录；缺省 `${workspace}/web`。 */
  dataDir?: string;
  /** 覆盖默认的 `${dataDir}/bots-registry`。 */
  botsDir?: string;
  /** 覆盖默认 skills 目录。 */
  skillsDir?: string;
  /** 模型 Provider；缺省 `new FakeProvider([])`。 */
  provider?: Provider;
  /** 覆盖默认 fake config。 */
  overrides?: Partial<AppConfig>;
  allowBash?: boolean;
  port?: number;
  /** 透传给 web-harness start() 的附加选项。 */
  startOptions?: Omit<StartOptions, "allowBash" | "port">;
  /** 透传给 startWebServer 的额外选项（gatewayUrl / gateway / nodeDeployer / staticDir 等）。 */
  extraServerOptions?: StartOptions["extra"];
  /** 启动 Host 前准备临时工作区（写初始文件/配置等）。 */
  prepareWorkspace?: (workspace: string, dataDir: string) => void | Promise<void>;
  /** 传入 Vitest TestContext 时优先使用其 onTestFinished/onTestFailed。 */
  testContext?: Pick<TestContext, "onTestFinished" | "onTestFailed">;
  /** 是否自动注册 onTestFinished 清理（close + rm），默认 true。 */
  autoCleanup?: boolean;
  /** 是否清理 workspace；自动创建的目录默认 true，外部传入目录默认 false。 */
  cleanupWorkspace?: boolean;
  closeTimeoutMs?: number;
  /** 失败时自动输出 server 状态/日志/对话摘要，默认 true。 */
  diagnoseOnFailure?: boolean;
  diagnosticWriter?: (summary: string) => void;
  /** waitForTurns / waitForEvent 默认超时，默认 6000ms。 */
  waitTimeoutMs?: number;
  pollMs?: number;
  logger?: StartOptions["logger"];
}

export interface TestHostWaitForTurnsOptions extends WaitForTurnsOptions {
  botPath?: string;
}

export interface WaitForEventOptions {
  botPath?: string;
  afterSeq?: number;
  timeoutMs?: number;
}

export interface TestHost {
  readonly server: RunningWebServer;
  readonly workspace: string;
  readonly dataDir: string;
  readonly baseUrl: string;
  readonly botPath: string;
  readonly cookie: string;
  readonly headers: Record<string, string>;
  readonly provider: Provider;
  readonly logs: readonly Record<string, unknown>[];
  readonly cleanupErrors: readonly unknown[];
  authCookie(): Promise<string>;
  url(pathname?: string): string;
  request(pathname: string, init?: RequestInit): Promise<Response>;
  conversation(botPath?: string): Promise<ConversationSnapshot>;
  waitForTurns(
    count: number,
    options?: TestHostWaitForTurnsOptions | string,
  ): Promise<ConversationSnapshot>;
  waitForEvent(
    predicate: (event: ServerEvent) => boolean,
    options?: WaitForEventOptions,
  ): Promise<ServerEvent>;
  waitForFile(
    file: string,
    label: string,
    predicate: (text: string) => boolean,
    options?: WaitForFileOptions,
  ): Promise<string>;
  diagnostics(): Promise<string>;
  /** close 带超时；超时会 reject 并记录到 cleanupErrors。 */
  close(): Promise<void>;
  /** 幂等清理：close（容错）+ 清理临时目录，不会 reject。 */
  dispose(): Promise<void>;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 创建一个隔离的真实 Host 测试实例：
 * - 自动 mkdtemp + port 0 + 默认 fake config/provider；
 * - 自动注册 Vitest onTestFinished 清理（若在测试上下文内）；
 * - 提供 baseUrl/headers/authCookie/conversation/waitForTurns/waitForEvent/waitForFile。
 */
export async function createTestHost(options: TestHostOptions = {}): Promise<TestHost> {
  const workspace = options.workspace ?? (await mkdtemp(path.join(os.tmpdir(), "hl-test-host-")));
  const cleanupWorkspace = options.cleanupWorkspace ?? options.workspace === undefined;
  const dataDir = options.dataDir ?? path.join(workspace, "web");
  const provider = options.provider ?? new FakeProvider([]);
  const hostBotPath = BOT;
  const logger = options.logger ?? options.startOptions?.logger;
  const startOptions: StartOptions = {
    ...options.startOptions,
    ...(options.botsDir ? { botsDir: options.botsDir } : {}),
    ...(options.skillsDir ? { skillsDir: options.skillsDir } : {}),
    ...(options.extraServerOptions || options.startOptions?.extra
      ? { extra: { ...(options.extraServerOptions ?? {}), ...(options.startOptions?.extra ?? {}) } }
      : {}),
    allowBash: options.allowBash ?? false,
    port: options.port ?? 0,
    ...(logger ? { logger } : {}),
  };

  let server: RunningWebServer;
  try {
    await mkdir(dataDir, { recursive: true });
    if (options.prepareWorkspace) await options.prepareWorkspace(workspace, dataDir);
    server = await start(workspace, dataDir, provider, options.overrides, startOptions);
  } catch (error) {
    if (cleanupWorkspace) {
      await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
    throw error;
  }

  const baseUrl = server.url.replace(/\/+$/, "");
  const cookie = await readAuthCookie(server);
  const headers: Record<string, string> = { "Content-Type": "application/json", Cookie: cookie };
  const cleanupErrors: unknown[] = [];

  const resolveUrl = (pathname = "/"): string => {
    if (/^https?:\/\//i.test(pathname)) return pathname;
    const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
    return baseUrl + normalized;
  };

  const conversation = (botPath = hostBotPath): Promise<ConversationSnapshot> =>
    readConversation(server, headers, botPath);

  const waitForTurns = (
    count: number,
    waitOptions: TestHostWaitForTurnsOptions | string = {},
  ): Promise<ConversationSnapshot> => {
    const resolved =
      typeof waitOptions === "string" ? { botPath: waitOptions } : waitOptions;
    const { botPath = hostBotPath, timeoutMs, pollMs, settleMs } = resolved;
    return waitForTurnsOnServer(server, headers, count, botPath, {
      timeoutMs: timeoutMs ?? options.waitTimeoutMs ?? 6_000,
      pollMs: pollMs ?? options.pollMs ?? 50,
      ...(settleMs !== undefined ? { settleMs } : {}),
    });
  };

  const waitForEvent = async (
    predicate: (event: ServerEvent) => boolean,
    waitOptions: WaitForEventOptions = {},
  ): Promise<ServerEvent> => {
    const botPath = waitOptions.botPath ?? hostBotPath;
    const afterSeq = waitOptions.afterSeq ?? 0;
    const timeoutMs = waitOptions.timeoutMs ?? options.waitTimeoutMs ?? 6_000;
    const eventUrl = resolveUrl(`${botPath}/events?after=${afterSeq}`);
    const controller = new AbortController();
    const seen: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async (): Promise<ServerEvent> => {
      const response = await fetch(eventUrl, {
        headers: { ...headers, Accept: "text/event-stream" },
        signal: controller.signal,
      });
      assert.equal(
        response.status,
        200,
        `waitForEvent: GET ${botPath}/events returned ${response.status}`,
      );
      assert.ok(response.body, "waitForEvent: response body is empty");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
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
              seen.push(event.type);
              if (predicate(event)) return event;
            }
            index = buffer.indexOf("\n\n");
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      throw new Error(`waitForEvent: SSE stream ended before match; seen=[${seen.join(",")}]`);
    };

    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `waitForEvent timed out after ${timeoutMs}ms (botPath=${botPath}, after=${afterSeq}): ` +
                `seen=[${seen.join(",")}]`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      });
      return await Promise.race([read(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  };

  const waitForFile = (
    file: string,
    label: string,
    predicate: (text: string) => boolean,
    waitOptions: WaitForFileOptions = {},
  ): Promise<string> => {
    const target = path.isAbsolute(file) ? file : path.join(workspace, file);
    return waitForFileWithOptions(target, label, predicate, waitOptions);
  };

  let closePromise: Promise<void> | undefined;
  let disposePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (!closePromise) {
      closePromise = closeServerWithTimeout(server, options.closeTimeoutMs ?? 5_000).catch(
        (error) => {
          cleanupErrors.push(error);
          throw error;
        },
      );
    }
    return closePromise;
  };

  const dispose = (): Promise<void> => {
    if (!disposePromise) {
      disposePromise = (async () => {
        try {
          await close();
        } catch {
          // close 错误已记录在 cleanupErrors；清理目录仍需继续。
        }
        if (cleanupWorkspace) {
          try {
            await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
      })();
    }
    return disposePromise;
  };

  const diagnostics = async (): Promise<string> => {
    const meta = getHarnessMeta(server);
    const providerId =
      "id" in provider && typeof (provider as { id?: unknown }).id === "string"
        ? (provider as { id: string }).id
        : "unknown";
    const lines = [
      `[TestHost] provider=${providerId} baseUrl=${baseUrl}`,
      describeHarnessServer(server),
      `workspace=${workspace} dataDir=${dataDir}`,
    ];
    if (meta) lines.push(`logsCaptured=${meta.logs.length}`);
    try {
      const snapshot = await withTimeout(conversation(), 1_000, "diagnostics conversation");
      lines.push(`conversation=${summarizeConversation(snapshot)}`);
    } catch (error) {
      lines.push(`conversation=<unavailable: ${errorMessage(error)}>`);
    }
    if (cleanupErrors.length) {
      lines.push(`cleanupErrors=${cleanupErrors.map(errorMessage).join(" | ")}`);
    }
    return lines.join("\n");
  };

  const request = (pathname: string, init: RequestInit = {}): Promise<Response> => {
    const requestHeaders = new Headers(init.headers);
    if (!requestHeaders.has("Cookie") && cookie) requestHeaders.set("Cookie", cookie);
    if (
      !requestHeaders.has("Content-Type") &&
      typeof init.body === "string"
    ) {
      requestHeaders.set("Content-Type", "application/json");
    }
    return fetch(resolveUrl(pathname), { ...init, headers: requestHeaders });
  };

  const host: TestHost = {
    server,
    workspace,
    dataDir,
    baseUrl,
    botPath: hostBotPath,
    cookie,
    headers,
    provider,
    get logs() {
      return getHarnessMeta(server)?.logs ?? [];
    },
    cleanupErrors,
    authCookie: () => readAuthCookie(server),
    url: resolveUrl,
    request,
    conversation,
    waitForTurns,
    waitForEvent,
    waitForFile,
    diagnostics,
    close,
    dispose,
  };

  const testContext = options.testContext;
  if (options.diagnoseOnFailure !== false) {
    const registerFailed = testContext ? testContext.onTestFailed : onTestFailed;
    const writer =
      options.diagnosticWriter ?? ((summary: string) => console.error(summary));
    try {
      registerFailed(async (finishedContext) => {
        try {
          const summary = await diagnostics();
          const taskName = finishedContext?.task?.name ?? "test";
          writer(`\n[test-host] failure diagnostics (${taskName}):\n${summary}`);
        } catch {
          // 诊断失败不应覆盖原始测试错误
        }
      });
    } catch {
      // 不在 Vitest 测试上下文中（或创建于测试/hook 之外）：跳过自动失败诊断
    }
  }

  if (options.autoCleanup !== false) {
    const registerFinished = testContext ? testContext.onTestFinished : onTestFinished;
    try {
      registerFinished(() => dispose());
    } catch {
      // 不在测试上下文中：由 withTestHost 的 finally 或调用方手动 dispose()
    }
  }

  return host;
}

export async function withTestHost<T>(
  options: TestHostOptions,
  fn: (host: TestHost) => T | Promise<T>,
): Promise<T>;
export async function withTestHost<T>(fn: (host: TestHost) => T | Promise<T>): Promise<T>;
export async function withTestHost<T>(
  optionsOrFn: TestHostOptions | ((host: TestHost) => T | Promise<T>),
  maybeFn?: (host: TestHost) => T | Promise<T>,
): Promise<T> {
  const options: TestHostOptions = typeof optionsOrFn === "function" ? {} : optionsOrFn;
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
  if (!fn) throw new Error("withTestHost requires a callback function");
  const host = await createTestHost(options);
  try {
    return await fn(host);
  } finally {
    await host.dispose();
  }
}


