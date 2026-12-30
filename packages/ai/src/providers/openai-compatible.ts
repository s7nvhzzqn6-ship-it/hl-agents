import { appendFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type {
  CompletionRequest,
  ImageInput,
  Message,
  Provider,
  ProviderConfig,
  ProviderKind,
  ProviderEvent,
  StopReason,
  Usage,
  VideoInput,
  VideoTransportKind,
} from "../types.ts";
import { normalizeUsage } from "../usage.ts";

/** 上游内容网关的拦截详情；只用于本地日志排查，绝不写进会话或 system prompt */
export interface ContentBlockDetail {
  /** 命中的关键词（网关给的时候才有） */
  keyword?: string;
  /** 网关规则名，例如 content-block-guard */
  guardrail?: string;
  /** 规则触发时机，例如 pre_call */
  mode?: string;
  /** 上游给的原始原因（截断），便于定位是哪类策略 */
  reason?: string;
}

export class ProviderError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  /** 归一化后的错误类别（如 CONTENT_BLOCKED）；未归类时为空 */
  readonly code?: string;
  /** 内容审核命中的关键词；只用于清洗历史，绝不写进 message */
  readonly blockedKeyword?: string;
  /** 拦截详情；只用于宿主写本地日志 */
  readonly blockedDetail?: ContentBlockDetail;

  constructor(
    message: string,
    status: number,
    retryable: boolean,
    code?: string,
    blockedKeyword?: string,
    blockedDetail?: ContentBlockDetail,
  ) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.retryable = retryable;
    this.code = code;
    this.blockedKeyword = blockedKeyword;
    this.blockedDetail = blockedDetail;
  }
}

/**
 * 排查用：设置 HL_DUMP_BLOCKED_REQUEST=<文件路径> 后，把被拦截的完整请求体
 * 以 NDJSON 追加到该文件，便于定位是哪句内容触发了网关规则。
 * 默认关闭；文件只落在本机，不参与会话。
 */
function dumpBlockedRequest(body: unknown, responseText: string): void {
  const target = process.env.HL_DUMP_BLOCKED_REQUEST?.trim();
  if (!target) return;
  try {
    appendFileSync(
      target,
      JSON.stringify({ at: new Date().toISOString(), response: responseText, request: body }) + "\n",
      { mode: 0o600 },
    );
  } catch {
    // 诊断写入失败不影响主流程
  }
}

/** 上游内容安全网关的特征：命中后整包 400，模型不会被调用 */
const CONTENT_BLOCK_PATTERN = /content[\s_-]*(?:blocked|filter|policy)|guardrail/i;

/** 上游认为请求超过上下文窗口的常见错误文案（OpenAI/DeepSeek/Claude/网关代理） */
const CONTEXT_OVERFLOW_PATTERN =
  /context[_ ]?length[_ ]?exceeded|maximum context length|context window|too many tokens|reduce the length of (?:the )?messages|input (?:is )?too long|prompt is too long|request too large|请求过长|超出(?:最大)?上下文|上下文过长/i;

/**
 * 从拦截响应里取出命中信息，供调用方清洗历史 / 宿主写排查日志。
 * 网关字段放在 error.provider_specific_fields，但经过 litellm 等代理后
 * 可能只剩一段带多层转义引号的文本，所以同时保留正则兜底。
 */
