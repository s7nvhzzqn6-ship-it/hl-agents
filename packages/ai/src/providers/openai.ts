import type { CompletionRequest, ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class OpenAIProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super({ ...config, supportsImages: config.supportsImages ?? true }, "openai", "OpenAI");
  }

  protected override applyProviderExtras(
    body: Record<string, unknown>,
    request: CompletionRequest,
  ): void {
    // OpenAI 兼容端点只认 reasoning_effort；off 表示使用模型默认
    if (request.reasoningEffort && request.reasoningEffort !== "off") {
      body.reasoning_effort = request.reasoningEffort;
    }
  }
}
