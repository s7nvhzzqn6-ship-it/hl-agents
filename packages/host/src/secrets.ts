export type SecretKind =
  | "password"
  | "otp"
  | "card"
  | "api_key"
  | "id_number"
  | "generic";

export class SecretDetectedError extends Error {
  readonly code = "SECRET_DETECTED";
  readonly kind: SecretKind;

  constructor(kind: SecretKind, label: string) {
    super(
      label +
        " contains a " +
        kind +
        " secret. Store it in the credential vault and reference it as vault://<id>; " +
        "never put the value in tasks, facts, episodes or notes.",
    );
    this.name = "SecretDetectedError";
    this.kind = kind;
  }
}

const PATTERNS: Array<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: "password",
    pattern: /(?:password|passwd|pwd|密码|口令|支付密码)\s*(?:[:：=]|是|为)\s*\S+/i,
  },
  {
    kind: "otp",
    pattern: /(?:验证码|校验码|动态码|otp|one[- ]time code)\s*(?:[:：=]|是|为)?\s*\d{4,8}\b/i,
  },
  {
    kind: "id_number",
    pattern: /\b\d{17}[\dXx]\b/,
  },
  {
    kind: "card",
    pattern: /\b(?:\d{4}[ -]?){3}\d{4,7}\b/,
  },
  {
    kind: "api_key",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    kind: "api_key",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/,
  },
  {
    kind: "generic",
    pattern:
      /(?:secret|token|api[_-]?key|access[_-]?key|private[_-]?key|授权码|密钥)\s*[:：=]\s*\S{6,}/i,
  },
];

/** 只返回命中类型，不返回命中的原文，避免把 secret 带进日志或错误响应 */
export function detectSecret(value: string): SecretKind | null {
  for (const entry of PATTERNS) {
    if (entry.pattern.test(value)) return entry.kind;
  }
  return null;
}

export function containsSecret(value: string): boolean {
  return detectSecret(value) !== null;
}

export function assertNoSecret(value: string, label: string): string {
  const kind = detectSecret(value);
  if (kind) throw new SecretDetectedError(kind, label);
  return value;
}
