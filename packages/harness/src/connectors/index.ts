import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError } from "../tools/input.ts";

export interface ConnectorToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
  /** 包清单声明的触发提示；harness 不内置具体连接器知识 */
  hint?: string;
}

export interface ConnectorPackageDefinition {
  id: string;
  name: string;
  kind: "notify" | "stdio";
  tools: ConnectorToolDefinition[];
}

export type ConnectorExecutor = (input: {
  connectorId: string;
  tool: string;
  input: Record<string, unknown>;
}) => Promise<{ ok: boolean; content: string; meta?: Record<string, unknown>; error?: { code: string; message: string; retryable: boolean } }>;

export interface ConnectorToolsOptions {
  /** 已启用的连接器 id；null/undefined 表示全部启用，空数组表示全部关闭 */
  enabledIds?: string[] | null;
}

/**
 * 从连接器包清单生成工具。与技能工具一样直接注册，绕过 enabledTools；
 * 可见性只由 enabledIds（每 Bot 连接器开关）决定。
 */
export function createConnectorTools(
  packages: ConnectorPackageDefinition[],
  executor: ConnectorExecutor,
  options: ConnectorToolsOptions = {},
): Tool[] {
  const enabledIds = options.enabledIds ?? null;
  const tools: Tool[] = [];
  for (const pkg of packages) {
    if (enabledIds && !enabledIds.includes(pkg.id)) continue;
    for (const raw of pkg.tools) {
      const def = raw;
      tools.push({
        name: def.name,
        description: def.description,
        risk: def.risk,
        idempotent: def.idempotent,
        ...(def.risk === "read" ? { parallelSafe: true } : {}),
        inputSchema: def.inputSchema,
        async run(input: unknown): Promise<ToolResult> {
          try {
            const args = asObject(input);
            const result = await executor({ connectorId: pkg.id, tool: def.name, input: args });
            return {
              ok: result.ok,
              content: result.content,
              ...(result.meta ? { meta: result.meta } : {}),
              ...(result.error ? { error: result.error } : {}),
            };
          } catch (caught) {
            if (caught instanceof InputError) return fail("INVALID_INPUT", caught.message);
            return fail(
              "CONNECTOR_CALL_FAILED",
              caught instanceof Error ? caught.message : String(caught),
            );
          }
        },
      });
    }
  }
  return tools;
}

/** 只收集包清单显式声明的 hint；不按工具名硬编码任何连接器的触发词。 */
export function connectorHintText(packages: ConnectorPackageDefinition[]): string {
  return packages
    .flatMap((pkg) => pkg.tools.map((tool) => tool.hint?.trim() ?? ""))
    .filter(Boolean)
    .join("\n")
    .slice(0, 2_000);
}
