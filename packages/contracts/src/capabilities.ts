/**
 * 节点/宿主能力声明（为后续控制面与远端节点握手预留，本次只定义类型）。
 * 复用现有 ComputerLiveCapability / ConnectorView.tools / PluginManifest 的能力主张模式。
 */

export interface CapabilityDescriptor {
  id: string;
  kind: "tool" | "skill" | "connector" | "plugin" | "computer" | "mcp";
  /** 工具/能力名称列表 */
  names: string[];
  /** 能力指纹，用于缓存键与变更检测 */
  fingerprint?: string;
}

/** 宿主/节点向控制面声明的能力集合 */
export interface HostCapabilities {
  /** 能力协议版本 */
  version: number;
  /** 提供的能力列表 */
  capabilities: CapabilityDescriptor[];
  /** 支持的传输方式 */
  transports?: Array<"sse" | "websocket" | "long-poll">;
  /** 特性开关 */
  features?: Record<string, boolean>;
}

/** 远端 bot 节点能力声明（复用 HostCapabilities 结构） */
export type NodeCapabilities = HostCapabilities;
