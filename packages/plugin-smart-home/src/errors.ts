import type { SmartHomeErrorCode } from "@hl/contracts";

export type { SmartHomeErrorCode };

/** 智能家居领域错误：SDK 会把 code 放进 JSON-RPC error.data.code，宿主据此映射 HTTP 状态码。 */
export class SmartHomeError extends Error {
  readonly code: SmartHomeErrorCode;

  constructor(code: SmartHomeErrorCode, message: string) {
    super(message);
    this.name = "SmartHomeError";
    this.code = code;
  }
}

export type SmartHomeFailure = {
  ok: false;
  code: SmartHomeErrorCode;
  message: string;
};

export function failure(code: SmartHomeErrorCode, message: string): SmartHomeFailure {
  return { ok: false, code, message };
}

export function isSmartHomeFailure(value: unknown): value is SmartHomeFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}
