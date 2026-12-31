import type { Tool } from "./types.ts";

/**
 * 插件契约（v2 应用型插件，向下兼容 v1 工具级插件）。
 *
 * 插件只向宿主提交"声明"——manifest（工具、UI、uiApi、提示词与权限声明）。
 * 宿主按 manifest 校验并注入工具/提示词；v2 插件后端运行在独立子进程中
 * （见 @hl/plugin-sdk 的 stdio JSON-RPC 协议），插件崩溃/挂死由宿主 Supervisor 隔离。
 * 旧 v1 记录（无 schemaVersion / runtime）仍走连接器执行器，行为不变。
 */

export type PluginPermission =
  | { kind: "tools"; names: string[] }
  | { kind: "fs"; roots: string[] }
  | { kind: "network"; hosts: string[] };

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
  hint?: string;
}

export interface PluginUiContribution {
  /** 承载方式：内置默认 component，外置默认 iframe；显式声明优先（不做按来源硬限制） */
  mode?: "component" | "iframe";
  /** component：前端注册表 id；iframe：相对插件目录的入口文件，如 ui/index.html */
  entry?: string;
  title?: string;
}

export interface PluginContributes {
  tools?: PluginToolDefinition[];
  promptSection?: string;
  ui?: PluginUiContribution;
  /** 插件 UI 允许调用的 RPC 方法白名单 */
  uiApi?: string[];
}

export interface PluginRuntimeSpec {
  command: string;
  args?: string[];
}

export interface PluginTimeouts {
  /** 工具调用超时（毫秒），上限 120000 */
  toolMs?: number;
  /** UI RPC 超时（毫秒），上限 30000 */
  uiMs?: number;
}

export interface PluginManifest {
  /** 2 表示应用型插件（进程运行时 + UI 贡献）；缺省为 v1 工具级插件 */
  schemaVersion?: 2;
  /** 全局唯一 id，小写字母/数字/连字符 */
  id: string;
  /** 展示名（v2） */
  name?: string;
  version: string;
  description: string;
  /** 图标名（lucide 图标或前端映射 token） */
  icon?: string;
  /** 子进程启动方式（v2 外置插件相对插件目录；内置插件由宿主解析） */
  runtime?: PluginRuntimeSpec;
  /** 能力上限声明；不是授权凭证，仍需宿主按信任策略校验 */
  permissions: PluginPermission[];
  /** v2 声明式贡献 */
  contributes?: PluginContributes;
  timeouts?: PluginTimeouts;
}

/** 插件的一次激活产物：工具 + 提示词；不含凭据/触发器/路由（见顶部非目标） */
export interface PluginContribution {
  tools?: Tool[];
  promptSection?: string;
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
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const UI_API_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const DEFAULT_MAX_TOOLS = 64;
export const PLUGIN_PROMPT_SECTION_MAX = 4_000;
export const PLUGIN_TOOL_TIMEOUT_MAX_MS = 120_000;
export const PLUGIN_UI_TIMEOUT_MAX_MS = 30_000;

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
  const seenTools = new Set<string>();
  for (const tool of tools) {
    if (!toolsDeclared.has(tool.name)) {
      violations.push("tool " + tool.name + " not declared in permissions");
    }
    if (!TOOL_NAME_PATTERN.test(tool.name ?? "")) {
      violations.push("invalid tool name: " + tool.name);
    }
    if (seenTools.has(tool.name)) violations.push("duplicate tool name: " + tool.name);
    seenTools.add(tool.name);
  }

  // v2 声明校验：uiApi、ui、timeouts、promptSection
  const contributes = manifest.contributes;
  if (contributes) {
    const seenApi = new Set<string>();
    for (const method of contributes.uiApi ?? []) {
      if (typeof method !== "string" || !UI_API_PATTERN.test(method)) {
        violations.push("invalid uiApi method: " + String(method));
        continue;
      }
      if (seenApi.has(method)) violations.push("duplicate uiApi method: " + method);
      seenApi.add(method);
    }
    const ui = contributes.ui;
    if (ui) {
      if (ui.mode !== undefined && ui.mode !== "component" && ui.mode !== "iframe") {
        violations.push("invalid ui mode: " + String(ui.mode));
      }
      if (ui.entry !== undefined && (typeof ui.entry !== "string" || !ui.entry.trim())) {
        violations.push("invalid ui entry");
      }
    }
  }

  const promptSection = contribution.promptSection ?? contributes?.promptSection ?? "";
  if (typeof promptSection === "string" && promptSection.length > PLUGIN_PROMPT_SECTION_MAX) {
    violations.push("promptSection too long");
  }

  const timeouts = manifest.timeouts;
  if (timeouts) {
    if (
      timeouts.toolMs !== undefined &&
      (typeof timeouts.toolMs !== "number" || !Number.isFinite(timeouts.toolMs) || timeouts.toolMs <= 0 || timeouts.toolMs > PLUGIN_TOOL_TIMEOUT_MAX_MS)
    ) {
      violations.push("invalid tool timeout");
    }
    if (
      timeouts.uiMs !== undefined &&
      (typeof timeouts.uiMs !== "number" || !Number.isFinite(timeouts.uiMs) || timeouts.uiMs <= 0 || timeouts.uiMs > PLUGIN_UI_TIMEOUT_MAX_MS)
    ) {
      violations.push("invalid ui timeout");
    }
  }

  return { ok: violations.length === 0, violations };
}
