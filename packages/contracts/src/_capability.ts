import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的capability 契约（纯类型/运行时值按域分组）。 */

export type CodeAgentProvider = "pi" | "codebuddy" | "claude" | "codex";

export type CodeAgentPermission = "read-only" | "workspace-write";

export type CodeAgentStatus = "not-installed" | "needs-auth" | "ready" | "error";

export interface CodeAgentSettings {
  provider: CodeAgentProvider;
  /** 自由文本；写入时通过 session/set_config_option 应用。留空用全局默认 */
  model?: string;
  permission: CodeAgentPermission;
  /** 全权委托：不再注入 Skills/MCP/连接器，提示词要求尽量把事情派给执行手；内置读写工具仍保留 */
  codeOnly?: boolean;
}

/** 执行手能力白名单：undefined 表示沿用执行手自身默认，空数组表示全部关闭 */
export interface CodeAgentCapabilitySettings {
  tools?: string[];
  mcpServers?: string[];
  skills?: string[];
}

/**
 * 执行手的全局默认配置（按 provider 一份）。
 * 敏感值一律不落这里：apiKeyRef 是 Vault 条目引用，明文只在拉起进程时解析。
 */
export interface CodeAgentProviderConfig {
  provider: CodeAgentProvider;
  /** Vault 引用，形如 vault://<id>/<field>；留空表示沿用 CLI 自己的登录态 */
  apiKeyRef?: string;
  /** pi: 模型 provider id（deepseek / openai / google ...）；codebuddy 不用 */
  modelProvider?: string;
  /** 自定义端点；pi 写进 models.json，codebuddy 走环境变量 */
  baseUrl?: string;
  /** 全局默认模型；Bot 端 codeAgent.model 可覆盖 */
  defaultModel?: string;
  /** 单个编码任务的总时长上限（秒）；留空用默认 600 */
  taskTimeoutSeconds?: number;
  /** 连续无进展多久判定卡死（秒）；留空用默认 180 */
  idleTimeoutSeconds?: number;
  /** codebuddy 自动切换的备用模型 */
  fallbackModel?: string;
  /** pi: off/minimal/low/medium/high/xhigh/max */
  thinking?: string;
  /** codebuddy: iOA / external / internal / selfhosted，或 api-key */
  authMethod?: string;
  /** codebuddy: 中国版 internal、iOA 版 ioa、海外留空 */
  internetEnvironment?: string;
  /** codebuddy: 命令是否跑在隔离层 */
  sandbox?: boolean;
  /** 全局默认工具白名单；undefined 用执行手默认，空数组表示全部关闭 */
  tools?: string[];
  /** 全局默认 MCP server 名单；undefined 用执行手默认，空数组表示全部关闭 */
  mcpServers?: string[];
  /** 全局默认技能名单；undefined 用执行手默认，空数组表示全部关闭 */
  skills?: string[];
  /** 额外环境变量（非敏感），如 PI_ACP_ENABLE_EMBEDDED_CONTEXT */
  extraEnv?: Record<string, string>;
  updatedAt?: number;
}

/** 给前端的配置视图：只有「是否配置」，绝不回显密钥明文 */
export interface CodeAgentConfigView extends CodeAgentProviderConfig {
  hasApiKey: boolean;
  /** 从 Vault 条目元数据取的可提示信息，如条目标题 */
  apiKeyLabel?: string;
  /** 配置是否已在运行实例中生效 */
  effective: boolean;
}

export interface CodeAgentProviderView {
  provider: CodeAgentProvider;
  label: string;
  status: CodeAgentStatus;
  version?: string;
  binaryPath?: string;
  supportsReadOnly: boolean;
  /** 是否把 fs/terminal 操作代理给客户端；决定路径守卫是否真正生效 */
  routesFs: boolean;
  /** 宿主可下发的工具白名单清单；空数组表示该执行手不支持 */
  tools: string[];
  /** 宿主能否强制限定 MCP / Skills；不能时 UI 直接说明原因 */
  supportsMcp: boolean;
  supportsSkills: boolean;
  mcpUnsupportedReason?: string;
  skillsUnsupportedReason?: string;
  hint?: string;
}

export type SkillOrigin = "managed" | "local" | "builtin";
export type SkillSourceKind = "github" | "git" | "archive" | "file" | "local" | "authored" | "imported";

export interface SkillSourceView {
  kind: SkillSourceKind;
  url: string;
  ref?: string;
  subdir?: string;
}

export interface SkillVersionView {
  /** Git 来源的 commit；压缩包来源为空 */
  commit?: string;
  /** SKILL.md 内容摘要，用于检测本地改动 */
  contentHash?: string;
}

