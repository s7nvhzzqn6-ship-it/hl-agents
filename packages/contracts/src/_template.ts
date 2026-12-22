/**
 * 两类模板契约：
 * - BotTemplate：创建 Bot 时套用的可复用配置（按 ownerUserId 隔离）
 * - RemoteBotTemplate：部署远端实例时随 worker 下发的能力声明（owner/admin 全局）
 * - TemplateArchiveManifest：zip 模板包内的 manifest.json，一个 json 记录配置与资源清单
 */

/** 远端 Bot 实例的能力开关；当前仅 tools 在轻量 worker 上即时生效 */
export type RemoteBotCapability =
  | "tools"
  | "skills"
  | "mcp"
  | "connectors"
  | "codeAgent"
  | "computer"
  | "remoteHost"
  | "learning";

export const REMOTE_BOT_CAPABILITIES: readonly RemoteBotCapability[] = [
  "tools", "skills", "mcp", "connectors", "codeAgent", "computer", "remoteHost", "learning",
];

export interface RemoteBotTemplate {
  id: string;
  name: string;
  description?: string;
  capabilities: RemoteBotCapability[];
  /** 单调递增版本号；更新模板后可用于同步到已部署 Bot */
  version: number;
  builtin?: boolean;
  createdAt: number;
  updatedAt: number;
}

/**
 * Bot 模板的可复用配置。
 * 只含能力/人格/UI 形态；不含名字/头像/分组/目录/workspaceEnv/凭证/ownerUserId。
 */
export interface BotTemplateConfig {
  model?: string;
  reasoningEffort?: string;
  maxSteps?: number;
  maxToolCalls?: number;
  contextChars?: number;
  enabledTools?: string[];
  enabledSkills?: string[];
  enabledSkillsWsl?: string[];
  enabledSkillsRemote?: string[];
  enabledMcpServers?: string[];
  enabledMcpTools?: string[];
  enabledConnectors?: string[];
  codeAgent?: unknown;
  codeAgentCapabilities?: unknown;
  codeAgentCapabilitiesWsl?: unknown;
  codeAgentCapabilitiesRemote?: unknown;
  soul?: string;
  ui?: { kind?: string; settingsTabs?: string[] };
}

export interface BotTemplate {
  id: string;
  name: string;
  description?: string;
  ownerUserId?: string;
  config: BotTemplateConfig;
  createdAt: number;
  updatedAt: number;
}

export type TemplateArchiveKind = "bot" | "deploy";

export interface TemplateArchiveSkillRef {
  name: string;
  dir: string;
  sha256: string;
}

export interface TemplateArchiveConnectorRef {
  id: string;
  dir: string;
  sha256: string;
}

export interface TemplateArchiveMcpServer {
  name: string;
  config: Record<string, unknown>;
  bundledFiles: Array<{ archivePath: string; originalPath: string }>;
  redactedFields: string[];
}

export interface TemplateArchiveRequirements {
  models: string[];
  vaultRefs: string[];
  hostFeatures: string[];
  externalRefs: string[];
}

/** manifest.json 的完整结构；导入时按白名单严格校验 */
export interface TemplateArchiveManifest {
  schemaVersion: 1;
  kind: TemplateArchiveKind;
  appVersion?: string;
  exportedAt?: string;
  template: {
    name: string;
    description?: string;
    config?: BotTemplateConfig;
    capabilities?: RemoteBotCapability[];
  };
  resources: {
    skills: TemplateArchiveSkillRef[];
    connectors: TemplateArchiveConnectorRef[];
    mcpServers: TemplateArchiveMcpServer[];
  };
  requirements: TemplateArchiveRequirements;
  warnings: string[];
}

export interface TemplateImportConflict {
  type: "skill" | "connector" | "mcp" | "template";
  name: string;
  detail: string;
}

export interface TemplateImportPreview {
  kind: TemplateArchiveKind;
  name: string;
  description?: string;
  summary: string;
  resources: {
    skills: string[];
    connectors: string[];
    mcpServers: string[];
  };
  requirements: TemplateArchiveRequirements;
  warnings: string[];
  conflicts: TemplateImportConflict[];
}

export interface TemplateImportResult {
  ok: boolean;
  templateId: string;
  kind: TemplateArchiveKind;
  imported: {
    skills: string[];
    connectors: string[];
    mcpServers: string[];
  };
  skipped: Array<{ type: string; name: string; reason: string }>;
  warnings: string[];
}
