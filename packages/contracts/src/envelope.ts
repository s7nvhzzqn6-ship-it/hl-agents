/**
 * 线协议信封（为后续多节点通信预留，本次只定义类型，不实现网络传输）。
 * 事件 payload 解析复用 index.ts 的 normalize* / parseToolData 纯函数。
 */

export interface Envelope<T = unknown> {
  /** 协议版本 */
  v: number;
  /** 发送方（hostId / nodeId） */
  from: string;
  /** 接收方（可选，广播时省略） */
  to?: string;
  /** 消息类型 */
  type: string;
  /** 发送时间戳（毫秒） */
  ts: number;
  /** 发送方序号，用于跨基座去重与断点续传 */
  seq: number;
  /** 业务载荷 */
  payload: T;
}

/** 事件来源标识；本次为可选字段，不赋值以避免改变现有 SSE 载荷 */
export type EventOrigin = {
  hostId?: string;
  nodeId?: string;
};