/** 技能列表项：不含正文，供列表与开关使用 */
export interface SkillSummaryView {
  name: string;
  description: string;
  triggers: string[];
  userInvocable: boolean;
  /** 菜单里的一行触发说明（≤20 字） */
  whenToUse: string;
  origin: SkillOrigin;
  source?: SkillSourceView;
  version?: SkillVersionView;
  installedAt?: string;
  updatedAt?: string;
  /** 用户改过正文，更新时需确认 */
  userEdited: boolean;
  /** 可手动编辑（仅受管安装） */
  editable: boolean;
  /** 可卸载（仅受管安装） */
  removable: boolean;
  /** 启用该技能的 Bot 数 */
  enabledBots: number;
  /** 自建技能的作者 Bot id；只有作者默认可见 */
  authoredBy?: string;
  /** 已探测到远端有更新 */
  updateAvailable?: boolean;
}

export interface SkillView extends SkillSummaryView {
  /** SKILL.md 原文（含 frontmatter） */
  content: string;
  /** 去掉 frontmatter 的正文 */
  body: string;
  /** 技能目录绝对路径 */
  dir: string;
}

export interface SkillLibraryView {
  skills: SkillSummaryView[];
  localDirs: string[];
  warnings: string[];
  scannedAt: string;
}

/** 按运行环境分组的技能库：windows 用宿主目录，wsl 用发行版内目录，remote 用远端目录 */
export interface SkillLibrariesView {
  windows: SkillLibraryView;
  wsl: SkillLibraryView;
  /** remote 环境技能库；未选远端连接时为空视图 */
  remote: SkillLibraryView;
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  /** 宿主是否可用 WSL；不可用时 wsl 为空视图 */
  wslSupported: boolean;
  /** 实际使用的发行版名 */
  wslDistro?: string;
  /** 是否可用远端环境 */
  remoteSupported: boolean;
}

/** 按运行环境分组的执行手探测结果 */
export interface CodeAgentProvidersView {
  windows: CodeAgentProviderView[];
  wsl: CodeAgentProviderView[];
  /** remote 环境执行手探测结果；未选远端连接时为空数组 */
  remote: CodeAgentProviderView[];
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  /** 宿主是否可用 WSL；不可用时 wsl 为空数组 */
  wslSupported: boolean;
  /** 实际使用的发行版名 */
  wslDistro?: string;
  /** 是否可用远端环境 */
  remoteSupported: boolean;
}

export interface SkillUpdateView {
  name: string;
  current?: SkillVersionView;
  latest?: SkillVersionView;
  changed: boolean;
  error?: string;
}

export interface SkillInstallPreviewView {
  skills: SkillSummaryView[];
  warnings: string[];
}

export interface SkillInstallResultView {
  installed: SkillSummaryView[];
  skipped: Array<{ name: string; reason: string }>;
  warnings: string[];
}

/** MCP server 配置来源：config.yaml 只读基线 / 页面管理 */
export type McpServerSource = "config" | "dir" | "web";
export type McpTransportKind = "stdio" | "http";
export type McpServerState = "connected" | "connecting" | "error" | "disabled";

export interface McpToolView {
  /** 内部名：mcp.<server>.<tool> */
  name: string;
  /** server 侧原始工具名 */
  rawName: string;
  description?: string;
  risk: "write" | "destructive";
}

/** MCP server 列表项；env/headers 只回 key，不回传明文 */
export interface McpServerView {
  name: string;
  transport: McpTransportKind;
  source: McpServerSource;
  enabled: boolean;
  /** Web 配置覆盖了 config.yaml 的同名条目 */
  overridden: boolean;
  state: McpServerState;
  tools: McpToolView[];
  toolCount: number;
  lastError?: string;
  lastConnectedAt?: string;
  lastRefreshAt?: string;
  /** 有多少 Bot 会看到该 server 的工具（enabledTools 为 undefined 或包含工具名） */
  enabledBots: number;
  envKeys: string[];
  headerKeys: string[];
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  timeoutMs?: number;
  allowTools?: string[];
  denyTools?: string[];
  allowDestructive?: boolean;
  allowPrivate?: boolean;
}

export interface McpTestResultView {
  ok: boolean;
  tools: McpToolView[];
  error?: string;
}

/** 预设目录字段：模板字符串里的 {{key}} 由用户填写 */
export interface McpCatalogField {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
}

/** 一条 MCP 预设；config 里的 {{key}} 会被字段值替换 */
export interface McpCatalogEntry {
  id: string;
  /** 默认 server 名，需符合 name 规则 */
  name: string;
  title: string;
  description: string;
  transport: McpTransportKind;
  config: Record<string, unknown>;
  fields: McpCatalogField[];
  docs?: string;
}

/** 从其它客户端配置里发现的一个 server */
export interface McpImportServerView {
  name: string;
  transport: McpTransportKind;
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  /** 当前已存在同名 server（导入后成为页面配置覆盖） */
  exists: boolean;
}

export interface McpImportSourceView {
  path: string;
  label: string;
  servers: McpImportServerView[];
  error?: string;
}

export interface McpImportResultView {
  servers: McpServerView[];
  imported: string[];
  skipped: Array<{ name: string; reason: string }>;
}

/** 自学习状态：单个 Bot 维度，供 Bot 设置页排查和回滚 */
