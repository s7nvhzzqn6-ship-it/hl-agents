import type { ImageInput, ToolSchema, VideoInput } from "@hl/ai";

export type ToolRisk = "read" | "write" | "destructive";

export interface ToolResult {
  ok: boolean;
  content: string;
  error?: { code: string; message: string; retryable: boolean };
  meta?: Record<string, unknown>;
  truncated?: boolean;
  /** 工具读到的图片：runtime 会以 user 消息注入，让模型直接看到 */
  images?: ImageInput[];
  /** 工具附加的原生视频输入（如 video_open 重新打开历史视频） */
  videos?: VideoInput[];
}

export interface ToolContext {
  turnId: string;
  runId: string;
  workItemId?: string;
  workspace: string;
  signal: AbortSignal;
  log: (event: Record<string, unknown>) => void;
  budget: { maxSteps: number; maxToolCalls: number };
  callId: string;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: ToolRisk;
  idempotent: boolean;
  /**
   * 同一批（同一条 assistant 消息）的多个工具调用是否可并发执行。
   * 缺省按 risk === "read" && idempotent 推断；像 bash 这种可能只读探测的命令可显式设为 true。
   */
  parallelSafe?: boolean;
  /** 按本次调用参数进一步判断能否并发（例如 http_request 的 GET/HEAD 可并行、写方法仍串行） */
  parallelSafeForInput?: (input: unknown) => boolean;
  /**
   * 同批并发时的资源键：相同键的调用按原顺序串行，其余调用照常并发。
   * 用于同一文件的 read/write/edit 等，避免互不依赖文件并行时同路径互相覆盖。
   */
  parallelKey?: (input: unknown) => string | undefined;
  /** 仅供内部执行（如行式动作），不暴露给模型的 tool schema */
  hidden?: boolean;
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export type { ToolSchema };
