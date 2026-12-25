export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 图片输入，url 通常是 data:image/...;base64,... */
export interface ImageInput {
  url: string;
  detail?: "low" | "high" | "auto";
}

export interface Message {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** OpenAI 兼容的 image_url content parts；持久化时会被剥离 */
  images?: ImageInput[];
}

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Usage {
  /** 总输入 token；已包含缓存命中部分，不是“未命中输入” */
  inputTokens: number;
  outputTokens: number;
  /** 输入前缀缓存命中的 token，是 inputTokens 的子集；DeepSeek prompt_cache_hit_tokens */
  cacheReadTokens?: number;
  /** 输入缓存未命中的 token；应与 inputTokens - cacheReadTokens 对齐 */
  promptCacheMissTokens?: number;
}

/** 一次模型调用按实际模型（模型条目名）与调用时间归属的用量 */
export interface UsageCall {
  model: string;
  at: number;
  usage: Usage;
}

export interface CompletionRequest {
  model: string;
  messages: Message[];
  tools: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
}

export type StopReason = "end" | "tool_use" | "length" | "error";

/** 思考强度：off 关闭思考；low/medium/high 提高推理预算 */
export type ReasoningEffort = "off" | "low" | "medium" | "high";

export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: Usage }
  | { type: "done"; stopReason: StopReason };

export interface Provider {
  id: string;
  complete(request: CompletionRequest): AsyncIterable<ProviderEvent>;
}

/** 供应商类型：全部走 OpenAI 兼容的 chat/completions，差异在思考参数与端点 */
export type ProviderKind =
  | "deepseek"
  | "openai"
  | "opencode-go"
  | "qwen"
  | "kimi"
  | "mimo"
  | "claude"
  | "google"
  | "ollama";

export interface ProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  provider?: ProviderKind;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** 显式开启图片输入；OpenAI / Claude / Google 适配器默认开启 */
  supportsImages?: boolean;
  /** 附加请求头（如 OpenCode Go 要求的 x-opencode-session）；key 同名时会覆盖默认头之外的值 */
  headers?: Record<string, string>;
  /** 会话标识；OpenCode Go 用它生成稳定的 x-opencode-session 请求头，缺省时按 provider 实例生成 */
  sessionId?: string;
}
