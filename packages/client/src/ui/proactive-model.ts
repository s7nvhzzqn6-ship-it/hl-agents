/** 外环模型名校验：与后端 normalizeModel 规则保持一致。 */
export const PROACTIVE_MODEL_MAX_LENGTH = 120;

/** 返回规范化后的模型名，非法（超长或含换行）时返回 null。 */
export function normalizeModelDraft(raw: string): string | null {
  const value = raw.trim();
  if (value.length > PROACTIVE_MODEL_MAX_LENGTH || /[\r\n]/.test(value)) return null;
  return value;
}
