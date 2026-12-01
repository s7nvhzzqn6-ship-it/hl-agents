import type {
  CompletionRequest,
  Message,
  Provider,
  ProviderConfig,
  ProviderEvent,
  StopReason,
  Usage,
} from "../types.ts";

export class ProviderError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.retryable = retryable;
  }
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  args: string;
}

interface ChatMessage {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

const PROVIDER_LABELS: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  kimi: "Kimi",
  mimo: "MiMo",
  claude: "Claude",
  google: "Gemini",
};

export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.id = config.provider ?? "deepseek";
    this.config = config;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const timeoutMs = this.config.timeoutMs ?? 120_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const forwardAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", forwardAbort, { once: true });

    const kind = this.config.provider ?? "deepseek";
    const label = PROVIDER_LABELS[kind] ?? "Provider";
    // Anthropic 的 OpenAI 兼容端点不接受 stream_options；其余供应商支持用量回传
    const withUsage = kind !== "claude";
    try {
      const body: Record<string, unknown> = {
        model: request.model,
        messages: toChatMessages(request.messages),
        stream: true,
        ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      };

      if (request.tools.length > 0) {
        body.tools = request.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        }));
      }
      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.maxTokens !== undefined) {
        body.max_tokens = request.maxTokens;
      } else if (kind === "claude") {
        // Anthropic 的消息接口要求显式 max_tokens
        body.max_tokens = this.config.maxTokens ?? 8192;
      }
      if (request.reasoningEffort) {
        if (kind === "deepseek") {
          if (request.reasoningEffort === "off") {
            body.thinking = { type: "disabled" };
          } else {
            body.thinking = { type: "enabled" };
            body.reasoning_effort = request.reasoningEffort;
          }
        } else if (kind === "openai") {
          // OpenAI 兼容端点只认 reasoning_effort；off 表示不下发，使用模型默认
          if (request.reasoningEffort !== "off") {
            body.reasoning_effort = request.reasoningEffort;
          }
        }
        // 其他供应商的思考参数不统一，暂不下发，避免 400
      }

      const response = await fetch(
        `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new ProviderError(
          `${label} ${response.status}: ${text.slice(0, 500)}`,
          response.status,
          response.status === 429 || response.status >= 500,
        );
      }
      if (!response.body) {
        throw new ProviderError(`${label} response has no body`, 502, true);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const calls = new Map<number, ToolCallAccumulator>();
      let usage: Usage | undefined;
      let finish: StopReason = "end";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";

        for (const part of parts) {
          for (const rawLine of part.split("\n")) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;

            let json: any;
            try {
              json = JSON.parse(data);
            } catch {
              continue;
            }

            if (json.usage) {
              const details = json.usage.prompt_tokens_details;
              const cacheRead =
                json.usage.prompt_cache_hit_tokens ?? details?.cached_tokens;
              const cacheMiss = json.usage.prompt_cache_miss_tokens;
              usage = {
                inputTokens: json.usage.prompt_tokens ?? 0,
                outputTokens: json.usage.completion_tokens ?? 0,
                ...(typeof cacheRead === "number" ? { cacheReadTokens: cacheRead } : {}),
                ...(typeof cacheMiss === "number"
                  ? { promptCacheMissTokens: cacheMiss }
                  : {}),
              };
            }

            const choice = json.choices?.[0];
            if (!choice) continue;
            const delta = choice.delta ?? {};

            if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
              yield { type: "thinking", delta: delta.reasoning_content };
            }
            if (typeof delta.content === "string" && delta.content) {
              yield { type: "text", delta: delta.content };
            }

            for (const tc of delta.tool_calls ?? []) {
              const index = typeof tc.index === "number" ? tc.index : 0;
              const current = calls.get(index) ?? { id: "", name: "", args: "" };
              if (tc.id) current.id = tc.id;
              if (tc.function?.name) current.name += tc.function.name;
              if (tc.function?.arguments) current.args += tc.function.arguments;
              calls.set(index, current);
            }

            if (choice.finish_reason === "length") finish = "length";
            if (choice.finish_reason === "tool_calls") finish = "tool_use";
          }
        }
      }

      for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        if (!call.name) continue;
        yield {
          type: "tool_call",
          call: {
            id: call.id || `call_${index}`,
            name: call.name,
            arguments: call.args || "{}",
          },
        };
      }
      if (usage) yield { type: "usage", usage };
      yield {
        type: "done",
        stopReason: calls.size > 0 ? "tool_use" : finish,
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (controller.signal.aborted) {
        throw new ProviderError(`${label} request aborted or timed out`, 499, false);
      }
      throw new ProviderError(
        error instanceof Error ? error.message : `${label} request failed`,
        500,
        true,
      );
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", forwardAbort);
    }
  }
}

function toChatMessages(messages: Message[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.toolCallId,
      };
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}
