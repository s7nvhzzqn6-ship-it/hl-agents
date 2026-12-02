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
}
