import type { Tool } from "./types.ts";

/**
 * 工具级插件契约（v1）。
 *
 * 插件只向宿主提交"数据"——工具、提示词片段、触发器声明与权限声明。
 * 核心负责消费这些数据：注册工具、注入提示词、执行凭据注入、脱敏输出。
 * 插件永远拿不到 BotManager 或明文凭据。
 *
 * 非目标（v1）：插件注册 HTTP 路由 / WebSocket / 桌面桥接；插件自带常驻进程；
 * Provider 扩展；第三方沙箱市场。这些能力仍走编译期装配。
 */

export type PluginPermission =
  | { kind: "tools"; names: string[] }
  | { kind: "fs"; roots: string[] }
  | { kind: "network"; hosts: string[] }
  | { kind: "vault"; refs: string[] };

export interface PluginManifest {
  /** 全局唯一 id，小写字母/数字/连字符 */
  id: string;
  version: string;
  description: string;
  /** 能力上限声明；不是授权凭证，仍需宿主按信任策略校验 */
  permissions: PluginPermission[];
}

/** 触发器声明：交给宿主现有调度器消费，插件不自己起定时器 */
export interface TriggerSpec {
  kind: "cron" | "file" | "webhook";
  /** cron 表达式 / 文件 glob / webhook 标识，由宿主校验 */
  expr: string;
  /** 触发时下发的 Bot 指令 */
  prompt: string;
}

/**
 * 插件的一次激活产物。
 * credentials 只声明"需要哪些 vault 引用、注入到哪个工具参数路径"，
 * 由宿主在执行工具前解析并注入，插件本身不接触明文。
 */
export interface PluginContribution {
  tools?: Tool[];
  promptSection?: string;
  triggers?: TriggerSpec[];
  credentials?: Record<string, string[]>; // tool name -> vault:// 引用列表
}

export interface Plugin {
  readonly manifest: PluginManifest;
  activate(): PluginContribution | Promise<PluginContribution>;
  /** 无状态重激活：不实现则宿主走 deactivate → activate */
  update?(): PluginContribution | Promise<PluginContribution>;
  deactivate?(): Promise<void>;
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
  /** 已显式信任的插件 id；未列入者不得声明 fs/network/vault 权限 */
  trustedIds?: readonly string[];
  maxTools?: number;
  maxCredentialRefs?: number;
}

export interface PermissionReport {
  ok: boolean;
  violations: string[];
}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const VAULT_REF_PATTERN = /^vault:\/\/[^\s]+$/;
const DEFAULT_MAX_TOOLS = 64;
const DEFAULT_MAX_CREDENTIAL_REFS = 16;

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
  const vaultDeclared = new Set<string>();
  const sensitive = new Set<PluginPermission["kind"]>();

  for (const permission of manifest.permissions ?? []) {
    switch (permission.kind) {
      case "tools":
        for (const name of permission.names ?? []) toolsDeclared.add(name);
        break;
      case "vault":
        sensitive.add("vault");
        for (const ref of permission.refs ?? []) vaultDeclared.add(ref);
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
  for (const ref of vaultDeclared) {
    if (!VAULT_REF_PATTERN.test(ref)) violations.push("invalid vault ref: " + ref);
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

  // 凭据引用必须落在 vault 权限内，且总量受限
  let credentialCount = 0;
  for (const refs of Object.values(contribution.credentials ?? {})) {
    for (const ref of refs) {
      credentialCount += 1;
      if (!vaultDeclared.has(ref)) {
        violations.push("credential " + ref + " not declared in permissions");
      }
    }
  }
  const maxRefs = policy.maxCredentialRefs ?? DEFAULT_MAX_CREDENTIAL_REFS;
  if (credentialCount > maxRefs) {
    violations.push("too many credential refs: " + credentialCount + " > " + maxRefs);
  }

  return { ok: violations.length === 0, violations };
}
