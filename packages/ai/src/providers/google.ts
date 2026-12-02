import type { ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class GoogleProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super({ ...config, supportsImages: config.supportsImages ?? true }, "google", "Gemini");
  }
}