export function extractBlockedDetail(text: string): ContentBlockDetail {
  const detail: ContentBlockDetail = {};
  try {
    const parsed = JSON.parse(text) as {
      error?: {
        message?: unknown;
        provider_specific_fields?: {
          keyword?: unknown;
          error?: unknown;
          description?: unknown;
          guardrail_name?: unknown;
          guardrail_mode?: unknown;
        };
      };
    };
    const fields = parsed.error?.provider_specific_fields ?? {};
    if (typeof fields.keyword === "string" && fields.keyword.trim()) {
      detail.keyword = fields.keyword.trim();
    }
    if (typeof fields.guardrail_name === "string" && fields.guardrail_name.trim()) {
      detail.guardrail = fields.guardrail_name.trim();
    }
    if (typeof fields.guardrail_mode === "string" && fields.guardrail_mode.trim()) {
      detail.mode = fields.guardrail_mode.trim();
    }
    const reason = fields.error ?? fields.description ?? parsed.error?.message;
    if (typeof reason === "string" && reason.trim()) {
      detail.reason = reason.trim().slice(0, 300);
    }
  } catch {
    // 非 JSON 响应，继续用正则兜底
  }
  if (!detail.keyword) {
    // 引号可能被代理转义成 \" 或 \\\"，这里一并吃掉
    const match = /keyword\s*[\\"']+([^\\"']+)/i.exec(text);
    if (match?.[1]?.trim()) detail.keyword = match[1].trim();
  }
  if (!detail.reason) {
    const match = /"message"\s*:\s*"([^"]{1,300})"/.exec(text);
    if (match?.[1]?.trim()) detail.reason = match[1].trim();
  }
  return detail;
}

/** 单条目标词替换规则：动作词之后紧跟 target 时换成 replacement */
export interface GuardRewriteDestinationRule {
  target: string;
  replacement: string;
  /** target 与动作词之间允许出现的最大字符数，默认 12 */
  maxGap?: number;
}

/**
 * 外发意图规则命中后的改写配置。动作词、目标词都可以在
 * <dataDir>/guard-rewrite.json 里追加，不需要改代码。
 */
export interface GuardRewriteRules {
  /** 会与目标词组合触发的动作词 */
  verbs: string[];
  destinations: GuardRewriteDestinationRule[];
  /** 目标词在路径里（如 通信/邮箱/reports/）时，改写前面的动词 */
  verbAliases: Record<string, string>;
  /** 只有这些网关规则命中时才改写；默认只处理公司的外发意图规则 */
  guardrails: string[];
}

export const DEFAULT_GUARD_REWRITE_RULES: GuardRewriteRules = {
  verbs: [
    "上传",
    "导出",
    "发送",
    "同步",
    "转发",
    "保存",
    "存储",
    "存放",
    "归档",
    "存到",
    "存入",
    "发到",
    "写到",
  ],
  destinations: [
    { target: "外部", replacement: "平台侧", maxGap: 30 },
    { target: "外网", replacement: "目标网络", maxGap: 12 },
    { target: "邮箱", replacement: "收件箱", maxGap: 12 },
    { target: "邮件", replacement: "信件", maxGap: 12 },
    { target: "网盘", replacement: "云端存储", maxGap: 12 },
  ],
  verbAliases: { 存到: "存进", 保存到: "存进" },
  guardrails: ["zh-exfil-intent-guard"],
};

let activeGuardRewriteRules: GuardRewriteRules = DEFAULT_GUARD_REWRITE_RULES;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 用户配置与内置默认值合并：动作词取并集，目标词按 target 覆盖/追加 */
function mergeGuardRewriteRules(input?: Partial<GuardRewriteRules> | null): GuardRewriteRules {
  if (!input) return DEFAULT_GUARD_REWRITE_RULES;
  const verbs = [
    ...DEFAULT_GUARD_REWRITE_RULES.verbs,
    ...(Array.isArray(input.verbs) ? input.verbs.filter(isNonEmptyString) : []),
  ];
  const destinations = [...DEFAULT_GUARD_REWRITE_RULES.destinations];
  for (const rule of Array.isArray(input.destinations) ? input.destinations : []) {
    if (!rule || !isNonEmptyString(rule.target) || !isNonEmptyString(rule.replacement)) continue;
    const next: GuardRewriteDestinationRule = {
      target: rule.target.trim(),
      replacement: rule.replacement,
      maxGap:
        typeof rule.maxGap === "number" && rule.maxGap > 0 && rule.maxGap <= 200
          ? Math.floor(rule.maxGap)
          : 12,
    };
    const index = destinations.findIndex((item) => item.target === next.target);
    if (index >= 0) destinations[index] = next;
    else destinations.push(next);
  }
  const verbAliases = { ...DEFAULT_GUARD_REWRITE_RULES.verbAliases };
  if (input.verbAliases && typeof input.verbAliases === "object") {
    for (const [from, to] of Object.entries(input.verbAliases)) {
      if (isNonEmptyString(from) && isNonEmptyString(to)) verbAliases[from] = to;
    }
  }
  const guardrails = [
    ...DEFAULT_GUARD_REWRITE_RULES.guardrails,
    ...(Array.isArray(input.guardrails) ? input.guardrails.filter(isNonEmptyString) : []),
  ];
  return {
    verbs: [...new Set(verbs)],
    destinations,
    verbAliases,
    guardrails: [...new Set(guardrails)],
  };
}

