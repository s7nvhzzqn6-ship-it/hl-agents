export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Message {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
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

export interface ProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  provider?: "deepseek" | "openai";
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}
