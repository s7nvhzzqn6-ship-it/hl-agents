import type { CompletionRequest, ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super(config, "deepseek", "DeepSeek");
  }

  protected override applyProviderExtras(
    body: Record<string, unknown>,
    request: CompletionRequest,
  ): void {
    if (!request.reasoningEffort) return;
    if (request.reasoningEffort === "off") {
      body.thinking = { type: "disabled" };
    } else {
      body.thinking = { type: "enabled" };
      body.reasoning_effort = request.reasoningEffort;
    }
  }
}