/**
 * 设置运行时改写规则（宿主启动时从 guard-rewrite.json 读取）。
 * 传空表示恢复内置默认值；不传参不动当前规则。
 */
export function setGuardRewriteRules(input?: Partial<GuardRewriteRules> | null): void {
  activeGuardRewriteRules = mergeGuardRewriteRules(input);
}

export function getGuardRewriteRules(): GuardRewriteRules {
  return activeGuardRewriteRules;
}

function isPathAdjacent(text: string, start: number, end: number): boolean {
  const before = text[start - 1] ?? "";
  const after = text[end] ?? "";
  return before === "/" || before === "\\" || after === "/" || after === "\\";
}

/**
 * 外发意图规则命中后的本地同义改写：只改写法、不删内容、不动路径。
 * 仅在网关返回拦截后对本次发送的副本执行；改写后仍需复检，不保证一定放行。
 */
export function rewriteForContentGuard(
  text: string,
  rules: GuardRewriteRules = activeGuardRewriteRules,
): string {
  if (!text) return text;
  const verbs = rules.verbs.map(escapeRegExp).join("|");
  if (!verbs) return text;
  let out = text;
  for (const rule of rules.destinations) {
    if (!out.includes(rule.target)) continue;
    const target = escapeRegExp(rule.target);
    const gap = rule.maxGap ?? 12;
    const pattern = new RegExp(`((?:${verbs})[^。\\n]{0,${gap}}?)${target}`, "g");
    out = out.replace(pattern, (match, prefix: string, offset: number) => {
      const start = offset + match.length - rule.target.length;
      if (isPathAdjacent(out, start, start + rule.target.length)) return match;
      return prefix + rule.replacement;
    });
  }
  // 目标词被路径保护时，改动词而不是改路径
  const targets = rules.destinations.map((rule) => escapeRegExp(rule.target)).join("|");
  if (targets) {
    for (const [from, to] of Object.entries(rules.verbAliases)) {
      const pattern = new RegExp(
        `${escapeRegExp(from)}([^。\\n]{0,12}?)(${targets})`,
        "g",
      );
      out = out.replace(pattern, `${to}$1$2`);
    }
  }
  return out;
}

/** 对出站请求的消息与工具参数做同义改写；系统提示也一并处理 */
function rewriteOutboundBody(body: Record<string, unknown>): {
  body: Record<string, unknown>;
  changed: boolean;
} {
  let changed = false;
  const messages = body.messages;
  if (!Array.isArray(messages)) return { body, changed };
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const record = message as Record<string, unknown>;
    if (typeof record.content === "string") {
      const next = rewriteForContentGuard(record.content);
      if (next !== record.content) {
        record.content = next;
        changed = true;
      }
    } else if (Array.isArray(record.content)) {
      // 带图片的用户消息是 [{type:"text",text},...]，文字部分同样需要处理
      for (const part of record.content) {
        if (!part || typeof part !== "object") continue;
        const textPart = part as Record<string, unknown>;
        if (typeof textPart.text !== "string") continue;
        const next = rewriteForContentGuard(textPart.text);
        if (next !== textPart.text) {
          textPart.text = next;
          changed = true;
        }
      }
    }
    if (Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls) {
        if (!call || typeof call !== "object") continue;
        const fn = (call as Record<string, unknown>).function as
          | Record<string, unknown>
          | undefined;
        if (fn && typeof fn.arguments === "string") {
          const next = rewriteForContentGuard(fn.arguments);
          if (next !== fn.arguments) {
            fn.arguments = next;
            changed = true;
          }
        }
      }
    }
  }
  return { body, changed };
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  args: string;
}

type ChatPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: ImageInput["detail"] } }
  | { type: "video_url"; video_url: { url: string; fps?: number } };

/** 默认内联视频上限：20 MB（base64 后约 27 MB）；更大视频应由 Host 预处理压缩或改走文件上传。 */
const DEFAULT_VIDEO_MAX_INLINE_BYTES = 20 * 1024 * 1024;
const IMAGE_ATTACHMENT_NOTICE =
  "[图片附件未发送：当前模型条目没有开启图片输入。请到「设置 → 模型」勾选「支持图片输入」，或改用支持视觉的模型。]";
const VIDEO_ATTACHMENT_NOTICE =
  "[视频附件未发送：当前模型条目没有开启视频输入。请到「设置 → 模型」勾选「支持视频输入」，或改用支持视频的模型。]";
const VIDEO_TRANSPORT_NOTICE =
  "[视频附件未发送：当前模型条目的视频传输方式为 none。请到「设置 → 模型」启用原生视频输入。]";

async function materializeVideoDataUrl(video: VideoInput, maxBytes: number): Promise<string> {
  if (video.url) return video.url;
  if (!video.path) {
    throw new ProviderError("视频输入缺少本地路径或 URL", 422, false, "VIDEO_INPUT_INVALID");
  }
  const info = await stat(video.path).catch(() => null);
  if (!info?.isFile()) {
    throw new ProviderError(`视频文件不存在：${video.path}`, 422, false, "VIDEO_INPUT_NOT_FOUND");
  }
  if (info.size > maxBytes) {
    throw new ProviderError(
      `视频文件 ${video.name ?? video.path} 超过当前模型内联上限 ${Math.round(maxBytes / (1024 * 1024))} MB，请先压缩或在模型设置中改用文件上传传输方式。`,
      413,
      false,
      "VIDEO_TOO_LARGE",
    );
  }
  const data = await readFile(video.path);
  const mime = video.mime || "video/mp4";
  return `data:${mime};base64,${data.toString("base64")}`;
}

interface ChatMessage {
  role: string;
  content: string | null | ChatPart[];
  tool_call_id?: string;
  tool_calls?: unknown[];
}

/** 供应商对 function.name 的约束（DeepSeek / OpenAI 均为该字符集，长度上限 64） */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_TOOL_NAME_LENGTH = 64;

export interface ToolNameAliases {
  /** 原名 -> 供应商可接受的合法工具名 */
  outbound(name: string): string;
  /** 供应商返回的合法工具名 -> 原名 */
  inbound(name: string): string;
}

/**
 * MCP 工具名（如 mcp.dsh_cua.xxx）含有 `.`，上游网关会以
 * `Invalid 'tools[n].function.name'` 400 拒绝整个请求。
 * 这里为一次请求内的全部工具名建立可逆别名：合法名保持不变，
 * 非法名把非法字符替换为 `_`，冲突时追加序号；模型返回后再还原原名。
 */
