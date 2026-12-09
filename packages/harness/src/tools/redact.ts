/** 把 secret 及其常见编码形式从工具输出中抹掉 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    if (secret.length >= 4) {
      for (const variant of [encodeURIComponent(secret), Buffer.from(secret).toString("base64")]) {
        if (variant !== secret) out = out.split(variant).join("[REDACTED]");
      }
    }
  }
  // 即使没有预先登记 secret 值，也按常见形态兜底。否则 `cat config.yaml`
  // 这类工具输出会把 api_key 原文带进会话历史，并在下一轮发给模型。
  out = out
    .replace(/\b(?:sk|ghp|xox[baprs])-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(
      /\b(api[_-]?key|token|secret|password)\s*[:=]\s*["']?([^\[\s"',;}\]]{6,})/gi,
      (_match, label: string) => `${label}: [REDACTED]`,
    )
    .replace(/provider_api_key/gi, "[REDACTED]");
  return out;
}

/**
 * 抹掉上游内容审核命中的关键词。
 * 失败轮会把用户原话写回会话历史，若保留该词，下一轮请求会再次被整包拦截，
 * 形成永久自循环，因此持久化前必须替换掉。
 */
export function redactKeyword(text: string, keyword?: string): string {
  if (!keyword || !text) return text;
  return text.split(keyword).join("[REDACTED]");
}
