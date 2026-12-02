import type { ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

/** 本机 Ollama 的 OpenAI 兼容端点，默认不需要 API key */
export class OllamaProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super(config, "ollama", "Ollama");
  }

  protected override resolveMaxTokens(request: import("../types.ts").CompletionRequest): number | undefined {
    return request.maxTokens ?? this.config.maxTokens;
  }
}
