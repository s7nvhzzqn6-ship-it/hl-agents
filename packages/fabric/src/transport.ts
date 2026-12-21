/**
 * 出站长轮询 Transport 抽象（铺路：本次只定义契约，不实现网络）。
 * 范式：packages/wechat-ilink/src/client.ts 的
 *       start() 长轮询 + 游标续传 + 指数退避 + abort 可中断。
 */

export interface PollCursor {
  /** 游标（对应 ILink 的 getUpdatesBuf） */
  value: string;
}

export interface PollBatch<TMessage> {
  messages: TMessage[];
  nextCursor: string;
}

export interface Transport<TMessage> {
  /** 主动拉取（出站 HTTP，无需入站端口） */
  poll(cursor: PollCursor, signal?: AbortSignal): Promise<PollBatch<TMessage>>;
  /** 回投结果 */
  send(message: TMessage, signal?: AbortSignal): Promise<void>;
  /** 退避参数（由实现读取，默认 2s/30s） */
  readonly backoff?: { minMs: number; maxMs: number };
  /** 中断长轮询 */
  abort(): void;
}

/** 长轮询循环的配置契约（未来实现时复用） */
export interface LongPollOptions {
  /** 单次请求本地超时 */
  requestTimeoutMs: number;
  /** 空闲轮询间隔 */
  idleIntervalMs: number;
  /** 失败退避上下限 */
  backoffMinMs: number;
  backoffMaxMs: number;
}
