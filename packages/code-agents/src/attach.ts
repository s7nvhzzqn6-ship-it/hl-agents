import { randomUUID } from "node:crypto";
import type { CodeAgentProvider } from "@hl/contracts";
import { adapterFor } from "./adapters.ts";
import { AuthRequiredError } from "./acp/client.ts";
import { createWorkspaceFs } from "./acp/fs.ts";
import { AcpTransport } from "./acp/transport.ts";
import { binaryPath } from "./install.ts";
import { agentRuntimeEnv, runtimePath, type AgentRuntimeEnv } from "./wsl-runtime.ts";

export interface AttachOptions {
  botId: string;
  provider: CodeAgentProvider;
  sessionId: string;
  workspace: string;
  permission: "read-only" | "workspace-write";
  model?: string;
  extraEnv?: Record<string, string>;
  /** 宿主按 Bot 追加给执行手的启动参数 */
  agentArgs?: string[];
  configOptions?: Record<string, string>;
  onEvent?: (event: Record<string, unknown>) => void;
  /** 执行手运行环境；wsl 时在 WSL Linux 中启动 */
  runtime?: AgentRuntimeEnv;
}

export interface AttachedSession {
  id: string;
  botId: string;
  provider: CodeAgentProvider;
  sessionId: string;
  workspace: string;
  startedAt: number;
  send(text: string): Promise<{ stopReason: string; text: string }>;
  cancel(): Promise<void>;
  close(): void;
  isAlive(): boolean;
}

/**
 * 终端式接管：用 session/load 在新进程里续接同一会话。
 * 这不是新会话——sessionId 不变，历史上下文由 provider 自己恢复。
 */
export async function attachSession(options: AttachOptions): Promise<AttachedSession> {
  const adapter = adapterFor(options.provider);
  if (!adapter) throw new Error("unknown provider: " + options.provider);

  const fs = createWorkspaceFs(options.workspace, {
    readOnly: options.permission === "read-only",
  });
  const id = `attach-${randomUUID().slice(0, 8)}`;
  const chunks: string[] = [];
  let transport: AcpTransport;
  let alive = true;
  let sessionId = options.sessionId;
  const runtime = options.runtime ?? agentRuntimeEnv("windows");
  const extraEnv = { ...(adapter.env ?? {}), ...(options.extraEnv ?? {}) };

  transport = new AcpTransport({
    exe: binaryPath(adapter, runtime),
    args: [...adapter.args, ...(options.agentArgs ?? [])],
    cwd: options.workspace,
    env: {
      ...process.env,
      ...extraEnv,
    },
    runtime,
    envKeys: Object.keys(extraEnv),
    onStderr: (line) =>
      options.onEvent?.({ type: "stderr", text: line.trimEnd() }),
    onNotification: (method, params) => {
      if (method !== "session/update") return;
      const update = (params.update ?? {}) as Record<string, unknown>;
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          chunks.push(content.text);
        }
      }
      options.onEvent?.({ type: "update", update });
    },
    onRequest: async (method, params) => {
      switch (method) {
        case "fs/read_text_file":
          return await fs.readTextFile(params);
        case "fs/write_text_file":
          return await fs.writeTextFile(params);
        case "session/request_permission": {
          // 终端接管期间用户就在旁边看：一律放行，但写文件仍走 fs 守卫
          const list = (params.options ?? []) as Array<{ optionId?: string; kind?: string }>;
          const option = list.find((o) => o.kind === "allow_once") ?? list[0];
          return { outcome: { outcome: "selected", optionId: option?.optionId } };
        }
        default:
          throw new Error(`unsupported client method: ${method}`);
      }
    },
  });

  try {
    const init = (await transport.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    })) as { agentCapabilities?: { loadSession?: boolean } } | undefined;

    if (!init?.agentCapabilities?.loadSession) {
      throw new Error(`${adapter.label} 不支持 session/load，无法接管会话`);
    }

    const loaded = (await transport.request("session/load", {
      sessionId: options.sessionId,
      cwd: runtimePath(options.workspace, runtime),
      mcpServers: [],
    })) as { sessionId?: string; configOptions?: Array<Record<string, unknown>> } | undefined;
    sessionId = loaded?.sessionId ?? options.sessionId;

    // load 之后要重新应用模型和会话选项，否则落回默认（可能已限额）
    const configOptions = loaded?.configOptions ?? [];
    const hasOption = (id: string) =>
      configOptions.some((entry) => (entry.id ?? entry.configId) === id);
    if (options.model && hasOption("model")) {
      await transport.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: options.model,
      }).catch(() => undefined);
    }
    for (const [configId, value] of Object.entries(options.configOptions ?? {})) {
      if (!hasOption(configId)) continue;
      await transport.request("session/set_config_option", {
        sessionId,
        configId,
        value,
      }).catch(() => undefined);
    }
  } catch (error) {
    transport.kill();
    if (error instanceof AuthRequiredError) throw error;
    throw error;
  }

  return {
    id,
    botId: options.botId,
    provider: options.provider,
    sessionId,
    workspace: options.workspace,
    startedAt: Date.now(),
    async send(text: string) {
      if (!alive) throw new Error("session already closed");
      chunks.length = 0;
      const result = (await transport.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      })) as { stopReason?: string } | undefined;
      return { stopReason: result?.stopReason ?? "end_turn", text: chunks.join("").trim() };
    },
    async cancel() {
      await transport.request("session/cancel", { sessionId }).catch(() => undefined);
    },
    close() {
      if (!alive) return;
      alive = false;
      transport.kill();
    },
    isAlive() {
      return alive;
    },
  };
}
