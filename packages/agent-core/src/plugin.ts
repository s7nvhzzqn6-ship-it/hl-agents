import type { Tool } from "./types.ts";

/**
 * 工具级插件契约（v1）。
 *
 * 插件只向宿主提交"数据"——工具、提示词片段与权限声明。
 * 核心负责消费这些数据：注册工具、注入提示词。
 * 插件永远拿不到 BotManager；需要凭据的能力应走 MCP（原生支持 vault 注入）。
 *
 * 非目标（v1）：插件注册 HTTP 路由 / WebSocket / 桌面桥接；插件自带常驻进程；
 * Provider 扩展；第三方沙箱市场。这些能力仍走编译期装配。
 */

export type PluginPermission =
  | { kind: "tools"; names: string[] }
  | { kind: "fs"; roots: string[] }
  | { kind: "network"; hosts: string[] };

export interface PluginManifest {
  /** 全局唯一 id，小写字母/数字/连字符 */
  id: string;
  version: string;
  description: string;
  /** 能力上限声明；不是授权凭证，仍需宿主按信任策略校验 */
  permissions: PluginPermission[];
}

/** 插件的一次激活产物：工具 + 提示词；不含凭据/触发器/路由（见顶部非目标） */
export interface PluginContribution {
  tools?: Tool[];
  promptSection?: string;
}

/** 宿主侧对每个 Bot 聚合出的运行时视图，供 runtime 装配工具集使用 */
export interface ToolSource {
  readonly pluginId: string;
  tools(): Tool[];
  promptSection(): string;
  fingerprint(): string;
  onChanged?(listener: () => void): () => void;
}

export interface TrustPolicy {
  /** 已显式信任的插件 id；未列入者不得声明 fs/network 敏感权限 */
  trustedIds?: readonly string[];
  maxTools?: number;
}

export interface PermissionReport {
  ok: boolean;
  violations: string[];
}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const DEFAULT_MAX_TOOLS = 64;

/**
 * 校验插件清单 + 激活产物是否落在声明的权限与信任策略内。
 * 纯函数，无副作用；安装/激活前由宿主调用，违规则拒绝加载。
 */
export function checkPluginPermissions(
  manifest: PluginManifest,
  contribution: PluginContribution,
  policy: TrustPolicy = {},
): PermissionReport {
  const violations: string[] = [];
  const trusted = new Set(policy.trustedIds ?? []);
  const isTrusted = trusted.has(manifest.id);

  if (!ID_PATTERN.test(manifest.id ?? "")) {
    violations.push("invalid plugin id");
  }
  if (typeof manifest.version !== "string" || !manifest.version.trim()) {
    violations.push("missing plugin version");
  }

  const toolsDeclared = new Set<string>();
  const sensitive = new Set<PluginPermission["kind"]>();

  for (const permission of manifest.permissions ?? []) {
    switch (permission.kind) {
      case "tools":
        for (const name of permission.names ?? []) toolsDeclared.add(name);
        break;
      case "fs":
      case "network":
        sensitive.add(permission.kind);
        break;
      default:
        violations.push("unknown permission kind");
    }
  }

  if (sensitive.size > 0 && !isTrusted) {
    violations.push("plugin " + manifest.id + " declares sensitive permissions but is not trusted");
  }
  // 激活产物不得超出声明：工具名必须落在 tools 权限内
  const tools = contribution.tools ?? [];
  const maxTools = policy.maxTools ?? DEFAULT_MAX_TOOLS;
  if (tools.length > maxTools) violations.push("too many tools: " + tools.length + " > " + maxTools);
  for (const tool of tools) {
    if (!toolsDeclared.has(tool.name)) {
      violations.push("tool " + tool.name + " not declared in permissions");
    }
  }

  return { ok: violations.length === 0, violations };
}