import type { ProviderConfig } from "../types.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";

export class MiMoProvider extends OpenAICompatibleProvider {
  constructor(config: ProviderConfig) {
    super(config, "mimo", "MiMo");
  }
}
