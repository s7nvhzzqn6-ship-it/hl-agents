import { randomUUID } from "node:crypto";
import type { CompletionRequest, ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

const USER_AGENT = "hl-agents/1.0";

/**
 * OpenCode Go：OpenAI Chat Completions 兼容网关（https://opencode.ai/inference/go/openai/v1）。
 * 官方要求每个请求带稳定的会话标识 x-opencode-session（用于路由与 prompt cache），
 * 并使用自己的 User-Agent；模型条目显式配置 headers 时以显式值为准。
 */
export class OpenCodeGoProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    const headers: Record<string, string> = { ...(config.headers ?? {}) };
    const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    if (!names.has("x-opencode-session")) {
      headers["x-opencode-session"] = config.sessionId?.trim() || `ses_${randomUUID()}`;
    }
    if (!names.has("user-agent")) {
      headers["user-agent"] = USER_AGENT;
    }
    super({ ...config, headers }, "opencode-go", "OpenCode Go");
  }

  protected override applyProviderExtras(
    body: Record<string, unknown>,
    request: CompletionRequest,
  ): void {
    // Go 的 Chat Completions 端点统一接受 OpenAI 风格的 reasoning_effort；
    // off 表示不显式指定，使用模型默认行为。
    if (request.reasoningEffort && request.reasoningEffort !== "off") {
      body.reasoning_effort = request.reasoningEffort;
    }
  }
}
