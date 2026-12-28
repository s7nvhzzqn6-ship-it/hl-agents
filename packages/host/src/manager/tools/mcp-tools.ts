/**
 * MCP 管理工具（仅 Host 所有者/管理员名下的 Bot 注入）。
 * 让模型通过确定的工具调用安装/测试/启停 MCP，而不是用 bash 手改配置、curl API
 * 或反复 grep 日志来确认热重载。
 */
import type { McpServerView, McpTestResultView } from "@hl/contracts";
import type { Tool, ToolResult } from "@hl/agent-core";

export const MCP_LIST_TOOL = "mcp_list";
export const MCP_TEST_TOOL = "mcp_test";
export const MCP_SAVE_TOOL = "mcp_save";
export const MCP_CONTROL_TOOL = "mcp_control";

export const MCP_MANAGEMENT_TOOL_NAMES = [
  MCP_LIST_TOOL,
  MCP_TEST_TOOL,
  MCP_SAVE_TOOL,
  MCP_CONTROL_TOOL,
] as const;

interface AgentSaveResult {
  servers: McpServerView[];
  name: string;
  enabled: boolean;
  applied: boolean;
}

interface AgentActionResult {
  servers: McpServerView[];
  action: string;
  name?: string;
  applied: boolean;
}

interface Ctx {
  mcpView(): Promise<McpServerView[]>;
  mcpTest(input: unknown): Promise<McpTestResultView>;
  mcpAgentSave(
    input: Record<string, unknown>,
    options?: { enabled?: boolean; confirm?: boolean },
  ): Promise<AgentSaveResult>;
  mcpAgentAction(
    name: string,
    action: "enable" | "disable" | "restart" | "remove" | "reload",
  ): Promise<AgentActionResult>;
}

function toolError(code: string, message: string): ToolResult {
  return {
    ok: false,
    content: `${code}: ${message}`,
    error: { code, message, retryable: false },
  };
}

/** 返回给模型的错误/状态文本里遮蔽 URL 查询参数中的 key/token 等敏感值。 */
export function sanitizeMcpToolText(value: string | undefined): string | undefined {
  if (!value) return value;
  return value.replace(
    /([?&](?:key|api_?key|token|access_token|secret|password)=)[^&\s"'<>]+/gi,
    "$1***",
  );
}

function summarizeServer(server: McpServerView): Record<string, unknown> {
  return {
    name: server.name,
    transport: server.transport,
    source: server.source,
    enabled: server.enabled,
    state: server.state,
    toolCount: server.toolCount,
    enabledBots: server.enabledBots,
    ...(server.tools.length > 0
      ? { tools: server.tools.slice(0, 40).map((tool) => tool.name) }
      : {}),
    ...(server.lastError ? { lastError: sanitizeMcpToolText(server.lastError) } : {}),
    ...(server.envKeys?.length ? { envKeys: server.envKeys } : {}),
    ...(server.headerKeys?.length ? { headerKeys: server.headerKeys } : {}),
  };
}

function configProperties(): Record<string, unknown> {
  return {
    name: {
      type: "string",
      description: "server name: lowercase letters/digits/_/- (e.g. didi)",
    },
    transport: {
      type: "string",
      enum: ["http", "stdio"],
      description: "http for remote MCP URL; stdio for a local command",
    },
    url: { type: "string", description: "http MCP endpoint URL" },
    headers: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "optional HTTP headers; secret values should use vault:// references when available",
    },
    command: { type: "string", description: "stdio executable" },
    args: { type: "array", items: { type: "string" }, description: "stdio arguments" },
    env: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "stdio environment variables",
    },
    cwd: { type: "string", description: "optional absolute cwd for stdio" },
    timeoutMs: { type: "number", description: "connect/call timeout in ms (1000..120000)" },
    allowTools: { type: "array", items: { type: "string" }, description: "optional tool allowlist" },
    denyTools: { type: "array", items: { type: "string" }, description: "optional tool denylist" },
    allowDestructive: { type: "boolean", description: "allow destructive MCP tools (default false)" },
    allowPrivate: { type: "boolean", description: "allow RFC1918/private addresses (default false)" },
  };
}

