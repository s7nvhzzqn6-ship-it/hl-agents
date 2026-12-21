/**
 * 统一 HTTP 错误契约（从 host/manager/errors.ts 下沉到 contracts）。
 * 纯类、零运行时依赖，供 host 与所有领域包共享，避免门面反向依赖 host。
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable?: boolean;
  readonly retryAfter?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable?: boolean,
    retryAfter?: number,
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}
