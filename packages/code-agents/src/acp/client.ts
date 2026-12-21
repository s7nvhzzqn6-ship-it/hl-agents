import type { CodeAgentPermission } from "@hl/contracts";
import type { CodeAgentAdapter } from "../adapters.ts";
import { binaryPath } from "../install.ts";
import { createWorkspaceFs } from "./fs.ts";
import type { ApprovalPolicy } from "./permission.ts";
import { AcpRpcError, AcpTransport } from "./transport.ts";
import { agentRuntimeEnv, runtimePath, type AgentRuntimeEnv } from "../wsl-runtime.ts";

const PROTOCOL_VERSION = 1;

export interface SessionConfigOption {
  id?: string;
  configId?: string;
  name?: string;
  description?: string;
  currentValue?: string;
  value?: string;
  options?: Array<{ value?: string; name?: string; id?: string }>;
}

export interface SessionModeState {
  currentModeId?: string;
  availableModes?: Array<{ id?: string; name?: string; description?: string }>;
}

export interface NewSessionResult {
  sessionId: string;
  configOptions?: SessionConfigOption[];
  modes?: SessionModeState;
}

export interface AgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: Record<string, unknown>;
  mcpCapabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CodeAgentClientOptions {
  adapter: CodeAgentAdapter;
  workspace: string;
  permission: CodeAgentPermission;
  model?: string;
  policy: ApprovalPolicy;
  onUpdate?: (update: Record<string, unknown>) => void;
  onStderr?: (text: string) => void;
  /** 续聊：优先 session/load，失败再 session/new */
  resumeSessionId?: string;
  /** 宿主注入的额外环境变量（凭据、pi 配置目录等），优先级高于 adapter.env */
  extraEnv?: Record<string, string>;
  /** 宿主按 Bot 追加给执行手的启动参数（如 codebuddy 的 --tools / --mcp-config） */
  agentArgs?: string[];
  /** 会话级配置项（thinking / sandbox 等），通过 session/set_config_option 应用 */
  configOptions?: Record<string, string>;
  /** 执行手运行环境；wsl 时在 Linux 中启动 */
  runtime?: AgentRuntimeEnv;
}

export interface PromptResult {
  stopReason: string;
  usage?: unknown;
  text: string;
}

export class AuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthRequiredError";
  }
}

export class CodeAgentClient {
  private textChunks: string[] = [];
  private usage: unknown;
  private readonly transport: AcpTransport;
  private readonly options: CodeAgentClientOptions;
  readonly session: NewSessionResult;
  readonly capabilities: AgentCapabilities;

  private constructor(
    transport: AcpTransport,
    options: CodeAgentClientOptions,
    session: NewSessionResult,
    capabilities: AgentCapabilities,
  ) {
    this.transport = transport;
    this.options = options;
    this.session = session;
    this.capabilities = capabilities;
  }

