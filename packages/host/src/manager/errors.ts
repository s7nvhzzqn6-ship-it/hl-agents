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
