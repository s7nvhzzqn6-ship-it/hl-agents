
/** 从 index.ts 拆出的provider 契约（纯类型/运行时值按域分组）。 */

export type ModelProvider =
  | "deepseek"
  | "openai"
  | "opencode-go"
  | "qwen"
  | "kimi"
  | "mimo"
  | "claude"
  | "google"
  | "ollama";

/** 原生视频传输方式；auto 由供应商默认决定，none 表示关闭视频输入。 */
export type VideoTransport = "auto" | "openai-video-url" | "gemini-files" | "none";

/** 供应商默认是否支持图片输入；自建网关可在模型条目里单独覆盖 */
export interface UsagePriceTier {
  /** 输入·缓存未命中单价（必填） */
  inputPerMillion: number;
  /** 输入·缓存命中单价；省略时按未命中价计（兼容旧配置） */
  cacheReadPerMillion?: number;
  /** 输出单价（必填） */
  outputPerMillion: number;
}

/**
 * 模型单价：常态档 + 可选高峰档。
 * 未填 peak 时全天按常态档计；填了则按调用时间自动选档。
 * 兼容旧格式：仅有 inputPerMillion / outputPerMillion 时视为常态档、无命中价。
 */
export interface UsagePricing extends UsagePriceTier {
  /** 高峰时段单价；省略时全天用常态档 */
  peak?: UsagePriceTier;
}

/** 全局设置（左下角入口）：模型池 + 默认模型 + 基本信息 */
export interface ModelEntryView {
  name: string;
  provider: ModelProvider;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  /** 备用 key 的 vault 引用；主 key 401 时自动切换（空字符串表示未配置） */
  fallbackApiKeyRef?: string;
  /** 附加请求头（如 OpenCode Go 必须的 x-opencode-session） */
  headers?: Record<string, string>;
  /** 生效中的图片输入能力（条目显式设置优先，否则取供应商默认） */
  supportsImages: boolean;
  /** 生效中的原生视频输入能力 */
  supportsVideo: boolean;
  /** 视频传输方式（auto / openai-video-url / gemini-files / none） */
  videoTransport: VideoTransport;
  /** 可选：视频文件上限（字节） */
  videoMaxBytes?: number;
  /** 模型上下文窗口（tokens）；缺省时按 Bot 的 contextChars 预算保守估算 */
  contextWindow?: number;
  /** 每百万 token 单价（含缓存命中价与可选高峰档）；用于用量页估算费用 */
  pricing?: UsagePricing;
}

/** 用量账本里的一次模型调用汇总 */
export interface UsageDayView {
  /** 本地日期 YYYY-MM-DD */
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  /** 仅统计已配置单价的模型；没有可计价记录时为 null */
  cost: number | null;
  calls: number;
}

export interface UsageBreakdownView {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number | null;
  calls: number;
}

export interface UsageTotalsView {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  /** 已配置单价部分的费用合计；没有可计价记录时为 null */
  cost: number | null;
  calls: number;
}

export interface UsageView {
  days: number;
  since: number;
  until: number;
  totals: UsageTotalsView;
  daily: UsageDayView[];
  byModel: UsageBreakdownView[];
  byBot: UsageBreakdownView[];
  /** 有 token 消耗但没有填写单价的模型 */
  unpricedModels: string[];
}

/** 单轮指标：增量 token 与上下文构成，用于区分「新内容未命中」和「整段缓存失效」 */
export interface ErrorStatView {
  at: number;
  botId: string;
  turnId?: string;
  code: string;
  httpStatus?: number;
  retryable?: boolean;
  message: string;
}

export interface ErrorCodeCountView {
  code: string;
  count: number;
  retryable: number;
  lastAt: number;
  lastMessage: string;
}

export interface ErrorSummaryView {
  since: number;
  until: number;
  total: number;
  byCode: ErrorCodeCountView[];
}

