/**
 * 节点侧常驻 worker（M3）：握手 → 长轮询任务 → 执行（回调） → 回投结果。
 * 任务执行通过 executeTask 回调注入，fabric 不依赖 host。
 */
import type { NodeHello, NodeResult, NodeTask } from "./node.ts";
import { createHttpTransport, type HttpTransportOptions } from "./http-transport.ts";

export interface NodeWorkerOptions extends HttpTransportOptions {
  hello: NodeHello;
  executeTask: (task: NodeTask) => Promise<NodeResult>;
  onStatus?: (status: "online" | "offline" | "error", detail?: string) => void;
}

export interface NodeWorker {
  start(): Promise<void>;
  stop(): void;
}

export function createNodeWorker(options: NodeWorkerOptions): NodeWorker {
  const transport = createHttpTransport<NodeTask | NodeResult>(options);
  let running = false;
  let cursor = { value: "0" };

  return {
    async start(): Promise<void> {
      running = true;
      const f = options.fetchImpl ?? fetch;
      const base = options.baseUrl.replace(/\/$/, "");
      try {
        const res = await f(base + "/api/nodes/hello", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(options.hello),
        });
        if (res.ok) options.onStatus?.("online");
        else throw new Error("hello failed: " + res.status);
      } catch (e) {
        options.onStatus?.("error", e instanceof Error ? e.message : String(e));
      }
      while (running) {
        try {
          const batch = await transport.poll(cursor);
          cursor = { value: batch.nextCursor };
          for (const task of batch.messages as NodeTask[]) {
            if (!running) break;
            try {
              const result = await options.executeTask(task);
              await transport.send(result);
            } catch (e) {
              await transport.send({
                taskId: task.taskId, botId: task.botId, ok: false,
                error: { code: "TASK_FAILED", message: e instanceof Error ? e.message : String(e) },
              } as NodeResult);
            }
          }
          if (batch.messages.length === 0) {
            await new Promise((r) => setTimeout(r, options.idleIntervalMs ?? 2_000));
          }
        } catch (e) {
          options.onStatus?.("error", e instanceof Error ? e.message : String(e));
          await new Promise((r) => setTimeout(r, options.backoffMaxMs ?? 30_000));
        }
      }
    },
    stop() {
      running = false;
      transport.abort();
      options.onStatus?.("offline");
    },
  };
}