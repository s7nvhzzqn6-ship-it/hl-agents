import { randomUUID } from "node:crypto";
import type { BotManager } from "../manager.ts";

export interface DelegationResult {
  ok: boolean;
  text: string;
  turnId?: string;
}

export interface RunDelegationOptions {
  callId: string;
  signal: AbortSignal;
  /** 文字增量实时回调（供通话 UI 展示委托进度） */
  onProgress?: (delta: string, accumulated: string) => void;
  /** 工具调用状态回调 */
  onTool?: (name: string, status: "running" | "done" | "error", detail?: string) => void;
}

/**
 * 实时语音引擎的 delegate_to_bot 工具：
 * 复用现有静默后台 Turn（完整 Agent / 工具 / 技能 / 远端工作区），
 * 边消费 run.text 增量推送进度，结束后返回最终文本；挂断时由 signal 触发干净中断。
 */
export async function runDelegation(
  manager: BotManager,
  botId: string,
  task: string,
  options: RunDelegationOptions,
): Promise<DelegationResult> {
  if (options.signal.aborted) return { ok: false, text: "任务已取消" };
  let turnId: string | null = null;
  let output = "";
  let finished = false;
  let resolveDone!: (result: DelegationResult) => void;
  const done = new Promise<DelegationResult>((resolve) => {
    resolveDone = resolve;
  });

  const finish = (result: DelegationResult): void => {
    if (finished) return;
    finished = true;
    options.signal.removeEventListener("abort", onAbort);
    unsubscribe?.();
    resolveDone(result);
  };

  const handleEvent = (event: Parameters<Parameters<BotManager["subscribe"]>[2]>[0]): void => {
    if (!turnId) return;
    if (event.type === "run" && event.turnId === turnId) {
      const runEvent = event.event;
      if (runEvent.type === "text") {
        output += runEvent.delta;
        options.onProgress?.(runEvent.delta, output);
      } else if (runEvent.type === "tool_call") {
        options.onTool?.(runEvent.call.name, "running", runEvent.call.arguments.slice(0, 200));
      } else if (runEvent.type === "tool_result") {
        options.onTool?.(runEvent.call.name, runEvent.result.ok ? "done" : "error");
      }
    } else if (event.type === "turn.end" && event.turnId === turnId) {
      if (event.status === "done") {
        finish({ ok: true, text: output.trim(), turnId });
      } else if (event.status === "interrupted" || event.status === "aborted") {
        finish({ ok: false, text: output.trim() || "任务已被中断", turnId });
      } else {
        finish({
          ok: false,
          text: output.trim() || `任务执行失败${event.errorCode ? `（${event.errorCode}）` : ""}`,
          turnId,
        });
      }
    }
  };

  let unsubscribe: (() => void) | null = null;
  const buffered: Parameters<typeof handleEvent>[0][] = [];
  const onAbort = (): void => {
    if (turnId) void manager.interruptTurn(botId, turnId).catch(() => undefined);
    finish({ ok: false, text: output.trim() || "任务已取消", ...(turnId ? { turnId } : {}) });
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    unsubscribe = await manager.subscribe(botId, undefined, (event) => {
      if (!turnId) {
        buffered.push(event);
        return;
      }
      handleEvent(event);
    });
    const started = await manager.startTurn(botId, task, "voice-delegate-" + randomUUID(), {
      silent: true,
      background: true,
      channel: "voice",
      voiceCallId: options.callId,
    });
    turnId = started.turnId;
    for (const event of buffered.splice(0)) {
      handleEvent(event);
    }
    if (options.signal.aborted) {
      await manager.interruptTurn(botId, turnId).catch(() => undefined);
      finish({ ok: false, text: output.trim() || "任务已取消", turnId });
    }
  } catch (error) {
    finish({
      ok: false,
      text: error instanceof Error ? error.message : String(error),
      ...(turnId ? { turnId } : {}),
    });
  }
  return await done;
}
