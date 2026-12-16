import {
  connectorHintText,
  createConnectorTools,
  createSkillTools,
  type ConnectorPackageDefinition,
  type SkillAuthor,
  type SkillRegistry,
} from "@hl/harness";
import type { Tool } from "@hl/agent-core";

/**
 * 能力统一适配层（P1 实作）。
 *
 * 三套能力（MCP / Skills / Connectors）此前在 createRuntime 里各写一段装配逻辑，
 * 且工具注册通道不同（MCP/连接器受 enabledTools 白名单，技能绕过）。
 * 本模块把每套能力归一为"贡献"：按通道分类的工具 + 提示词片段 + 指纹。
 * createRuntime 只负责聚合这些贡献并填入 HarnessOptions，不再内联各能力细节。
 *
 * 新增能力时：在此登记一个贡献项，createRuntime 无需改动。
 */

export type ToolChannel = "extra" | "skill" | "connector";

export interface CapabilityContribution {
  readonly id: string;
  /** 按注册通道分类的工具 */
  tools: Partial<Record<ToolChannel, Tool[]>>;
  /** 进入 system prompt 的片段 */
  promptSection: string;
  /** 该能力当前状态的指纹（用于 prompt 缓存键） */
  fingerprint: string;
}

export interface CapabilityInputs {
  botId: string;
  codeOnly: boolean;
  mcpTools: Tool[];
  skillRegistry: SkillRegistry;
  effectiveSkills: string[];
  skillAuthor: SkillAuthor;
  connectorPackages: ConnectorPackageDefinition[];
  connectorCall: (input: { connectorId: string; tool: string; input: Record<string, unknown> }) => Promise<{
    ok: boolean; content: string;
    meta?: Record<string, unknown>;
    error?: { code: string; message: string; retryable: boolean };
  }>;
  enabledConnectors?: string[] | null;
  pluginTools: Tool[];
  pluginPrompt: string;
}

/** 收集一个 Bot 的全部能力贡献；codeOnly 模式统一跳过 skills/MCP/connectors/plugin */
export function collectCapabilities(input: CapabilityInputs): CapabilityContribution[] {
  if (input.codeOnly) return [];
  const out: CapabilityContribution[] = [];

  // MCP：进入 extraTools（受 enabledTools 白名单）
  out.push({
    id: "mcp",
    tools: { extra: input.mcpTools },
    promptSection: "",
    fingerprint: "mcp:" + input.mcpTools.map((t) => t.name).sort().join(","),
  });

  // Skills：进入 skillTools（绕过 enabledTools 白名单，由 enabledSkills 决定可见性）
  const skillTools = createSkillTools(input.skillRegistry, {
    enabledIds: input.effectiveSkills,
    author: input.skillAuthor,
  });
  out.push({
    id: "skills",
    tools: { skill: skillTools },
    promptSection: input.skillRegistry.menuText(input.effectiveSkills),
    fingerprint: "skills:" + input.effectiveSkills.join(","),
  });

  // Connectors：进入 connectorTools（受 enabledTools 白名单），提示词按已启用包生成
  const activePackages =
    input.enabledConnectors === undefined
      ? input.connectorPackages
      : input.connectorPackages.filter((p) => input.enabledConnectors!.includes(p.id));
  const connectorTools = createConnectorTools(activePackages, input.connectorCall, {
    enabledIds: input.enabledConnectors ?? null,
  });
  out.push({
    id: "connectors",
    tools: { connector: connectorTools },
    promptSection: connectorHintText(activePackages),
    fingerprint: "connectors:" + activePackages.map((p) => p.id).sort().join(","),
  });

  // 插件：作为 extra 工具注入，提示词并入 system prompt
  out.push({
    id: "plugin",
    tools: { extra: input.pluginTools },
    promptSection: input.pluginPrompt,
    fingerprint: "plugin:" + input.pluginTools.map((t) => t.name).sort().join(","),
  });

  return out;
}

/** 聚合贡献：按通道合并工具、拼接提示词、汇总指纹 */
export function aggregateCapabilities(contributions: readonly CapabilityContribution[]): {
  tools: Record<ToolChannel, Tool[]>;
  promptSection: string;
  fingerprint: string;
} {
  const tools: Record<ToolChannel, Tool[]> = { extra: [], skill: [], connector: [] };
  const prompts: string[] = [];
  const fingerprints: string[] = [];
  for (const contribution of contributions) {
    for (const channel of ["extra", "skill", "connector"] as const) {
      tools[channel].push(...(contribution.tools[channel] ?? []));
    }
    if (contribution.promptSection) prompts.push(contribution.promptSection);
    fingerprints.push(contribution.fingerprint);
  }
  return {
    tools,
    promptSection: prompts.filter(Boolean).join("\n"),
    fingerprint: fingerprints.join("|"),
  };
}
