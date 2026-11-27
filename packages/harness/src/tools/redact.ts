/** 把 secret 及其常见编码形式从工具输出中抹掉 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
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
  return out;
}
