import type { ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class KimiProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super(config, "kimi", "Kimi");
  }
}
