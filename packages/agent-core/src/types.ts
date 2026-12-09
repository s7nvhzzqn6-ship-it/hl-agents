import type { ImageInput, ToolSchema } from "@hl/ai";

export type ToolRisk = "read" | "write" | "destructive";

export interface ToolResult {
  ok: boolean;
  content: string;
  error?: { code: string; message: string; retryable: boolean };
  meta?: Record<string, unknown>;
  truncated?: boolean;
  /** 工具读到的图片：runtime 会以 user 消息注入，让模型直接看到 */
  images?: ImageInput[];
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
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export type { ToolSchema };
