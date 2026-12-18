import type { CompletionRequest, ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class ClaudeProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super({ ...config, supportsImages: config.supportsImages ?? true }, "claude", "Claude");
  }

  protected override includeUsage(): boolean {
    return false;
  }

  protected override resolveMaxTokens(request: CompletionRequest): number | undefined {
    return request.maxTokens ?? this.config.maxTokens ?? 8192;
  }

  protected override applyProviderExtras(
    body: Record<string, unknown>,
    request: CompletionRequest,
  ): void {
    // 公司网关上的 Claude 默认开启思考，reasoning_content 会吃光 token 预算导致 content 为空；
    // 需要关闭思考时显式传 thinking disabled（与 DeepSeek 网关同一约定）。
    if (request.reasoningEffort === "off") {
      body.thinking = { type: "disabled" };
    }
  }
}
