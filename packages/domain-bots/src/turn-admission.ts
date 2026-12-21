import { HttpError } from "@hl/contracts";

/** 全局同时运行的前台 Turn 上限；后台委派/内部任务不计入 */
export const MAX_RUNNING_TURNS = 2;
/** 前台 Turn 等待名额的队列长度；满了才直接 429 */
export const MAX_QUEUED_TURNS = 8;
/** 前台 Turn 排队最长时间；超时仍在排队则 429，避免请求无限悬挂 */
const TURN_QUEUE_TIMEOUT_MS = 30_000;

interface TurnWaiter {
  resolve: () => void;
  reject: (error: HttpError) => void;
  timer: NodeJS.Timeout;
}

/** 前台 Turn 准入。状态放在这里，BotManager 只负责在 startTurn 里调用。 */
export interface TurnAdmission {
  readonly foregroundTurns: Set<string>;
  admit(): Promise<void>;
  releaseForegroundSlot(): void;
  releaseTurnSlot(turnId: string): void;
  /** 关闭宿主时放掉还在排队的请求 */
  rejectQueued(error: HttpError): void;
}

export function createTurnAdmission(): TurnAdmission {
  const foregroundTurns = new Set<string>();
  const turnQueue: TurnWaiter[] = [];
  let foregroundRunning = 0;

  function releaseForegroundSlot(): void {
    foregroundRunning = Math.max(0, foregroundRunning - 1);
    while (foregroundRunning < MAX_RUNNING_TURNS) {
      const next = turnQueue.shift();
      if (!next) return;
      clearTimeout(next.timer);
      foregroundRunning += 1;
      next.resolve();
    }
  }

  return {
    foregroundTurns,

    /**
     * 前台 Turn 准入：有空位直接进，满了进短队列等待。
     * 队列满或等待超时才 429，避免「主 Bot + 工作 Bot」这种正常组合被硬拒。
     */
    async admit(): Promise<void> {
      if (foregroundRunning < MAX_RUNNING_TURNS) {
        foregroundRunning += 1;
        return;
      }
      if (turnQueue.length >= MAX_QUEUED_TURNS) {
        throw new HttpError(429, "RATE_LIMITED", "turn queue is full", true, 5);
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: TurnWaiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = turnQueue.indexOf(waiter);
            if (index >= 0) turnQueue.splice(index, 1);
            reject(new HttpError(429, "RATE_LIMITED", "timed out waiting for a turn slot", true, 5));
          }, TURN_QUEUE_TIMEOUT_MS),
        };
        waiter.timer.unref?.();
        turnQueue.push(waiter);
      });
    },

    releaseForegroundSlot,

    /** Turn 结束时归还名额；后台 Turn 不在集合里，重复调用安全 */
    releaseTurnSlot(turnId: string): void {
      if (!foregroundTurns.delete(turnId)) return;
      releaseForegroundSlot();
    },

    rejectQueued(error: HttpError): void {
      for (const waiter of turnQueue.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    },
  };
}
