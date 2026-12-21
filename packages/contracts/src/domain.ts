/**
 * 领域模块契约：把"新增功能要改 10+ 处"收敛为"在领域包登记一处"。
 * host 组合根收集所有 DomainModule，自动注册路由/能力/设置字段/事件。
 * 纯类型契约，零运行时依赖。
 */

export type DomainExecutionScope = "control" | "node" | "both";

/** 通用路由描述：handler 用 unknown 签名，避免契约层依赖 node:http */
export interface DomainRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  /** 由组合根注入实际 HandlerContext 后调用 */
  handler: (ctx: unknown, url: URL) => unknown | Promise<unknown>;
}

/** 能力贡献工厂（由 capabilities 包实现，此处只声明形状） */
export interface DomainCapabilityFactory {
  id: string;
  create: (ctx: unknown) => unknown;
}

/** 设置字段声明（取代 PATCH /api/settings 的硬编码白名单） */
export interface DomainSettingsField {
  key: string;
  type: "string" | "number" | "boolean";
  default?: unknown;
}

/** 领域模块：每个 domain-* 包导出一个 */
export interface DomainModule {
  id: string;
  /** 未来控制面/节点归属标注；本次均为 control */
  execution?: DomainExecutionScope;
  routes?: readonly DomainRoute[];
  capabilities?: readonly DomainCapabilityFactory[];
  settingsSchema?: readonly DomainSettingsField[];
  /** 对外事件类型名（汇总进 HostEvent） */
  events?: readonly string[];
  /** 前端能力页 key（由 arch:check 校验存在于 PAGE_CAPABILITIES） */
  ui?: { pageKey: string };
}

/** 注册领域模块（组合根调用；避免各包直接依赖 host） */
export type DomainModuleRegistrar = (module: DomainModule) => void;
