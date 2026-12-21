/**
 * 事件折叠（reducer）接口。
 * 蓝本：packages/host/src/manager/conversation-state.ts 的 applyEvent
 *      + broadcast(seq/ring)，把事件流折叠成视图状态。
 */

/** 事件溯源条目：带序号，可回放 */
export interface SequencedEvent<TEvent> {
  seq: number;
  event: TEvent;
  ts: number;
}

export interface Reducer<TState, TEvent> {
  /** 纯函数：折叠单个事件，返回新状态（不得有副作用） */
  apply(state: TState, event: TEvent): TState;
}

/** 事件环（ring buffer）接口：有界、可回放 */
export interface EventRing<TEvent> {
  readonly maxSize: number;
  append(entry: SequencedEvent<TEvent>): void;
  /** 从 afterSeq 之后读取，用于断点续传 */
  since(afterSeq: number): SequencedEvent<TEvent>[];
  readonly lastSeq: number;
}

export function createEventRing<TEvent>(maxSize: number): EventRing<TEvent> {
  const entries: SequencedEvent<TEvent>[] = [];
  let lastSeq = 0;
  return {
    maxSize,
    append(entry) {
      entries.push(entry);
      lastSeq = Math.max(lastSeq, entry.seq);
      if (entries.length > maxSize) entries.splice(0, entries.length - maxSize);
    },
    since(afterSeq) {
      return entries.filter((entry) => entry.seq > afterSeq);
    },
    get lastSeq() { return lastSeq; },
  };
}
