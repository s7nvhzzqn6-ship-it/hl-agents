/**
 * 节点角色与消息类型（铺路：本次只定义契约，不实现网络）。
 * 拓扑：中心控制面 + 远端 bot 节点主动连接（出站长轮询，无需入站端口）。
 */

export type NodeRole = "control-plane" | "bot-node";

/** 节点上线握手 */
export interface NodeHello {
  /** 稳定实例 id（对应 contracts/identity.ts 的 instanceId） */
  instanceId: string;
  role: NodeRole;
  /** 节点声明的能力（复用 contracts/capabilities.ts 的 HostCapabilities） */
  capabilities: {
    version: number;
    capabilities: Array<{ id: string; kind: string; names: string[] }>;
  };
  /** 节点凭证（不共享用户 cookie） */
  credential?: string;
}

/** 控制面下发给节点的任务 */
export interface NodeTask {
  taskId: string;
  botId: string;
  type: "startTurn" | "cancelTurn" | "refreshCapabilities" | "ping";
  payload?: Record<string, unknown>;
}

/** 节点回投任务结果 */
export interface NodeResult {
  taskId: string;
  botId: string;
  ok: boolean;
  /** 事件流（对应 RunEvent 序列），由控制面折叠进会话状态 */
  events?: unknown[];
  error?: { code: string; message: string };
}
