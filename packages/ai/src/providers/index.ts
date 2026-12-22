import type { Provider, ProviderConfig } from "../types.ts";
import { ClaudeProvider } from "./claude.ts";
import { DeepSeekProvider } from "./deepseek.ts";
import { GoogleProvider } from "./google.ts";
import { KimiProvider } from "./kimi.ts";
import { MiMoProvider } from "./mimo.ts";
import { OllamaProvider } from "./ollama.ts";
import { OpenCodeGoProvider } from "./opencode-go.ts";
import { OpenAIProvider } from "./openai.ts";
import { OpenAICompatibleProvider, ProviderError } from "./openai-compatible.ts";
import { QwenProvider } from "./qwen.ts";

export {
  DEFAULT_GUARD_REWRITE_RULES,
  buildToolNameAliases,
  OpenAICompatibleProvider,
  ProviderError,
  extractBlockedDetail,
  getGuardRewriteRules,
  rewriteForContentGuard,
  setGuardRewriteRules,
} from "./openai-compatible.ts";
export type {
  ContentBlockDetail,
  GuardRewriteDestinationRule,
  GuardRewriteRules,
  ToolNameAliases,
} from "./openai-compatible.ts";
export { ClaudeProvider } from "./claude.ts";
export { DeepSeekProvider } from "./deepseek.ts";
export { GoogleProvider } from "./google.ts";
export { KimiProvider } from "./kimi.ts";
export { MiMoProvider } from "./mimo.ts";
export { OllamaProvider } from "./ollama.ts";
export { OpenCodeGoProvider } from "./opencode-go.ts";
export { OpenAIProvider } from "./openai.ts";
export { QwenProvider } from "./qwen.ts";
export type { ProviderConfig } from "../types.ts";

export function createProvider(config: ProviderConfig): Provider {
  switch (config.provider ?? "deepseek") {
    case "deepseek":
      return new DeepSeekProvider(config);
    case "openai":
      return new OpenAIProvider(config);
    case "opencode-go":
      return new OpenCodeGoProvider(config);
    case "qwen":
      return new QwenProvider(config);
    case "kimi":
      return new KimiProvider(config);
    case "mimo":
      return new MiMoProvider(config);
    case "claude":
      return new ClaudeProvider(config);
    case "google":
      return new GoogleProvider(config);
    case "ollama":
      return new OllamaProvider(config);
    default:
      return new DeepSeekProvider(config);
  }
}
