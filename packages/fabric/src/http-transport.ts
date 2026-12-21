/**
 * 基于 fetch 的出站长轮询 Transport 实现（M3）。
 * 范式复用 wechat-ilink 的游标续传 + 指数退避 + abort 可中断。
 */
import type { LongPollOptions, PollBatch, PollCursor, Transport } from "./transport.ts";

export const DEFAULT_LONG_POLL: LongPollOptions = {
  requestTimeoutMs: 30_000,
  idleIntervalMs: 2_000,
  backoffMinMs: 2_000,
  backoffMaxMs: 30_000,
};

export interface HttpTransportOptions extends LongPollOptions {
  /** 控制面基础 URL */
  baseUrl: string;
  /** 节点实例 id */
  instanceId: string;
  /** 节点凭证 */
  credential: string;
  /** poll 端点路径（默认 /api/nodes/:id/poll） */
  pollPath?: string;
  /** result 端点路径（默认 /api/nodes/:id/result） */
  resultPath?: string;
  fetchImpl?: typeof fetch;
}

/** 创建节点侧 HTTP Transport：poll 拉任务、send 回投结果 */
export function createHttpTransport<T>(options: HttpTransportOptions): Transport<T> & { abort(): void } {
  const f = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  let backoff = options.backoffMinMs;
  const base = options.baseUrl.replace(/\/$/, "");
  const pollPath = options.pollPath ?? `/api/nodes/${encodeURIComponent(options.instanceId)}/poll`;
  const resultPath = options.resultPath ?? `/api/nodes/${encodeURIComponent(options.instanceId)}/result`;

  return {
    backoff: { minMs: options.backoffMinMs, maxMs: options.backoffMaxMs },
    async poll(cursor: PollCursor, signal?: AbortSignal): Promise<PollBatch<T>> {
      const timeoutCtrl = new AbortController();
      const timer = setTimeout(() => timeoutCtrl.abort(), options.requestTimeoutMs);
      const onAbort = () => timeoutCtrl.abort();
      signal?.addEventListener("abort", onAbort);
      controller.signal.addEventListener("abort", onAbort);
      try {
        const res = await f(base + pollPath, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ credential: options.credential, after: Number(cursor.value) || 0 }),
          signal: timeoutCtrl.signal,
        });
        if (!res.ok) throw new Error("poll failed: " + res.status);
        const data = await res.json() as { tasks: T[]; nextCursor: number };
        backoff = options.backoffMinMs; // 成功重置退避
        return { messages: data.tasks ?? [], nextCursor: String(data.nextCursor ?? 0) };
      } catch (e) {
        await new Promise((r) => setTimeout(r, Math.min(backoff, options.backoffMaxMs)));
        backoff = Math.min(backoff * 2, options.backoffMaxMs);
        if (controller.signal.aborted || signal?.aborted) return { messages: [], nextCursor: cursor.value };
        throw e;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        controller.signal.removeEventListener("abort", onAbort);
      }
    },
    async send(message: T, signal?: AbortSignal): Promise<void> {
      const res = await f(base + resultPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential: options.credential, result: message }),
        signal: signal ?? controller.signal,
      });
      if (!res.ok) throw new Error("result post failed: " + res.status);
    },
    abort() { controller.abort(); },
  };
}