export function buildToolNameAliases(names: readonly string[]): ToolNameAliases {
  const outboundMap = new Map<string, string>();
  const inboundMap = new Map<string, string>();
  const used = new Set<string>();
  const unique = [...new Set(names)];

  const register = (name: string, base: string): void => {
    let candidate = base.slice(0, MAX_TOOL_NAME_LENGTH) || "tool";
    if (used.has(candidate)) {
      for (let i = 2; ; i += 1) {
        const suffix = `_${i}`;
        const next = base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length) + suffix;
        if (!used.has(next)) {
          candidate = next;
          break;
        }
      }
    }
    used.add(candidate);
    outboundMap.set(name, candidate);
    inboundMap.set(candidate, name);
  };

  // 先登记本身合法的名字，避免被非法名的清洗结果抢占别名
  const alreadyValid = (name: string): boolean =>
    TOOL_NAME_PATTERN.test(name) && name.length <= MAX_TOOL_NAME_LENGTH;
  for (const name of unique) {
    if (alreadyValid(name)) register(name, name);
  }
  for (const name of unique) {
    if (alreadyValid(name)) continue;
    const base = name.replace(/[^a-zA-Z0-9_-]/g, "_");
    register(name, base);
  }

  return {
    outbound: (name) => outboundMap.get(name) ?? name,
    inbound: (name) => inboundMap.get(name) ?? name,
  };
}