  static async start(options: CodeAgentClientOptions): Promise<CodeAgentClient> {
    const { adapter } = options;
    const workspaceFs = createWorkspaceFs(options.workspace, {
      readOnly: options.permission === "read-only",
    });
    let self: CodeAgentClient | undefined;

    const runtime = options.runtime ?? agentRuntimeEnv("windows");
    const extraEnv = { ...(adapter.env ?? {}), ...(options.extraEnv ?? {}) };
    const transport = new AcpTransport({
      exe: binaryPath(adapter, runtime),
      args: [...adapter.args, ...(options.agentArgs ?? [])],
      cwd: options.workspace,
      env: { ...process.env, ...extraEnv },
      runtime,
      // 只有显式设置的键需要送进 WSL；process.env 里其余变量由发行版自己提供
      envKeys: Object.keys(extraEnv),
      onStderr: options.onStderr,
      onNotification: (method, params) => {
        if (method !== "session/update") {
          options.onStderr?.(`[acp] unhandled notification: ${method}\n`);
          return;
        }
        const update = (params.update ?? {}) as Record<string, unknown>;
        // initialize/session/new 阶段也可能推送 usage_update，此时 self 尚未赋值
        if (update.sessionUpdate === "usage_update" && self) self.usage = update;
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && typeof content.text === "string") {
            self?.pushText(content.text);
          }
        }
        options.onUpdate?.(update);
      },
      onRequest: async (method, params) => {
        switch (method) {
          case "fs/read_text_file":
            return await workspaceFs.readTextFile(params);
          case "fs/write_text_file":
            return await workspaceFs.writeTextFile(params);
          case "session/request_permission": {
            const decision = await options.policy.decide({
              sessionId: params.sessionId as string | undefined,
              toolCall: params.toolCall,
              options: params.options as Array<{ optionId?: string; kind?: string }> | undefined,
            });
            if (!decision.allow) return { outcome: { outcome: "cancelled" } };
            return { outcome: { outcome: "selected", optionId: decision.optionId } };
          }
          default:
            if (method.startsWith("terminal/")) {
              throw new Error(`terminal capability is not supported: ${method}`);
            }
            throw new Error(`unsupported client method: ${method}`);
        }
      },
    });

    const initialize = (await transport.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    })) as { agentCapabilities?: AgentCapabilities } | undefined;

    const capabilities = initialize?.agentCapabilities ?? {};
    const session = await createSession(transport, options, capabilities);
    const client = new CodeAgentClient(transport, options, session, capabilities);
    self = client;
    await client.applySessionOptions();
    return client;
  }

  private async applySessionOptions(): Promise<void> {
    const { permission, adapter } = this.options;

    if (permission === "read-only" && adapter.readOnlyMode) {
      await this.setMode(adapter.readOnlyMode);
    }

    const model = this.options.model ?? adapter.defaultModel;
    if (model) {
      await this.setConfigOption("model", model);
    }

    for (const [configId, value] of Object.entries(this.options.configOptions ?? {})) {
      await this.setConfigOption(configId, value);
    }
  }

  /** 有的 provider 走 session/set_mode，有的只暴露 mode 这个 configOption，两条都试 */
  private async setMode(modeId: string): Promise<void> {
    const modes = this.session.modes?.availableModes ?? [];
    if (modes.some((mode) => mode.id === modeId)) {
      const ok = await this.tryRequest("session/set_mode", {
        sessionId: this.session.sessionId,
        modeId,
      });
      if (ok) return;
    }
    await this.setConfigOption("mode", modeId);
  }

  private async setConfigOption(configId: string, value: string): Promise<void> {
    const option = (this.session.configOptions ?? []).find(
      (entry) => (entry.id ?? entry.configId) === configId,
    );
    if (!option) {
      // 静默跳过会让续聊继续用旧 session 的模型（例如 pro），
      // 这里留痕，方便从执行手日志里判断配置到底有没有生效。
      this.options.onStderr?.(`[acp] config option ${configId} unavailable, ${value} not applied\n`);
      return;
    }
    await this.tryRequest("session/set_config_option", {
      sessionId: this.session.sessionId,
      configId,
      value,
    });
  }

  private async tryRequest(method: string, params: Record<string, unknown>): Promise<boolean> {
    try {
      await this.transport.request(method, params);
      return true;
    } catch (error) {
      // 能力缺失不算致命：记一条就继续
      this.options.onStderr?.(
        `[acp] ${method} failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return false;
    }
  }

  async prompt(text: string): Promise<PromptResult> {
    this.textChunks = [];
    const result = (await this.transport.request("session/prompt", {
      sessionId: this.session.sessionId,
      prompt: [{ type: "text", text }],
    })) as { stopReason?: string; usage?: unknown } | undefined;

    return {
      stopReason: result?.stopReason ?? "end_turn",
      usage: result?.usage ?? this.usage,
      text: this.textChunks.join("").trim(),
    };
  }

  pushText(text: string): void {
    if (text) this.textChunks.push(text);
  }

  async cancel(): Promise<void> {
    try {
      await this.transport.request("session/cancel", { sessionId: this.session.sessionId });
    } catch {
      // 取消失败就直接杀进程，由 close 兜底
    }
  }

  close(): void {
    this.transport.kill();
  }
}

async function createSession(
  transport: AcpTransport,
  options: CodeAgentClientOptions,
  capabilities: AgentCapabilities,
): Promise<NewSessionResult> {
  const resumeId = options.resumeSessionId;
  const runtime = options.runtime ?? agentRuntimeEnv("windows");
  const sessionCwd = runtimePath(options.workspace, runtime);
  if (resumeId && capabilities.loadSession) {
    try {
      const loaded = (await transport.request("session/load", {
        sessionId: resumeId,
        cwd: sessionCwd,
        mcpServers: [],
      })) as NewSessionResult | undefined;
      return { ...(loaded ?? { sessionId: resumeId }), sessionId: loaded?.sessionId ?? resumeId };
    } catch (error) {
      options.onStderr?.(`[acp] session/load failed, falling back to new: ${messageOf(error)}\n`);
    }
  }

  try {
    const created = (await transport.request("session/new", {
      cwd: sessionCwd,
      mcpServers: [],
    })) as NewSessionResult | undefined;
    if (!created?.sessionId) throw new Error("session/new returned no sessionId");
    return created;
  } catch (error) {
    if (isAuthError(error)) throw new AuthRequiredError(messageOf(error));
    throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuthError(error: unknown): boolean {
  if (error instanceof AcpRpcError) {
    const text = error.message.toLowerCase();
    return text.includes("auth") || text.includes("login") || text.includes("credential");
  }
  return false;
}
