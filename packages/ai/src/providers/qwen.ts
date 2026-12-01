import type { ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class QwenProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super(config, "qwen", "千问");
  }
}