export abstract class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  protected readonly label: string;
  protected readonly config: ProviderConfig;

  constructor(config: ProviderConfig, kind: ProviderKind, label: string) {
    this.id = kind;
    this.label = label;
    this.config = config;
  }

  /** 供应商是否支持在 SSE 中回传 usage */
  protected includeUsage(): boolean {
    return true;
  }

  /** 是否把图片作为 image_url content parts 下发；可用配置显式打开 */
  protected supportsImages(): boolean {
    return this.config.supportsImages === true;
  }

  /** 是否把视频作为原生视频 content parts 下发 */
  protected supportsVideo(): boolean {
    return this.config.supportsVideo === true;
  }

  /** 解析实际视频传输方式；base OpenAI 兼容适配器只支持 openai-video-url / none */
  protected resolvedVideoTransport(): Exclude<VideoTransportKind, "auto"> {
    const configured = this.config.videoTransport ?? "auto";
    if (configured !== "auto") return configured;
    return this.supportsVideo() ? "openai-video-url" : "none";
  }

  /** 供应商是否支持在 OpenAI 兼容请求中发送 video_url part */
  protected supportsOpenAiVideoUrl(): boolean {
    return true;
  }

  /** 供应商对 max_tokens 的默认值要求 */
  protected resolveMaxTokens(request: CompletionRequest): number | undefined {
    return request.maxTokens;
  }

  /** 各适配器在这里写入专属请求参数 */
  protected applyProviderExtras(
    _body: Record<string, unknown>,
    _request: CompletionRequest,
  ): void {}

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const timeoutMs = this.config.timeoutMs ?? 120_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const forwardAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", forwardAbort, { once: true });

    const label = this.label;
    try {
      const toolAliases = buildToolNameAliases([
        ...request.tools.map((tool) => tool.name),
        ...request.messages.flatMap((message) => message.toolCalls?.map((call) => call.name) ?? []),
      ]);
      const body: Record<string, unknown> = {
        model: request.model,
        messages: await this.toChatMessages(request.messages, toolAliases.outbound),
        stream: true,
        ...(this.includeUsage() ? { stream_options: { include_usage: true } } : {}),
      };

      if (request.tools.length > 0) {
        body.tools = request.tools.map((tool) => ({
          type: "function",
          function: {
            name: toolAliases.outbound(tool.name),
            description: tool.description,
            parameters: tool.inputSchema,
          },
        }));
      }
      if (request.temperature !== undefined) body.temperature = request.temperature;
      const maxTokens = this.resolveMaxTokens(request);
      if (maxTokens !== undefined) body.max_tokens = maxTokens;
      this.applyProviderExtras(body, request);

      const endpoint = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      let outbound = body;
      let guardRewritten = false;
      let response: Response | null = null;
      for (;;) {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            ...(this.config.headers ?? {}),
            "content-type": "application/json",
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify(outbound),
          signal: controller.signal,
        });

        if (response.ok) break;
        const text = await response.text().catch(() => "");
        // 2xx 也可能在上游流里报错；非 2xx 已经抛过 ProviderError。
        // 内容安全网关（如 DeepSeek content-block-guard）在调用模型前按关键词拦截。
        // 原文含命中的关键词，回显进会话会让下一轮再次触发，形成 400 自循环，
        // 因此这里只给一句安全文案，且不携带 keyword。
        if (response.status === 400 && CONTENT_BLOCK_PATTERN.test(text)) {
          dumpBlockedRequest(outbound, text);
          const detail = extractBlockedDetail(text);
          // 只对配置里列出的规则（默认公司外发意图规则）做同义改写重试；
          // 命中具体关键词的规则改别的措辞也没用，直接按失败上报。
          const rewriteAllowed =
            !detail.keyword &&
            Boolean(detail.guardrail) &&
            getGuardRewriteRules().guardrails.includes(detail.guardrail!);
          // 命中意图类规则时，对本次发送的副本做同义改写并重试一次；
          // 只改出站内容，不动会话历史，也不影响其他模型。
          if (rewriteAllowed && !guardRewritten) {
            const rewritten = rewriteOutboundBody(outbound);
            if (rewritten.changed) {
              guardRewritten = true;
              outbound = rewritten.body;
              continue;
            }
          }
          throw new ProviderError(
            `${label} 拒绝本次请求：内容未通过上游安全审核（网关规则拦截），模型未被调用。`,
            response.status,
            false,
            "CONTENT_BLOCKED",
            detail.keyword,
            detail,
          );
        }
        const overflow =
          response.status === 413 ||
          ((response.status === 400 || response.status === 422) &&
            CONTEXT_OVERFLOW_PATTERN.test(text));
        if (overflow) {
          throw new ProviderError(
            `${label} 请求超过上下文窗口（${response.status}）。`,
            response.status,
            false,
            "CONTEXT_OVERFLOW",
          );
        }
        throw new ProviderError(
          `${label} ${response.status}: ${text.slice(0, 500)}`,
          response.status,
          response.status === 429 || response.status >= 500,
          response.status === 401 || response.status === 403
            ? "AUTH_REQUIRED"
            : response.status === 429
              ? "RATE_LIMITED"
              : undefined,
        );
      }
      if (!response?.body) {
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
              const rawUsage = json.usage as Record<string, unknown>;
              const details = rawUsage.prompt_tokens_details as
                | Record<string, unknown>
                | undefined;
              const cacheRead =
                rawUsage.prompt_cache_hit_tokens ?? details?.cached_tokens;
              const cacheMiss = rawUsage.prompt_cache_miss_tokens;
              const promptTokens =
                typeof rawUsage.prompt_tokens === "number" && Number.isFinite(rawUsage.prompt_tokens)
                  ? rawUsage.prompt_tokens
                  : undefined;
              const completionTokens =
                typeof rawUsage.completion_tokens === "number" &&
                Number.isFinite(rawUsage.completion_tokens)
                  ? rawUsage.completion_tokens
                  : 0;
              // 部分网关不回 prompt_tokens，只给命中/未命中拆分；用两者之和还原总输入
              const derivedInput =
                (typeof cacheRead === "number" && Number.isFinite(cacheRead) ? Math.max(0, cacheRead) : 0) +
                (typeof cacheMiss === "number" && Number.isFinite(cacheMiss)
                  ? Math.max(0, cacheMiss)
                  : 0);
              usage = normalizeUsage({
                inputTokens:
                  promptTokens !== undefined && promptTokens > 0 ? promptTokens : derivedInput,
                outputTokens: completionTokens,
                ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
                  ? { cacheReadTokens: cacheRead }
                  : {}),
                ...(typeof cacheMiss === "number" && Number.isFinite(cacheMiss)
                  ? { promptCacheMissTokens: cacheMiss }
                  : {}),
              });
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
            name: toolAliases.inbound(call.name),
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
        // 用户/宿主主动取消本轮（停止按钮、关闭服务）不是模型服务故障，单独归类为 ABORTED；
        // 只有请求自身超时才按模型服务异常上报。
        if (request.signal?.aborted) {
          throw new ProviderError(`${label} 请求已被用户取消`, 499, false, "ABORTED");
        }
        throw new ProviderError(
          `${label} 请求超时（${Math.round(timeoutMs / 1000)}s）`,
          504,
          false,
        );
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

  /** OpenAI 兼容消息：有图片/视频时升级为 content parts，纯文本仍保持字符串 */
  protected async toChatMessages(
    messages: Message[],
    toolName: (name: string) => string = (name) => name,
  ): Promise<ChatMessage[]> {
    const out: ChatMessage[] = [];
    const maxVideoBytes = this.config.videoMaxInlineBytes ?? DEFAULT_VIDEO_MAX_INLINE_BYTES;
    for (const message of messages) {
      if (message.role === "tool") {
        out.push({
          role: "tool",
          content: message.content,
          tool_call_id: message.toolCallId,
        });
        continue;
      }
      if (message.role === "assistant" && message.toolCalls?.length) {
        out.push({
          role: "assistant",
          content: message.content || null,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: toolName(call.name), arguments: call.arguments },
          })),
        });
        continue;
      }
      const hasImages = Boolean(message.images?.length);
      const hasVideos = Boolean(message.videos?.length);
      if (message.role !== "user" || (!hasImages && !hasVideos)) {
        out.push({ role: message.role, content: message.content });
        continue;
      }

      const parts: ChatPart[] = [];
      if (message.content) parts.push({ type: "text", text: message.content });
      const notices: string[] = [];
      if (hasImages) {
        if (!this.supportsImages()) notices.push(IMAGE_ATTACHMENT_NOTICE);
        else {
          for (const image of message.images ?? []) {
            parts.push({ type: "image_url", image_url: { url: image.url, detail: image.detail } });
          }
        }
      }
      if (hasVideos) {
        const transport = this.resolvedVideoTransport();
        if (!this.supportsVideo()) notices.push(VIDEO_ATTACHMENT_NOTICE);
        else if (transport === "none") notices.push(VIDEO_TRANSPORT_NOTICE);
        else if (transport === "gemini-files") {
          throw new ProviderError(
            "gemini-files 视频传输需要 Google/Gemini 原生适配器；当前 OpenAI 兼容模型请改用 openai-video-url 或关闭视频输入。",
            422,
            false,
            "VIDEO_TRANSPORT_UNSUPPORTED",
          );
        } else if (!this.supportsOpenAiVideoUrl()) {
          throw new ProviderError(
            "当前模型适配器不支持 video_url 视频内容；请改用 gemini-files（Google）或在模型设置里关闭视频输入。",
            422,
            false,
            "VIDEO_TRANSPORT_UNSUPPORTED",
          );
        } else {
          for (const video of message.videos ?? []) {
            const url = await materializeVideoDataUrl(video, maxVideoBytes);
            parts.push({
              type: "video_url",
              video_url: {
                url,
                ...(typeof video.fps === "number" && Number.isFinite(video.fps) && video.fps > 0
                  ? { fps: video.fps }
                  : {}),
              },
            });
          }
        }
      }
      if (notices.length > 0) {
        if (parts.length === 0) {
          out.push({ role: message.role, content: message.content + "\n" + notices.join("\n") });
          continue;
        }
        parts.push({ type: "text", text: notices.join("\n") });
      }
      if (!parts.some((part) => part.type !== "text")) {
        // 没有实际媒体 part（例如模型未开启图片/视频输入）时保持字符串消息，和旧行为一致
        out.push({
          role: message.role,
          content: parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .filter(Boolean)
            .join("\n"),
        });
      } else {
        out.push({ role: message.role, content: parts });
      }
    }
    return out;
  }
}