export const mcpTools = {
  buildMcpTools(this: Ctx, _botId: string): Tool[] {
    return [
      {
        name: MCP_LIST_TOOL,
        description:
          "列出当前 Host 上已配置的 MCP server：名称、传输方式、来源、是否启用、连接状态、已发现工具数量与错误摘要（敏感信息已脱敏）。配置/安装 MCP 前先用它查看现有状态。",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        run: async () => {
          try {
            const servers = await this.mcpView();
            return {
              ok: true,
              content: JSON.stringify({
                servers: servers.map(summarizeServer),
              }),
            };
          } catch (error) {
            const message = sanitizeMcpToolText(error instanceof Error ? error.message : String(error)) ?? "未知错误";
            return toolError("MCP_LIST_FAILED", message);
          }
        },
      },
      {
        name: MCP_TEST_TOOL,
        description:
          "测试 MCP server 连接：传 name 测试已配置的 server，或传配置字段（name/transport/url/headers 或 command/args/env）临时试连，不会保存配置。返回是否连通、发现的工具名或脱敏后的错误原因。",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: configProperties(),
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as Record<string, unknown>;
            const name = typeof input.name === "string" ? input.name.trim() : "";
            const hasConfig =
              input.transport !== undefined ||
              input.url !== undefined ||
              input.command !== undefined ||
              Object.keys(input).some((key) => key !== "name");
            if (!hasConfig && !name) {
              return toolError("INVALID_ARGS", "name or MCP server config is required");
            }
            const result = await this.mcpTest(hasConfig ? input : { name });
            const payload = {
              ok: result.ok,
              tools: result.tools.slice(0, 50).map((tool) => tool.name),
              toolCount: result.tools.length,
              ...(result.error ? { error: sanitizeMcpToolText(result.error) } : {}),
            };
            return {
              ok: result.ok,
              content: JSON.stringify(payload),
              ...(result.ok
                ? {}
                : {
                    error: {
                      code: "MCP_TEST_FAILED",
                      message: payload.error ?? "MCP connection test failed",
                      retryable: false,
                    },
                  }),
            };
          } catch (error) {
            const message = sanitizeMcpToolText(error instanceof Error ? error.message : String(error)) ?? "未知错误";
            return toolError("MCP_TEST_FAILED", message);
          }
        },
      },
      {
        name: MCP_SAVE_TOOL,
        description:
          "创建或更新一个 MCP server 配置并尝试连接（默认保存后立即启用）。安装/配置 MCP 优先使用本工具，不要手改 config.yaml、mcp.d 或 mcp.json，也不要轮询日志。HTTP MCP 直接传 transport=http + url + headers；stdio 需显式 confirm=true。当前任务运行期间保存也可完成，新 MCP 工具从下一轮对话起可用。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            ...configProperties(),
            enabled: {
              type: "boolean",
              description: "保存后是否立即启用，默认 true；仅保存不启用传 false",
            },
            confirm: {
              type: "boolean",
              description: "stdio server 必须显式传 true，确认允许在本机执行该命令",
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as Record<string, unknown>;
            const enabled = input.enabled !== false;
            const confirm = input.confirm === true;
            const config: Record<string, unknown> = { ...input };
            delete config.enabled;
            delete config.confirm;
            const result = await this.mcpAgentSave(config, { enabled, confirm });
            const view = result.servers.find((server) => server.name === result.name);
            return {
              ok: true,
              content: JSON.stringify({
                saved: true,
                name: result.name,
                enabled: result.enabled,
                ...(view ? summarizeServer(view) : {}),
                note: "MCP 配置已保存；若当前任务仍在运行，新 MCP 工具从下一轮对话起可用，不需要再检查日志或重复读取配置。",
              }),
            };
          } catch (error) {
            const message = sanitizeMcpToolText(error instanceof Error ? error.message : String(error)) ?? "未知错误";
            return toolError("MCP_SAVE_FAILED", message);
          }
        },
      },
      {
        name: MCP_CONTROL_TOOL,
        description:
          "管理已配置的 MCP server：action=enable/disable/restart/remove 需传 name，reload 重载全部。返回操作结果与当前连接状态。安装完成后无需用 bash 检查日志。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["enable", "disable", "restart", "remove", "reload"],
            },
            name: { type: "string", description: "MCP server name（reload 时可省略）" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { action?: unknown; name?: unknown };
            const action = String(input.action ?? "");
            const name = typeof input.name === "string" ? input.name.trim() : "";
            if (!["enable", "disable", "restart", "remove", "reload"].includes(action)) {
              return toolError("INVALID_ARGS", "action must be enable/disable/restart/remove/reload");
            }
            if (action !== "reload" && !name) {
              return toolError("INVALID_ARGS", "name is required for " + action);
            }
            const result = await this.mcpAgentAction(
              name,
              action as "enable" | "disable" | "restart" | "remove" | "reload",
            );
            const view = name ? result.servers.find((server) => server.name === name) : undefined;
            return {
              ok: true,
              content: JSON.stringify({
                action: result.action,
                ...(name ? { name } : {}),
                applied: result.applied,
                ...(view ? summarizeServer(view) : { servers: result.servers.map(summarizeServer) }),
                note: action === "reload" ? "已重载全部 MCP server。" : "操作已生效；如仍在当前任务中，新工具从下一轮对话起可用。",
              }),
            };
          } catch (error) {
            const message = sanitizeMcpToolText(error instanceof Error ? error.message : String(error)) ?? "未知错误";
            return toolError("MCP_CONTROL_FAILED", message);
          }
        },
      },
    ];
  },
};

export type McpTools = {
  [K in keyof typeof mcpTools]: (
    ...args: Parameters<(typeof mcpTools)[K]>
  ) => ReturnType<(typeof mcpTools)[K]>;
};
